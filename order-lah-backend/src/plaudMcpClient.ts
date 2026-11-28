// B8 STEP 3B — the Plaud Cloud pinned-recording transport over the installed
// @plaud-ai/mcp stdio server, plus the Ogg/MP3 -> 16 kHz mono WAV converter.
// This is a SANCTIONED LIVE file (hygiene LIVE_CLIENTS): it is the only src
// place allowed to name the child-process primitive, and server.ts builds it
// ONLY when PLAUD_MCP_BIN is set AND the binary exists — missing either keeps
// the Plaud leg refused and liveNpcReady false. Nothing here runs at startup;
// work happens only inside get()/listFiles()/toWav16kMono() during a gated
// live turn.
//
// Wire (read from the installed connector source, not guessed): newline-
// delimited JSON-RPC 2.0 over the child's stdio — initialize
// (protocolVersion "2025-06-18") -> notifications/initialized -> tools/list ->
// tools/call. The pinned path calls get_file ONLY, whose verified inputSchema
// is exactly one required string property (file_id). A tools/list that does
// not confirm that shape is REFUSED — no call is guessed onto the wire.
//
// Honesty rules carried through this file:
//   - never list, substitute or fall back: the pinned id ONLY;
//   - source_list / note_list fields and the child's stderr are NEVER stored
//     or logged — entries are rebuilt field-by-field, stderr is ignored;
//   - the presigned URL is fetched ONCE straight into memory, never written
//     to disk and never included in any message (only the HTTP status is);
//   - the whole MCP exchange is bounded by a 20 s timeout that kills the
//     child process; one child per operation, always reaped;
//   - conversion needs ffmpeg: absent ffmpeg => refuse, never fake WAV bytes.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PlaudError } from "./plaud/client";
import type { AudioConverter, PlaudFile, PlaudFileEntry, PlaudSource } from "./plaud/client";
import { isWav16kMono } from "./asr/meralion";
import { PRESIGNED_URL_TTL_MS } from "./plaud/client";

export const PLAUD_MCP_TIMEOUT_MS = 20_000;
const MCP_PROTOCOL_VERSION = "2025-06-18";
const GET_FILE_TOOL = "get_file";
const LIST_FILES_TOOL = "list_files";

// The connector wraps every tool payload in untrusted-data markers; the JSON
// sits inside them. Extract the block, else (bare JSON) use the text whole.
function unwrapToolText(text: string): string {
  const open = /<untrusted-user-data-[0-9a-fA-F]+ [^>]*>/.exec(text);
  const close = text.lastIndexOf("</untrusted-user-data-");
  if (open !== null && close > open.index) {
    return text.slice(open.index + open[0].length, close);
  }
  return text;
}

interface RpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export interface PlaudMcpOptions {
  // Absolute path of the installed plaud-mcp binary (PLAUD_MCP_BIN).
  bin: string;
  timeoutMs?: number;
  // The child sees HOME and PATH ONLY — no app secret env is inherited.
  home?: string;
  pathVar?: string;
  // Offline test seams: production leaves both unset (real child + platform
  // request function), tests inject fakes and never spawn anything.
  spawnImpl?: typeof spawn;
  spawnSyncImpl?: typeof spawnSync;
  fetchImpl?: (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBufferLike> }>;
}

// One MCP request/response exchange over a FRESH child process: initialize,
// initialized, an optional preflight (tools/list schema proof) and one tool
// call — all inside the timeout; the child is killed in every path.
async function mcpToolCall(opts: PlaudMcpOptions, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? PLAUD_MCP_TIMEOUT_MS;
  const spawnFn = opts.spawnImpl ?? spawn;
  const child = spawnFn(opts.bin, [], {
    env: { HOME: opts.home ?? process.env.HOME ?? "", PATH: opts.pathVar ?? process.env.PATH ?? "" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const deadline = new Promise<never>((_, reject) => {
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new PlaudError("plaud_unavailable", `Plaud MCP did not answer within ${String(timeoutMs)}ms — child killed, nothing read`));
    }, timeoutMs);
    t.unref?.();
  });
  const pending = new Map<number, (m: RpcMessage) => void>();
  let buffer = "";
  let nextId = 1;
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (line === "") continue;
      let msg: RpcMessage;
      try {
        msg = JSON.parse(line) as RpcMessage;
      } catch {
        continue; // non-JSON noise on stdout is dropped, never logged
      }
      if (typeof msg.id === "number") {
        const settle = pending.get(msg.id);
        if (settle) {
          pending.delete(msg.id);
          settle(msg);
        }
      }
    }
  });
  const send = (m: RpcMessage): void => {
    child.stdin?.write(`${JSON.stringify(m)}\n`);
  };
  const request = async (method: string, params?: unknown): Promise<unknown> => {
    const id = nextId++;
    const reply = await Promise.race([
      new Promise<RpcMessage>((resolve) => {
        pending.set(id, resolve);
        send({ jsonrpc: "2.0", id, method, params });
      }),
      deadline,
    ]);
    if (reply.error) throw new PlaudError("plaud_unavailable", `Plaud MCP "${method}" failed: ${reply.error.message ?? "jsonrpc error"}`);
    return reply.result;
  };
  try {
    const init = (await request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "order-lah-backend", version: "1.0.0" },
    })) as { protocolVersion?: string };
    if (typeof init?.protocolVersion !== "string") {
      throw new PlaudError("plaud_unavailable", "Plaud MCP initialize returned no protocolVersion — wire shape unconfirmed");
    }
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    if (tool === GET_FILE_TOOL) {
      // Schema proof BEFORE the call: get_file must be exactly one required
      // string property (file_id). Anything else = refuse, no guess.
      const listed = (await request("tools/list")) as {
        tools?: { name?: string; inputSchema?: { required?: unknown; properties?: Record<string, { type?: string }> } }[];
      };
      const getFile = listed?.tools?.find((t) => t?.name === GET_FILE_TOOL);
      const required = getFile?.inputSchema?.required;
      const props = getFile?.inputSchema?.properties;
      const okShape =
        Array.isArray(required) &&
        required.length === 1 &&
        required[0] === "file_id" &&
        props !== undefined &&
        Object.keys(props).length === 1 &&
        props.file_id?.type === "string";
      if (!okShape) {
        throw new PlaudError("plaud_unavailable", "get_file inputSchema is not exactly one required string property (file_id) — the pinned call is refused, nothing is sent");
      }
    }
    return await request("tools/call", { name: tool, arguments: args });
  } finally {
    child.kill("SIGKILL");
  }
}

// Tool results carry the payload as content[0].text (wrapped JSON) or
// structuredContent. isError results are a refusal. Returns the parsed JSON.
function parseToolResult(raw: unknown, tool: string): Record<string, unknown> {
  const res = raw as { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown };
  if (res?.isError === true) {
    throw new PlaudError("plaud_unavailable", `Plaud ${tool} reported an error result — nothing was read`);
  }
  const text = res?.content?.[0]?.text;
  const candidate = typeof text === "string" ? unwrapToolText(text) : res?.structuredContent;
  let parsed: unknown;
  try {
    parsed = typeof candidate === "string" ? JSON.parse(candidate) : candidate;
  } catch {
    throw new PlaudError("plaud_unavailable", `Plaud ${tool} returned unparseable payload text — refusing to guess the shape`);
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new PlaudError("plaud_unavailable", `Plaud ${tool} returned a non-object payload`);
  }
  return parsed as Record<string, unknown>;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// Plaud timestamps arrive as YYYY-MM-DDTHH:mm:ss WITHOUT a zone and are UTC
// (verified against the live list: names show the +08:00 display of the same
// instant). A timestamp that already carries a zone is accepted as-is.
const ZONE_SUFFIX = /(?:[Zz]|[+-]\d{2}:?\d{2})$/;
function asUtcIso(value: string): string {
  if (value === "") return value;
  return ZONE_SUFFIX.test(value) ? value : `${value}Z`;
}

// Field-by-field rebuild: source_list, note_list and every other cloud field
// are DROPPED here and never reach memory beyond the parse or any log.
function toEntry(rec: Record<string, unknown>): PlaudFileEntry | null {
  const id = str(rec.id);
  if (id === "") return null;
  const created = asUtcIso(str(rec.start_at) || str(rec.created_at) || str(rec.createdAt));
  // list_files/get_file duration is ALREADY milliseconds (connector data
  // model, skills/plaud-shared/SKILL.md) — no unit scaling happens here.
  const durationMs = num(rec.duration);
  return {
    id,
    name: str(rec.name) || id,
    createdAt: created,
    durationMs,
  };
}

export function makePlaudMcpSource(opts: PlaudMcpOptions): PlaudSource {
  return {
    // Discovery uses this ONLY (scripts/plaud-find-id.ts). The pinned live
    // capture path never lists — makePlaudByIdCaptureProvider goes by id.
    async listFiles(): Promise<PlaudFileEntry[]> {
      const payload = parseToolResult(await mcpToolCall(opts, LIST_FILES_TOOL, {}), LIST_FILES_TOOL);
      const data = Array.isArray(payload.data) ? (payload.data as unknown[]) : [];
      return data
        .filter((d): d is Record<string, unknown> => d !== null && typeof d === "object")
        .map(toEntry)
        .filter((e): e is PlaudFileEntry => e !== null);
    },
    async get(id: string): Promise<PlaudFile | null> {
      const payload = parseToolResult(await mcpToolCall(opts, GET_FILE_TOOL, { file_id: id }), GET_FILE_TOOL);
      const entry = toEntry(payload);
      if (entry === null) return null;
      // The record MUST be the requested pinned id — never a near-miss.
      if (entry.id !== id) {
        throw new PlaudError("plaud_unavailable", "Plaud get_file returned a record whose id is not the requested pinned id — refused, no substitution");
      }
      const url = str(payload.presigned_url) || str(payload.presignedUrl);
      if (!url.startsWith("https://")) {
        throw new PlaudError("plaud_unavailable", "the pinned Plaud recording carries no https presigned URL — nothing is fetched");
      }
      const now = Date.now();
      return {
        ...entry,
        createdAt: entry.createdAt || new Date(now).toISOString(),
        durationMs: entry.durationMs ?? 0,
        presignedUrl: url,
        // The connector documents a 24 h window from issuance (= now).
        validUntil: new Date(now + PRESIGNED_URL_TTL_MS).toISOString(),
      };
    },
  };
}

// Magic-byte sniffing (the codec behind the URL is UNVERIFIED, so the bytes
// themselves decide, never the filename): Ogg container or MPEG audio.
function sniffCodec(bytes: Uint8Array): "ogg" | "mp3" | null {
  if (bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return "ogg";
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return "mp3"; // ID3
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "mp3"; // frame sync
  return null;
}

function ffmpegBinary(pathVar: string): string | null {
  for (const dir of pathVar.split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, os.platform() === "win32" ? "ffmpeg.exe" : "ffmpeg");
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* unreadable PATH entry: skip, never fatal */
    }
  }
  return null;
}

export function makePlaudMcpConverter(opts: PlaudMcpOptions): AudioConverter {
  const pathVar = opts.pathVar ?? process.env.PATH ?? "";
  return {
    async toWav16kMono(file: PlaudFile): Promise<Uint8Array> {
      // ONE fetch of the presigned URL, straight into memory. The URL never
      // enters a message, a temp path or a log — status codes only.
      const fetchImpl = opts.fetchImpl ?? ((u: string) => fetch(u));
      let res: { ok: boolean; status: number; arrayBuffer(): Promise<ArrayBufferLike> };
      try {
        res = await fetchImpl(file.presignedUrl);
      } catch {
        throw new PlaudError("plaud_unavailable", "Plaud presigned URL fetch failed (transport error) — no bytes were read");
      }
      if (!res.ok) {
        throw new PlaudError("plaud_unavailable", `Plaud presigned URL fetch failed with HTTP ${String(res.status)} — no bytes were read`);
      }
      const raw = new Uint8Array(await res.arrayBuffer());
      if (raw.length === 0) throw new PlaudError("plaud_unavailable", "Plaud clip download was empty — nothing converted");
      if (isWav16kMono(raw)) return raw; // already the exact target format
      const codec = sniffCodec(raw);
      if (codec === null) {
        throw new PlaudError("plaud_unavailable", "downloaded audio is not Ogg or MP3 (magic bytes unmatched) — refusing to relabel bytes as WAV");
      }
      const ffmpeg = ffmpegBinary(pathVar);
      if (ffmpeg === null) {
        throw new PlaudError("plaud_unavailable", "no ffmpeg on PATH — conversion to 16 kHz mono WAV is refused, raw bytes are never relabelled");
      }
      // 0600 temp workspace, deleted in finally. openSync("wx") + writeSync
      // keep this file outside the sanctioned-writer rule entirely.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-conv-"));
      const inPath = path.join(dir, `clip.${codec}`);
      const outPath = path.join(dir, "clip-16k.wav");
      try {
        const fd = fs.openSync(inPath, "wx", 0o600);
        try {
          fs.writeSync(fd, raw, 0, raw.length);
        } finally {
          fs.closeSync(fd);
        }
        const run = (opts.spawnSyncImpl ?? spawnSync)(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", inPath, "-vn", "-ar", "16000", "-ac", "1", "-f", "wav", outPath], {
          env: { HOME: opts.home ?? process.env.HOME ?? "", PATH: pathVar },
          stdio: "ignore",
          timeout: opts.timeoutMs ?? PLAUD_MCP_TIMEOUT_MS,
        });
        if (run.status !== 0) {
          throw new PlaudError("plaud_unavailable", `ffmpeg conversion failed (exit ${String(run.status ?? "signal")}) — no fake WAV`);
        }
        const wav = new Uint8Array(fs.readFileSync(outPath));
        if (!isWav16kMono(wav)) {
          throw new PlaudError("plaud_unavailable", "ffmpeg output is not a 16 kHz mono WAV — refused downstream");
        }
        return wav;
      } finally {
        for (const p of [inPath, outPath]) {
          try {
            if (fs.existsSync(p)) fs.unlinkSync(p);
          } catch {
            /* best-effort cleanup */
          }
        }
        try {
          fs.rmdirSync(dir);
        } catch {
          /* dir may still hold nothing worth chasing */
        }
      }
    },
  };
}

// The boot-time construction gate helper: PLAUD_MCP_BIN set AND the binary
// present on disk. False => the caller keeps plaud:null and liveNpcReady
// stays false with the refusal naming PLAUD_MCP_BIN.
export function plaudMcpBinUsable(bin: string): boolean {
  if (bin === "" || !path.isAbsolute(bin)) return false;
  try {
    return fs.existsSync(bin);
  } catch {
    return false;
  }
}
