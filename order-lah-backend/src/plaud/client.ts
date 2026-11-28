// B3 Plaud pickup — newest-only capture logic (plan §4), PURE offline:
// no child process is spawned, the Plaud MCP live child is gated on the
// credential route (§4 open item, UNRESOLVED) and is never constructed here.
//
// Rules implemented (plan §4):
//   - one new recording per turn, the newest unseen one;
//   - dedupe by recording id — an id already delivered is never delivered again;
//   - per-session cursor, so older recordings are never read after it advances;
//   - presigned download URLs are valid 24 h and are NEVER cached across
//     calls: every pickup re-fetches through the source (get -> fresh URL),
//     so an expired URL can always be replaced by another fetchNewest;
//   - a missing or throwing source maps to plaud_unavailable, never a crash.
//
// Codec behind the presigned URL is UNVERIFIED (plan §9), so conversion to
// 16 kHz mono WAV goes through an injected AudioConverter. Without one, this
// module refuses to label bytes as WAV — conversion stays UNIMPLEMENTED.

import { StubFailure, type CaptureProvider } from "../providers";
import type { ErrorCode } from "../types";
import { EMPTY_CURSOR, InMemoryPlaudCursorStore, type PlaudCursorState, type PlaudCursorStore } from "../cursor/store";

export type PlaudErrorCode = Extract<ErrorCode, "plaud_unavailable" | "live_refused">;

export class PlaudError extends StubFailure {
  constructor(
    code: PlaudErrorCode,
    message: string,
  ) {
    super(code, message);
    this.name = "PlaudError";
  }
}

// Fields per plan §4 (list_files / get_file verified shape).
export interface PlaudFileEntry {
  id: string;
  name?: string;
  createdAt: string; // start_at / created_at (ISO)
  durationMs?: number;
  serialNumber?: string;
}

export interface PlaudFile extends PlaudFileEntry {
  presignedUrl: string;
  // get_file's documented validity; re-fetched every pickup, never cached.
  validUntil: string;
}

export interface PlaudSource {
  listFiles(): Promise<PlaudFileEntry[]>;
  // Missing recording => null (never an exception the process must handle).
  get(id: string): Promise<PlaudFile | null>;
}

// Injectable 16 kHz mono WAV converter; tests use a fake, the real one is
// NOT part of B3 (see UNIMPLEMENTED note on makePlaudCaptureProvider).
export interface AudioConverter {
  toWav16kMono(file: PlaudFile): Promise<Uint8Array>;
}

// A fresh (never cached) handle for one picked-up recording.
export interface PlaudRecording {
  id: string;
  name: string;
  createdAt: string;
  durationMs: number;
  // Freshly fetched through the source during THIS pickup only.
  presignedUrl: string;
  urlValidUntil: string;
  fetchedAt: string;
  wav: Uint8Array;
}

// The B0-contract capture step: a ref plus pickup metadata. This module never
// builds the ASR data: URL — that lives in asr/meralion.ts and stays labelled
// data:audio/wav only after the converter guarantees a real 16 kHz mono WAV.
export interface PlaudClip {
  clipRef: string;
  recordingId: string;
  fetchedAt: string;
  wav: Uint8Array;
}

export const PRESIGNED_URL_TTL_MS = 24 * 60 * 60 * 1000;
const SEEN_IDS_RETAINED = 256;

function toEpoch(iso: string): number {
  return Date.parse(iso);
}

export interface PlaudClientOptions {
  // undefined/null => the live capture source is absent (the Mac fallback was
  // never wired) => every read maps to plaud_unavailable, never a crash.
  source?: PlaudSource | null;
  cursorStore: PlaudCursorStore;
  converter?: AudioConverter;
}

export class PlaudClient {
  constructor(private readonly opts: PlaudClientOptions) {}

  // The live Plaud route is the MCP child process. It is not spawned in B3
  // (no child process anywhere; credential route on a hosted backend is
  // UNRESOLVED per plan §4/§12), so this factory always refuses.
  static live(): PlaudClient {
    return new PlaudClient({ source: null, cursorStore: new InMemoryPlaudCursorStore() });
  }

  async fetchNewest(sessionId: string): Promise<PlaudRecording | null> {
    const source = this.opts.source;
    if (!source) {
      throw new PlaudError("plaud_unavailable", "no Plaud capture source is wired (live MCP child refused in B3; credential route unresolved)");
    }
    const cursor = (await this.opts.cursorStore.get(sessionId)) ?? EMPTY_CURSOR;

    let entries: PlaudFileEntry[];
    try {
      entries = await source.listFiles();
    } catch (e) {
      throw new PlaudError("plaud_unavailable", `Plaud list failed: ${e instanceof Error ? e.message : "unknown"}`);
    }

    // Newest unseen: strictly newer than the cursor AND an id never delivered.
    // Entries we cannot date (malformed/absent created_at) are skipped, not
    // fatal — a bad row in list_files must not kill the turn.
    let candidate: PlaudFileEntry | null = null;
    let candidateTime = 0;
    for (const e of entries) {
      if (!e || typeof e.id !== "string" || e.id === "" || typeof e.createdAt !== "string") continue;
      if (cursor.seenIds.includes(e.id)) continue;
      const t = toEpoch(e.createdAt);
      if (!Number.isFinite(t)) continue;
      if (t <= cursor.maxTimeMs) continue; // older-than-cursor: never read again
      if (candidate === null || t > candidateTime) {
        candidate = e;
        candidateTime = t;
      }
    }
    if (candidate === null) return null;

    let file: PlaudFile | null;
    try {
      file = await source.get(candidate.id);
    } catch (e) {
      throw new PlaudError("plaud_unavailable", `Plaud get_file failed for ${candidate.id}: ${e instanceof Error ? e.message : "unknown"}`);
    }
    if (file === null) return null; // vanished between list and get: not an error, nothing delivered
    const validUntil = typeof file.validUntil === "string" ? toEpoch(file.validUntil) : Number.NaN;
    if (typeof file.presignedUrl !== "string" || file.presignedUrl === "" || !(validUntil > Date.now())) {
      // No usable audio behind this id (absent, already expired, or an
      // undatable validity window). Consume the id only — the time cursor
      // stays put so older unread recordings are not locked out; the next
      // pickup moves on instead of wedging the session.
      await this.markSeen(sessionId, cursor, candidate.id, null);
      return null;
    }

    // Convert BEFORE advancing: a failed pickup leaves the cursor untouched,
    // so the same recording can be retried on a later turn.
    const wav = await this.convert(file);
    await this.markSeen(sessionId, cursor, candidate.id, candidateTime);
    return {
      id: candidate.id,
      name: typeof file.name === "string" ? file.name : candidate.id,
      createdAt: candidate.createdAt,
      durationMs: typeof file.durationMs === "number" ? file.durationMs : 0,
      // Fresh from this get() call only — never stored, never reused later.
      presignedUrl: file.presignedUrl,
      urlValidUntil: file.validUntil,
      fetchedAt: new Date().toISOString(),
      wav,
    };
  }

  // True while a previously returned URL is still inside its documented
  // 24 h window — the expiry clock the caller checks before re-fetching
  // through this client (fetchNewest again always goes back to the source).
  static urlUsable(rec: Pick<PlaudRecording, "urlValidUntil">, now = Date.now()): boolean {
    const until = toEpoch(rec.urlValidUntil);
    return Number.isFinite(until) && until > now;
  }

  // B7: the PINNED recording, selected by exact id — never "newest", never a
  // local or bundled copy, and the per-session cursor is not consulted or
  // advanced (the same approved recording is re-fetched through the source on
  // every turn, so a fresh presigned URL is always used, never a cached one).
  async fetchById(recordingId: string): Promise<PlaudRecording> {
    const source = this.opts.source;
    if (!source) {
      throw new PlaudError("plaud_unavailable", "no Plaud capture source is wired (live MCP child refused in B3; credential route unresolved)");
    }
    if (recordingId === "") {
      throw new PlaudError("plaud_unavailable", "PLAUD_RECORDING_ID is not set — the live path pins one id, never newest-only");
    }
    let file: PlaudFile | null;
    try {
      file = await source.get(recordingId);
    } catch (e) {
      throw new PlaudError("plaud_unavailable", `Plaud get_file failed for the pinned id: ${e instanceof Error ? e.message : "unknown"}`);
    }
    if (file === null) {
      throw new PlaudError("plaud_unavailable", "the pinned Plaud recording does not exist (no substitution — the live path never falls back to newest or local audio)");
    }
    const validUntil = typeof file.validUntil === "string" ? toEpoch(file.validUntil) : Number.NaN;
    if (typeof file.presignedUrl !== "string" || file.presignedUrl === "" || !(validUntil > Date.now())) {
      throw new PlaudError("plaud_unavailable", "the pinned Plaud recording has no fresh presigned URL (absent or expired) — no bytes fetched, nothing substituted");
    }
    const wav = await this.convert(file);
    return {
      id: recordingId,
      name: typeof file.name === "string" ? file.name : recordingId,
      createdAt: typeof file.createdAt === "string" ? file.createdAt : new Date().toISOString(),
      durationMs: typeof file.durationMs === "number" ? file.durationMs : 0,
      presignedUrl: file.presignedUrl,
      urlValidUntil: file.validUntil,
      fetchedAt: new Date().toISOString(),
      wav,
    };
  }

  private async convert(file: PlaudFile): Promise<Uint8Array> {
    const converter = this.opts.converter;
    if (!converter) {
      throw new PlaudError(
        "plaud_unavailable",
        "UNIMPLEMENTED in B3: no 16 kHz mono WAV converter is wired — raw Plaud bytes are never relabelled as WAV",
      );
    }
    let wav: Uint8Array;
    try {
      wav = await converter.toWav16kMono(file);
    } catch (e) {
      throw new PlaudError("plaud_unavailable", `audio conversion failed: ${e instanceof Error ? e.message : "unknown"}`);
    }
    if (!(wav instanceof Uint8Array) || wav.length === 0) {
      throw new PlaudError("plaud_unavailable", "converter returned no audio bytes");
    }
    return wav;
  }

  private async markSeen(sessionId: string, cursor: PlaudCursorState, id: string, newTimeMs: number | null): Promise<void> {
    const seen = [...cursor.seenIds, id].slice(-SEEN_IDS_RETAINED);
    await this.opts.cursorStore.set(sessionId, {
      version: 1,
      maxTimeMs: newTimeMs === null ? cursor.maxTimeMs : Math.max(cursor.maxTimeMs, newTimeMs),
      seenIds: seen,
      updatedAt: new Date().toISOString(),
    });
  }
}

export interface PlaudCaptureOptions {
  sessionId: string;
  cursorStore: PlaudCursorStore;
  source?: PlaudSource | null;
  converter?: AudioConverter;
}

// B0-contract capture provider for the PINNED recording (B7 live path).
// Same refusal semantics as makePlaudCaptureProvider: no wired source =>
// plaud_unavailable; non-WAV converter output never passes downstream.
export function makePlaudByIdCaptureProvider(opts: {
  recordingId: string;
  source?: PlaudSource | null;
  converter?: AudioConverter;
}): CaptureProvider {
  const client = new PlaudClient({
    source: opts.source ?? null,
    cursorStore: new InMemoryPlaudCursorStore(),
    converter: opts.converter,
  });
  return {
    async fetchNewest(): Promise<{ clipRef: string }> {
      const rec = await client.fetchById(opts.recordingId);
      return { clipRef: `wav:base64:${Buffer.from(rec.wav).toString("base64")}` };
    },
  };
}
// B0 CaptureProvider adapter. fetchNewest() resolves to a labelled inline
// WAV ref (wav:base64,<b64>) consumable by makeMeralionAsrProvider, or null
// when nothing new exists. No converter wired => UNIMPLEMENTED: the call
// fails with plaud_unavailable rather than passing raw bytes downstream.
export function makePlaudCaptureProvider(opts: PlaudCaptureOptions): CaptureProvider {
  const client = new PlaudClient({ source: opts.source, cursorStore: opts.cursorStore, converter: opts.converter });
  return {
    async fetchNewest(): Promise<{ clipRef: string }> {
      const rec = await client.fetchNewest(opts.sessionId);
      if (rec === null) throw new StubFailure("plaud_unavailable", "no new Plaud recording is available for this turn");
      return { clipRef: `wav:base64:${Buffer.from(rec.wav).toString("base64")}` };
    },
  };
}
