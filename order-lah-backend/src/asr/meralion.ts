// B8 (verified against https://api.meralion.ai/v1/openapi.json): the
// transcription request schema is EXACTLY {audio_url} — MERaLiONTranscription-
// APIRequest has required ["audio_url"] and NO model field, so none is ever
// sent. Auth is the APIKeyHeader security scheme: header "x-api-key". The
// response is a ChatCompletionResponse: transcript at choices[0].message.
// content with a required usage object (total_tokens feeds the free-tier
// counters in src/livePricing.ts). Empty audio and audio over 30 s are
// refused; HTTP 429 stops the leg with NO retry (exactly one attempt).
//
// B3 LIVE REFUSAL stands: nothing in the transcription logic instantiates a
// transport or reads an API key from the environment — the key arrives only
// as a caller-supplied argument. Callers without a transport still get
// live_refused even when LIVE_ENABLED=true or a key exists. Tests inject
// fakes; the documented host constants are never contacted from the logic.

import { StubFailure, type AsrProvider } from "../providers";
import type { ErrorCode } from "../types";

// B3-local detail code for "the bytes are not actually 16 kHz mono WAV".
// invalid_audio is NOT a B0 envelope code: when it crosses the provider
// boundary it maps to asr_failed, so the B0 contract stays intact.
export type AsrErrorCode = Extract<ErrorCode, "asr_failed" | "live_refused"> | "invalid_audio";

export class AsrError extends Error {
  constructor(
    public readonly code: AsrErrorCode,
    message: string,
  ) {
    super(`asr(${code}): ${message}`);
    this.name = "AsrError";
  }
}

// Contract facts (plan §9 MERaLiON row: endpoint/JSON body/transcript path
// VERIFIED; model enum UNVERIFIED, so no model id is sent until the first
// approved call confirms it). These strings document the route; nothing in
// this module can issue a request to them without an injected transport.
export const ASR_HTTP_METHOD = "POST";
export const ASR_API_HOST = "https://api.meralion.ai";
export const ASR_API_PATH = "/v1/audio/transcriptions";
export const ASR_DATA_URL_PREFIX = "data:audio/wav;base64,";

// Plan §3.2: silence on the clip is reported, never invented as speech.
export const SILENCE_TRANSCRIPT = "(the helper said nothing)";

// MERaLiON accepts 16 kHz mono WAV (plan §0.4 — send WAV regardless of the
// console's format enum).
export const ASR_SAMPLE_RATE_HZ = 16000;
export const ASR_CHANNELS = 1;
export const ASR_BITS_PER_SAMPLE = 16;

// One request/response pair, transport-shaped so a fake can record it and no
// real HTTP layer exists in this module.
export interface AsrHttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface AsrHttpResponse {
  ok: boolean;
  status: number;
  json: unknown;
}

export type AsrTransport = (req: AsrHttpRequest) => Promise<AsrHttpResponse>;

// B3 refuses any real transport: the live path is not implemented here, and
// this function never looks at env keys or LIVE_ENABLED.
export function liveRefusingTransport(): AsrTransport {
  return async () => {
    throw new AsrError("live_refused", "B3 ships no live MERaLiON transport (offline stubs only)");
  };
}

// B7: the real hosted transport, constructed ONLY by server.ts behind the
// LIVE_NPC + LIVE_PAID_CALLS gates and wrapped per-call in the spend gate.
// Like src/nosana/http.ts makeFetchInvoker, it names no client library and
// wraps the runtime's own request function BY REFERENCE, so tests inject a
// fake and no code path here reaches the network on its own.
export function makeFetchAsrTransport(): AsrTransport {
  const transport = globalThis.fetch;
  if (typeof transport !== "function") {
    throw new Error("this runtime exposes no HTTP request function — the ASR path stays closed");
  }
  return async (req) => {
    const res = await transport(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
    });
    const json = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, json };
  };
}

// The transcription URL: the documented host unless MERALION_BASE_URL names
// another base. The path is the verified OpenAI-style route.
export function asrUrlFrom(base: string): string {
  const b = base.trim().replace(/\/+$/, "");
  return (b === "" ? ASR_API_HOST : b) + ASR_API_PATH;
}

// Minimal RIFF/WAVE builder for the offline fake converter and tests. Output
// is a real 16 kHz mono 16-bit PCM WAV, so bytes that pass validateWav16kMono
// can legitimately be labelled WAV.
export function buildWav16kMonoPcm(pcm: Uint8Array, sampleRate = ASR_SAMPLE_RATE_HZ): Uint8Array {
  const channels = ASR_CHANNELS;
  const bits = ASR_BITS_PER_SAMPLE;
  const byteRate = (sampleRate * channels * bits) / 8;
  const out = new Uint8Array(44 + pcm.length);
  const dv = new DataView(out.buffer);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) out[off + i] = s.charCodeAt(i);
  };
  ascii(0, "RIFF");
  dv.setUint32(4, 36 + pcm.length, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, byteRate, true);
  dv.setUint16(32, (channels * bits) / 8, true);
  dv.setUint16(34, bits, true);
  ascii(36, "data");
  dv.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

// True only when the bytes really are 16 kHz mono 16-bit PCM WAV. Unconverted
// or differently shaped audio must never be relabelled and sent as WAV.
export function isWav16kMono(bytes: Uint8Array): boolean {
  return validateWav16kMono(bytes) === null;
}

// null => valid; otherwise a human-readable reason.
export function validateWav16kMono(bytes: Uint8Array): string | null {
  if (bytes.length < 44) return "shorter than a 44-byte WAV header";
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (off: number) => String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return "missing RIFF/WAVE magic";
  if (tag(12) !== "fmt ") return "first chunk is not fmt";
  const fmtLen = dv.getUint32(16, true);
  if (fmtLen < 16 || 12 + 8 + fmtLen > bytes.length) return "malformed fmt chunk size";
  const audioFormat = dv.getUint16(20, true);
  if (audioFormat !== 1) return `format ${String(audioFormat)} is not PCM`;
  if (dv.getUint16(22, true) !== ASR_CHANNELS) return "not mono";
  if (dv.getUint32(24, true) !== ASR_SAMPLE_RATE_HZ) return "not 16 kHz";
  if (dv.getUint16(34, true) !== ASR_BITS_PER_SAMPLE) return "not 16-bit";
  // Walk the chunk list to find data and confirm the declared payload fits.
  let off = 12 + 8 + fmtLen;
  let dataSize = -1;
  while (off + 8 <= bytes.length) {
    const id = tag(off);
    const size = dv.getUint32(off + 4, true);
    if (id === "data") {
      dataSize = size;
      break;
    }
    off += 8 + size + (size % 2);
  }
  if (dataSize < 0) return "no data chunk";
  if (off + 8 + dataSize > bytes.length) return "data chunk larger than the payload";
  return null;
}

export function buildAsrBody(wav: Uint8Array): string {
  // The OpenAPI request schema requires ONLY audio_url — no model field.
  return JSON.stringify({ audio_url: ASR_DATA_URL_PREFIX + Buffer.from(wav).toString("base64") });
}

export function buildAsrHeaders(apiKey: string): Record<string, string> {
  // The key is a caller-supplied argument, never read from the environment.
  // Verified against the OpenAPI security scheme: apiKey in header X-API-Key.
  return {
    "content-type": "application/json",
    "x-api-key": apiKey,
  };
}

// Transcript strictly at choices[0].message.content; wrong shape is an
// explicit failure, never a guess at another field.
export function extractTranscript(payload: unknown): string {
  const choices = (payload as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new AsrError("asr_failed", "response has no choices[] — transcript shape not recognized");
  }
  const message = (choices[0] as { message?: unknown } | undefined)?.message;
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content !== "string") {
    throw new AsrError("asr_failed", "choices[0].message.content is missing or not a string");
  }
  return content;
}

// Seconds of PCM audio a valid 16 kHz mono 16-bit WAV carries (data chunk /
// byte rate). null only for bytes validateWav16kMono already refuses.
export function wavDurationSeconds(bytes: Uint8Array): number | null {
  if (validateWav16kMono(bytes) !== null) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const byteRate = dv.getUint32(28, true);
  if (byteRate <= 0) return null;
  let off = 12 + 8 + dv.getUint32(16, true);
  while (off + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
    const size = dv.getUint32(off + 4, true);
    if (id === "data") return Math.min(size, bytes.length - off - 8) / byteRate;
    off += 8 + size + (size % 2);
  }
  return null;
}

// The hosted transcription chunk processes at most 30 s per request (the
// OpenAPI description: auto-chunking is per 30 s) — longer or silent audio is
// refused client-side, never sent.
export const ASR_MAX_AUDIO_SECONDS = 30;

/** usage.total_tokens when the response carries it (free-tier accounting). */
export function extractUsageTotalTokens(payload: unknown): number | null {
  const usage = (payload as { usage?: unknown } | null)?.usage;
  const total = (usage as { total_tokens?: unknown } | undefined)?.total_tokens;
  return typeof total === "number" && Number.isFinite(total) ? total : null;
}

// Seconds of audio carried by an already-built request body — for the
// free-tier audio-hour counter. Un-parseable bodies count 0 (never throws).
export function asrBodyAudioSeconds(body: string): number {
  try {
    const parsed = JSON.parse(body) as { audio_url?: unknown };
    if (typeof parsed.audio_url !== "string" || !parsed.audio_url.startsWith(ASR_DATA_URL_PREFIX)) return 0;
    const bytes = new Uint8Array(Buffer.from(parsed.audio_url.slice(ASR_DATA_URL_PREFIX.length), "base64"));
    return wavDurationSeconds(bytes) ?? 0;
  } catch {
    return 0;
  }
}

export interface TranscribeOptions {
  wav: Uint8Array;
  apiKey: string;
  transport: AsrTransport;
  url?: string;
}

// Exactly one request per call (no retries, and 429 is final). Throws
// AsrError with code asr_failed on any HTTP or shape failure, invalid_audio
// on non-WAV, silent or over-30-second input.
export async function transcribeWav(opts: TranscribeOptions): Promise<string> {
  const bad = validateWav16kMono(opts.wav);
  if (bad !== null) {
    throw new AsrError("invalid_audio", `audio is not 16 kHz mono 16-bit PCM WAV (${bad}) — refusing to relabel it as WAV`);
  }
  const seconds = wavDurationSeconds(opts.wav);
  if (seconds === null || seconds <= 0) {
    throw new AsrError("invalid_audio", "audio carries no samples (empty) — request not built");
  }
  if (seconds > ASR_MAX_AUDIO_SECONDS) {
    throw new AsrError("invalid_audio", `audio is ${seconds.toFixed(1)} s, over the ${String(ASR_MAX_AUDIO_SECONDS)} s ceiling — request not built`);
  }
  if (opts.apiKey.trim() === "") {
    throw new AsrError("asr_failed", "no API key supplied — request not built");
  }
  const req: AsrHttpRequest = {
    method: ASR_HTTP_METHOD,
    url: opts.url ?? ASR_API_HOST + ASR_API_PATH,
    headers: buildAsrHeaders(opts.apiKey),
    body: buildAsrBody(opts.wav),
  };
  let res: AsrHttpResponse;
  try {
    res = await opts.transport(req);
  } catch (e) {
    if (e instanceof AsrError) throw e;
    throw new AsrError("asr_failed", `transport failed: ${e instanceof Error ? e.message : "unknown"}`);
  }
  if (res.status === 429) {
    // Rate limited: STOP. Never a retry — exactly one attempt already ran.
    throw new AsrError("asr_failed", "HTTP 429 from the ASR endpoint (rate limited) — stopped, no retry");
  }
  if (!res.ok) {
    throw new AsrError("asr_failed", `HTTP ${String(res.status)} from the ASR endpoint`);
  }
  const text = extractTranscript(res.json).trim();
  // Silence is reported as the fixed line, never invented as speech and
  // never mapped to an error.
  return text === "" ? SILENCE_TRANSCRIPT : text;
}

// B0 AsrProvider adapter. Without an injected transport every call is
// refused — that is the B3 state of this provider.
export interface MeralionAsrOptions {
  apiKey?: string;
  transport?: AsrTransport;
  url?: string;
}

export function makeMeralionAsrProvider(opts: MeralionAsrOptions = {}): AsrProvider {
  return {
    async transcribe(clipRef: string): Promise<string> {
      if (!opts.transport || (opts.apiKey ?? "") === "") {
        throw new StubFailure("live_refused", "live ASR refused in B3 — no transport/key wired (stub-only, offline)");
      }
      if (!/^wav:base64:/.test(clipRef)) {
        throw new StubFailure("asr_failed", `clip ref "${clipRef.slice(0, 24)}" is not an inline 16 kHz WAV payload`);
      }
      const wav = new Uint8Array(Buffer.from(clipRef.slice("wav:base64:".length), "base64"));
      try {
        return await transcribeWav({
          wav,
          apiKey: opts.apiKey ?? "",
          transport: opts.transport,
          url: opts.url,
        });
      } catch (e) {
        if (e instanceof StubFailure) throw e;
        // invalid_audio is internal detail; the envelope code is asr_failed.
        const code: ErrorCode = e instanceof AsrError && e.code !== "invalid_audio" ? e.code : "asr_failed";
        throw new StubFailure(code, e instanceof Error ? e.message : "asr failed");
      }
    },
  };
}
