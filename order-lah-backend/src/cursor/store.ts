// B3 Plaud cursor store — per-session "already read" state so older
// recordings are never re-delivered (plan §4).
//
// TEMPORARY LOCAL-ONLY DEVIATION: a JSON-file adapter with atomic publish
// (fully written + fsynced temp file, then linked into place under the final
// name). It survives a process restart on THIS machine only. The plan's
// durable home for this state is the Postgres store (sessions table already
// carries plaudCursor in store.ts); this interface is shaped for that swap:
// async get/set keyed by sessionId, one snapshot per session. No deployment
// claim — Render Free's filesystem is ephemeral.

import fs from "node:fs";

export interface PlaudCursorState {
  version: 1;
  // Newest created_at (epoch ms) accepted so far; 0 = nothing read yet.
  maxTimeMs: number;
  // Recording ids already delivered (dedupe even when ids reappear in a list).
  seenIds: string[];
  updatedAt: string;
}

export interface PlaudCursorStore {
  get(sessionId: string): Promise<PlaudCursorState | null>;
  set(sessionId: string, state: PlaudCursorState): Promise<void>;
}

export const EMPTY_CURSOR: Readonly<PlaudCursorState> = Object.freeze({
  version: 1,
  maxTimeMs: 0,
  seenIds: [],
  updatedAt: "1970-01-01T00:00:00.000Z",
});

export class InMemoryPlaudCursorStore implements PlaudCursorStore {
  private states = new Map<string, PlaudCursorState>();

  async get(sessionId: string): Promise<PlaudCursorState | null> {
    const s = this.states.get(sessionId);
    return s ? { ...s, seenIds: [...s.seenIds] } : null;
  }

  async set(sessionId: string, state: PlaudCursorState): Promise<void> {
    this.states.set(sessionId, { ...state, seenIds: [...state.seenIds] });
  }
}

// A corrupt or unreadable cursor file is treated as absent (fresh session
// start), never a crash: the client then re-reads only what is genuinely
// newer than epoch, and dedupe still protects within the session.
function sanitize(parsed: unknown): PlaudCursorState | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const p = parsed as Partial<PlaudCursorState>;
  if (p.version !== 1 || typeof p.maxTimeMs !== "number" || !Number.isFinite(p.maxTimeMs) || p.maxTimeMs < 0) {
    return null;
  }
  if (!Array.isArray(p.seenIds) || !p.seenIds.every((id) => typeof id === "string")) return null;
  return {
    version: 1,
    maxTimeMs: p.maxTimeMs,
    seenIds: p.seenIds as string[],
    updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : new Date().toISOString(),
  };
}

export class FilePlaudCursorStore implements PlaudCursorStore {
  private constructor(private readonly dir: string) {}

  // Opens the local directory (created if missing). Throws only when the
  // directory is unusable — fail closed and explicitly, like FileAudioCache.
  static open(dir: string): FilePlaudCursorStore {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.readdirSync(dir);
    } catch (e) {
      throw new Error(`plaud cursor directory is not usable (${dir}): ${e instanceof Error ? e.message : "unknown"}`);
    }
    return new FilePlaudCursorStore(dir);
  }

  private pathFor(sessionId: string): string {
    // Session ids become file names, so they must be opaque tokens: no path
    // separators, no traversal, no leading dot, bounded length. Anything else
    // is rejected rather than sanitised.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId) || sessionId.includes("..")) {
      throw new Error(`invalid session id for cursor file: ${sessionId.slice(0, 24)}`);
    }
    return `${this.dir}/cursor-${sessionId}.json`;
  }

  async get(sessionId: string): Promise<PlaudCursorState | null> {
    // Computed OUTSIDE the try: an invalid session id is an explicit error,
    // never swallowed into "no cursor" (which would silently re-read history).
    const file = this.pathFor(sessionId);
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return null; // absent = no cursor yet
    }
    try {
      return sanitize(JSON.parse(raw));
    } catch {
      return null; // corrupt = treated as absent
    }
  }

  async set(sessionId: string, state: PlaudCursorState): Promise<void> {
    const file = this.pathFor(sessionId);
    const tmp = `${file}.tmp-${String(process.pid)}-${Math.random().toString(36).slice(2)}`;
    const body = JSON.stringify({ ...state, seenIds: [...state.seenIds] }, null, 2) + "\n";
    // Fully materialise the temp file (write + fsync + close) before it is
    // ever reachable under the final name.
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, body, 0, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Atomic publish without an in-place overwrite primitive: a hard link
    // creates the final name pointing at the complete temp inode, so a reader
    // sees either no cursor or the whole new one — never a partial JSON body.
    // Bounded retry covers a concurrent writer landing the same name.
    let published = false;
    for (let attempt = 0; attempt < 4 && !published; attempt += 1) {
      try {
        fs.linkSync(tmp, file);
        published = true;
      } catch (e) {
        const exists = (e as NodeJS.ErrnoException).code === "EEXIST";
        if (!exists) {
          fs.unlinkSync(tmp);
          throw new Error(`plaud cursor unwritable (${file}): ${e instanceof Error ? e.message : "unknown"}`);
        }
        try {
          fs.unlinkSync(file);
        } catch {
          /* another writer already replaced it */
        }
      }
    }
    fs.unlinkSync(tmp);
    if (!published) throw new Error(`plaud cursor lost a write race for ${file}`);
  }
}
