// B5b A: signed, short-lived audio delivery.
//
// GET /audio/:id?expires=<unix seconds>&sig=<hex hmac> serves the bytes the
// pipeline actually produced, to ANY plain HTTP player: the credential is in
// the URL, so no custom header is required.
//
//   sig = HMAC-SHA256 over `${id}|${expires}` keyed by the value of the env
//   var named AUDIO_URL_SECRET. Only that NAME appears in this file; the
//   secret value never enters a response, a message, a returned URL or a log.
//   Expiry is 10 minutes and is baked into the signed payload, so a tampered
//   expiry (or id) fails the constant-time comparison.
//   403 = bad or expired signature; 404 = no bytes for this id.
//
// Missing secret => the route refuses every signed id and makeAudioUrlSigner
// issues nothing: "servable" downstream can only become true when this module
// actually handed back a URL.
//
// The route only claims ids shaped like cache keys (64-hex). Anything else is
// passed to next(), so the pre-existing express.static("./audio") behavior for
// mock fixtures — including its 404s — is untouched. It emits ONE redacted
// access line per handled request (B6j: never the query, never the signature)
// and nothing here writes files.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NextFunction, Request, Response } from "express";
import type { AudioCache } from "./audioCache";
import type { RecordedEnglishClip } from "./fixtures";

/** Signed links are valid for ten minutes. */
export const AUDIO_URL_TTL_SECONDS = 600;
/** The NAME of the env var holding the HMAC key — never its value. */
export const AUDIO_URL_SECRET_ENV = "AUDIO_URL_SECRET";
/** A signed audio id is a cache key: lowercase sha256 hex, nothing else. */
const AUDIO_ID = /^[0-9a-f]{64}$/;
const SIG_HEX = /^[0-9a-f]{64}$/;

export function audioUrlSecretFrom(env: NodeJS.ProcessEnv): string {
  return env[AUDIO_URL_SECRET_ENV] ?? "";
}

export interface AudioBlob {
  bytes: Uint8Array;
  contentType: string;
}

/** Where the route reads bytes from. Implemented for the approved recorded
 * clip map and for the audio cache; both are injected, so the route itself
 * names no directory and holds no cache reference. */
export interface AudioBytesSource {
  lookup(id: string): Promise<AudioBlob | null>;
}

// An id is a digest of the clip file NAME, never the name itself: the URL
// carries no filesystem hint and a client cannot probe other clips' ids.
export function clipAudioId(fileName: string): string {
  return createHash("sha256").update(`clip|${fileName}`).digest("hex");
}

function fourCC(bytes: Uint8Array, off: number, len: number): string {
  let out = "";
  for (let i = off; i < off + len && i < bytes.length; i += 1) out += String.fromCharCode(bytes[i] ?? 0);
  return out;
}

/** Content type from the payload's own magic bytes; null when unrecognized.
 * The type is derived from bytes, never from a client-supplied extension. */
export function sniffAudioContentType(bytes: Uint8Array): string | null {
  if (bytes.length >= 12 && fourCC(bytes, 0, 4) === "RIFF" && fourCC(bytes, 8, 4) === "WAVE") return "audio/wav";
  if (bytes.length >= 4 && fourCC(bytes, 0, 4) === "OggS") return "audio/ogg";
  if (bytes.length >= 12 && fourCC(bytes, 4, 4) === "ftyp") return "audio/mp4";
  if (bytes.length >= 3 && fourCC(bytes, 0, 3) === "ID3") return "audio/mpeg";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] ?? 0) >= 0xe0) return "audio/mpeg";
  return null;
}

// Only for a name from the approved clip map (never for a client string).
function mapContentType(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  switch (dot < 0 ? "" : fileName.slice(dot + 1).toLowerCase()) {
    case "wav":
      return "audio/wav";
    case "m4a":
    case "mp4":
      return "audio/mp4";
    case "mp3":
      return "audio/mpeg";
    case "ogg":
      return "audio/ogg";
    default:
      return "application/octet-stream";
  }
}

function safeClipPath(audioDir: string, fileName: string): string | null {
  // The map is code-approved, but a name with a separator or ".." could walk
  // outside the served directory — refuse such entries rather than read them.
  if (fileName === "" || fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) return null;
  return join(audioDir, fileName);
}

export function makeClipAudioSource(clips: readonly RecordedEnglishClip[], audioDir: string): AudioBytesSource {
  const byId = new Map<string, RecordedEnglishClip>();
  for (const clip of clips) byId.set(clipAudioId(clip.fileName), clip);
  return {
    async lookup(id) {
      const clip = byId.get(id);
      if (clip === undefined) return null;
      const file = safeClipPath(audioDir, clip.fileName);
      if (file === null || !existsSync(file)) return null;
      const bytes = new Uint8Array(readFileSync(file));
      return { bytes, contentType: sniffAudioContentType(bytes) ?? mapContentType(clip.fileName) };
    },
  };
}

/** Cache-backed source: the LIVE provenance namespace ONLY. Stub fixture
 * bytes stay unreachable through a URL that reads like real served audio —
 * the existing cache already refuses a cross-namespace read. */
export function makeCacheAudioSource(cache: AudioCache): AudioBytesSource {
  return {
    async lookup(id) {
      if (!AUDIO_ID.test(id)) return null;
      const bytes = await cache.get(id, "live");
      if (bytes === null) return null;
      return { bytes, contentType: sniffAudioContentType(bytes) ?? "application/octet-stream" };
    },
  };
}

export function makeCompositeAudioSource(sources: readonly AudioBytesSource[]): AudioBytesSource {
  return {
    async lookup(id) {
      for (const source of sources) {
        const found = await source.lookup(id);
        if (found !== null) return found;
      }
      return null;
    },
  };
}

export function audioSignature(id: string, expiresSeconds: number, secret: string): string {
  return createHmac("sha256", secret).update(`${id}|${String(expiresSeconds)}`).digest("hex");
}

// Both sides hashed first: timingSafeEqual then always sees equal lengths, so
// neither a length difference nor a matching prefix is observable.
function digestMatches(expected: string, presented: string): boolean {
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(presented).digest();
  return timingSafeEqual(a, b);
}

/** The signer the turn path uses. sign() returns null — no URL, nothing
 * servable — when the secret is missing or the id is not a cache key. */
export interface AudioUrlSigner {
  sign(id: string): string | null;
}

export function makeAudioUrlSigner(
  secret: string,
  publicBaseUrl: string,
  opts: { now?: () => number; ttlSeconds?: number } = {},
): AudioUrlSigner {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlSeconds === undefined ? AUDIO_URL_TTL_SECONDS : opts.ttlSeconds;
  const base = publicBaseUrl.endsWith("/") ? publicBaseUrl.slice(0, -1) : publicBaseUrl;
  return {
    sign(id) {
      if (secret === "") return null;
      if (!AUDIO_ID.test(id)) return null;
      const expires = Math.floor(now() / 1000) + ttl;
      const sig = audioSignature(id, expires, secret);
      const link = `/audio/${id}?expires=${String(expires)}&sig=${sig}`;
      return base === "" ? link : `${base}${link}`;
    },
  };
}

export type AudioUrlCheck = "ok" | "malformed" | "bad_signature" | "expired";

function param(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function checkAudioUrl(
  id: string,
  expiresRaw: string | null,
  sigRaw: string | null,
  secret: string,
  nowMs: number,
): AudioUrlCheck {
  if (!AUDIO_ID.test(id)) return "malformed";
  if (expiresRaw === null || sigRaw === null || secret === "") return "malformed";
  if (!/^\d+$/.test(expiresRaw) || !SIG_HEX.test(sigRaw)) return "malformed";
  const expires = Number(expiresRaw);
  if (!Number.isFinite(expires)) return "malformed";
  if (!digestMatches(audioSignature(id, expires, secret), sigRaw)) return "bad_signature";
  if (nowMs / 1000 > expires) return "expired";
  return "ok";
}

function refuse(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

export interface AudioRouteDeps {
  secret: string;
  source: AudioBytesSource;
  now?: () => number;
  // Redacted access-log sink (default console.log). One line per handled
  // audio GET: method, path WITHOUT query, status, whether a Range header
  // was present, bytes sent. Never the expires or sig query values.
  log?: (line: string) => void;
}

// B6j: iOS players (expo-audio's AVPlayer underneath) probe with
// Range: bytes=0-1 and need a 206 + Content-Range answer to stream a .m4a.
// Single-range requests get exactly the requested slice; anything malformed
// or multi-range falls back to a full 200 (RFC 7233 allows ignoring Range),
// and a start past the end is 416 with Content-Range: bytes */total.
const RANGE_SINGLE = /^bytes=(\d*)-(\d*)$/;

interface RangeOutcome {
  status: number;
  start: number;
  end: number;
}

export function resolveAudioRange(rangeHeader: unknown, total: number): RangeOutcome | null {
  if (typeof rangeHeader !== "string" || rangeHeader === "") return null;
  const m = RANGE_SINGLE.exec(rangeHeader.trim());
  if (m === null || (m[1] === "" && m[2] === "")) return null; // multi/unknown: full 200
  const first = m[1] === "" ? null : Number(m[1]);
  const last = m[2] === "" ? null : Number(m[2]);
  if (first === null && last !== null) {
    // suffix: the final <last> bytes
    const start = Math.max(0, total - last);
    return { status: 206, start, end: total - 1 };
  }
  const start = first as number;
  const end = last === null || last >= total ? total - 1 : last;
  if (!Number.isFinite(start) || start < 0 || start >= total || start > end) {
    return { status: 416, start, end };
  }
  return { status: 206, start, end };
}

/** The ONE redacted line for a handled audio request: no query, no sig. */
export function audioAccessLogLine(method: string, id: string, status: number, hadRange: boolean, bytesSent: number): string {
  return `[audio] ${method} /audio/${id} status=${String(status)} range=${hadRange ? "yes" : "no"} bytes=${String(bytesSent)}`;
}

/** The GET /audio/:id handler. Never logs the secret, the token or any query
 * value; never puts a provider key or the app token into a redirect or
 * message. B6j: emits one redacted access line per handled request. */
export function makeAudioRouteHandler(deps: AudioRouteDeps): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  return async (req, res, next) => {
    const id = String(req.params.id);
    // Not a signed-audio id: leave the pre-existing static/mock behavior alone.
    if (!AUDIO_ID.test(id)) {
      next();
      return;
    }
    const hadRange = typeof req.headers.range === "string" && req.headers.range !== "";
    const finish = (status: number, bytesSent: number): void => {
      log(audioAccessLogLine(String(req.method), id, status, hadRange, bytesSent));
    };
    if (deps.secret === "") {
      refuse(res, 403, "audio_url_unavailable", `${AUDIO_URL_SECRET_ENV} is not set — the audio route refuses and no signed URL is issued`);
      finish(403, 0);
      return;
    }
    const check = checkAudioUrl(id, param(req.query.expires), param(req.query.sig), deps.secret, now());
    if (check === "expired") {
      refuse(res, 403, "audio_url_expired", "this audio link is past its expiry — request the turn again for a new link");
      finish(403, 0);
      return;
    }
    if (check !== "ok") {
      refuse(res, 403, "audio_url_invalid", "this audio link is not signed correctly");
      finish(403, 0);
      return;
    }
    const blob = await deps.source.lookup(id);
    if (blob === null) {
      refuse(res, 404, "not_found", "no audio bytes for this id");
      finish(404, 0);
      return;
    }
    const total = blob.bytes.byteLength;
    // private, no-store: a signed link is short-lived and must not be cached
    // by a shared proxy beyond its own validity.
    const range = resolveAudioRange(req.headers.range, total);
    if (range !== null && range.status === 416) {
      res
        .status(416)
        .set("Content-Range", `bytes */${String(total)}`)
        .set("Accept-Ranges", "bytes")
        .end();
      finish(416, 0);
      return;
    }
    if (range !== null) {
      const slice = blob.bytes.subarray(range.start, range.end + 1);
      res
        .status(206)
        .set("Content-Type", blob.contentType)
        .set("Content-Length", String(slice.byteLength))
        .set("Content-Range", `bytes ${String(range.start)}-${String(range.end)}/${String(total)}`)
        .set("Accept-Ranges", "bytes")
        .set("Cache-Control", "private, no-store")
        .end(Buffer.from(slice));
      finish(206, slice.byteLength);
      return;
    }
    res
      .status(200)
      .set("Content-Type", blob.contentType)
      .set("Content-Length", String(total))
      .set("Accept-Ranges", "bytes")
      .set("Cache-Control", "private, no-store")
      .end(blob.bytes);
    finish(200, total);
  };
}
