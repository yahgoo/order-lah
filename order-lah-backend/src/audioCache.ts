// B2 audio cache. Interface shaped for the plan's future Postgres audio
// store (key lookup + namespaced bytes). Until that store ships under its
// own approval, this is a TEMPORARY local-only deviation: a JSON-file
// adapter under the configured directory, atomic writes (temp then rename,
// same pattern as fileSpend.ts), survives process restart. No deployment
// claim: files live on this Mac only.
//
// Namespace rule, CHECKED ON READ: every entry carries the namespace that
// wrote it ("stub" or "live"). A read for the other namespace is a MISS —
// stub bytes can never be served on a live read and vice versa.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type AudioNamespace = "stub" | "live";

export interface AudioCache {
  // Resolved key = cacheAudioKey(...) output. Wrong namespace => null
  // (miss), never the other namespace's bytes.
  get(key: string, namespace: AudioNamespace): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array, namespace: AudioNamespace): Promise<void>;
}

// key = sha256 hex over text + voiceId + modelId (plan §3.6, extended with
// the model so the flash fallback never collides with the primary).
export function cacheAudioKey(text: string, voiceId: string, modelId: string): string {
  return createHash("sha256").update(`${text}\u0000${voiceId}\u0000${modelId}`).digest("hex");
}

export class InMemoryAudioCache implements AudioCache {
  private entries = new Map<string, { namespace: AudioNamespace; bytes: Uint8Array }>();
  // Test counters: prove a hit costs zero provider work and that a
  // cross-namespace read really queried and missed.
  readonly hits = { stub: 0, live: 0 };
  readonly misses = { stub: 0, live: 0 };
  readonly puts = { stub: 0, live: 0 };
  readonly reads = { stub: 0, live: 0 };

  async get(key: string, namespace: AudioNamespace): Promise<Uint8Array | null> {
    this.reads[namespace] += 1;
    const found = this.entries.get(key);
    if (found === undefined || found.namespace !== namespace) {
      this.misses[namespace] += 1;
      return null;
    }
    this.hits[namespace] += 1;
    return found.bytes;
  }

  async put(key: string, bytes: Uint8Array, namespace: AudioNamespace): Promise<void> {
    this.entries.set(key, { namespace, bytes });
    this.puts[namespace] += 1;
  }
}

export class FileAudioCache implements AudioCache {
  private constructor(private readonly dir: string) {}

  // Fail closed and EXPLICITLY at startup: the directory must exist and be
  // writable (probe with an atomic write we own). Callers must not swallow
  // this — an unwritable cache dir is reported, never silently skipped.
  static open(dir: string): FileAudioCache {
    try {
      mkdirSync(dir, { recursive: true });
    } catch (e) {
      throw new Error(
        `audio cache directory is not usable (${dir}): ${e instanceof Error ? e.message : "unknown"}`,
      );
    }
    const probe = join(dir, `.write-probe-${String(process.pid)}`);
    try {
      const tmp = `${probe}.tmp`;
      writeFileSync(tmp, "probe");
      renameSync(tmp, probe);
    } catch (e) {
      throw new Error(
        `audio cache directory is not writable (${dir}): ${e instanceof Error ? e.message : "unknown"}`,
      );
    } finally {
      try {
        rmSync(probe, { force: true });
      } catch {
        // probe leftovers are inert; the write test above is the verdict
      }
    }
    return new FileAudioCache(dir);
  }

  private path(key: string): string {
    // key is lowercase hex from cacheAudioKey; reject anything else so the
    // hash stays the only thing that reaches the filesystem.
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`audio cache key is not sha256 hex: ${key}`);
    return join(this.dir, `${key}.json`);
  }

  async get(key: string, namespace: AudioNamespace): Promise<Uint8Array | null> {
    const file = this.path(key); // invalid key => explicit throw, never a swallowed miss
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      return null; // absent file = miss
    }
    let entry: { namespace?: unknown; data?: unknown };
    try {
      entry = JSON.parse(raw) as typeof entry;
    } catch {
      return null; // corrupt entry = miss; the next put() repairs it
    }
    // Namespace is checked on READ: wrong namespace is a miss, never served.
    if (entry.namespace !== namespace || typeof entry.data !== "string") return null;
    return new Uint8Array(Buffer.from(entry.data, "base64"));
  }

  async put(key: string, bytes: Uint8Array, namespace: AudioNamespace): Promise<void> {
    const file = this.path(key);
    const tmp = `${file}.tmp-${String(process.pid)}-${Math.random().toString(36).slice(2)}`;
    const body = JSON.stringify({ namespace, data: Buffer.from(bytes).toString("base64") });
    // Atomic: full write to a private temp name, then rename into place. A
    // reader never sees a half-written entry.
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, file);
  }
}
