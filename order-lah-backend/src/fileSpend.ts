// B1 durable local spend ledger — JSON file, written atomically
// (write temp file, then rename). Survives process restart ON THIS MACHINE
// ONLY: local durability is NOT hosted spend safety (Render Free filesystem
// is ephemeral — the hosted, restart-safe store is the Postgres schema.sql
// path, gated separately).
//
// Fail closed: if the configured path is missing in a way that cannot be
// created, unwritable, or the file is corrupt, every reserve() throws so
// checkLiveSpend refuses the live path.

import fs from "fs";
import path from "path";
import type { SpendStore } from "./spend";

interface LedgerReservation {
  id: string;
  costUsd: number;
  reservedAt: string;
}

interface LedgerFile {
  version: 1;
  capUsd: number | null;
  spentUsd: number;
  reservations: LedgerReservation[];
  updatedAt: string;
}

export class FileSpendStore implements SpendStore {
  private constructor(
    private readonly file: string,
    private state: LedgerFile,
  ) {}

  static open(file: string, capUsd: number | undefined): FileSpendStore {
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    let state: LedgerFile;
    if (fs.existsSync(file)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (e) {
        throw new Error(`spend ledger unreadable (corrupt JSON): ${file}`);
      }
      state = FileSpendStore.validate(parsed, capUsd, file);
    } else {
      state = {
        version: 1,
        capUsd: capUsd === undefined ? null : capUsd,
        spentUsd: 0,
        reservations: [],
        updatedAt: new Date().toISOString(),
      };
    }
    const store = new FileSpendStore(file, state);
    store.persist(); // proves the file is writable NOW; else fail closed later
    return store;
  }

  private static validate(parsed: unknown, capUsd: number | undefined, file: string): LedgerFile {
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error(`spend ledger malformed: ${file}`);
    }
    const p = parsed as Partial<LedgerFile>;
    if (p.version !== 1 || typeof p.spentUsd !== "number" || !Number.isFinite(p.spentUsd) || p.spentUsd < 0) {
      throw new Error(`spend ledger malformed (version/spent): ${file}`);
    }
    if (!Array.isArray(p.reservations)) {
      throw new Error(`spend ledger malformed (reservations): ${file}`);
    }
    for (const r of p.reservations) {
      if (typeof r?.id !== "string" || typeof r?.costUsd !== "number" || !Number.isFinite(r.costUsd)) {
        throw new Error(`spend ledger malformed (reservation entry): ${file}`);
      }
    }
    // The file records the cap it was written with; the process cap must
    // match or the state is not trustworthy — fail closed.
    const fileCap = p.capUsd === null || p.capUsd === undefined ? undefined : Number(p.capUsd);
    if (fileCap !== capUsd) {
      throw new Error(`spend ledger cap mismatch (file ${String(fileCap)}, process ${String(capUsd)})`);
    }
    return {
      version: 1,
      capUsd: p.capUsd ?? null,
      spentUsd: p.spentUsd,
      reservations: p.reservations as LedgerReservation[],
      updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : new Date().toISOString(),
    };
  }

  private persist(): void {
    this.state.updatedAt = new Date().toISOString();
    const tmp = `${this.file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.file); // atomic replace on the same filesystem
    } catch (e) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* best effort */
      }
      throw new Error(`spend ledger unwritable (${this.file}): ${e instanceof Error ? e.message : "unknown"}`);
    }
  }

  private reservedUsd(): number {
    return this.state.reservations.reduce((sum, r) => sum + r.costUsd, 0);
  }

  async reserve(costUsd: number): Promise<string | null> {
    if (this.state.capUsd === null || !Number.isFinite(this.state.capUsd)) return null;
    if (costUsd < 0) return null;
    // Read the authoritative file state first: if another process wrote since
    // our last persist, their spend/reservations count against the cap too.
    this.reloadIfChanged();
    if (this.state.spentUsd + this.reservedUsd() + costUsd > (this.state.capUsd ?? Number.NaN)) {
      return null; // over cap (including losing a race to another writer) — refuse
    }
    const id = `rsv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    this.state.reservations.push({ id, costUsd, reservedAt: new Date().toISOString() });
    this.persist();
    return id;
  }

  async settle(reservationId: string, actualCostUsd?: number): Promise<void> {
    this.reloadIfChanged();
    const idx = this.state.reservations.findIndex((r) => r.id === reservationId);
    if (idx === -1) return;
    const reserved = this.state.reservations[idx].costUsd;
    this.state.reservations.splice(idx, 1);
    const actual = actualCostUsd === undefined || !Number.isFinite(actualCostUsd) ? reserved : actualCostUsd;
    if (
      this.state.capUsd !== null &&
      this.state.spentUsd + this.reservedUsd() + (actual - reserved) > this.state.capUsd
    ) {
      this.state.spentUsd = Math.max(0, (this.state.capUsd ?? 0) - this.reservedUsd());
    } else {
      this.state.spentUsd += actual;
    }
    this.persist();
  }

  async release(reservationId: string): Promise<void> {
    this.reloadIfChanged();
    const before = this.state.reservations.length;
    this.state.reservations = this.state.reservations.filter((r) => r.id !== reservationId);
    if (this.state.reservations.length !== before) this.persist();
  }

  totals(): { spentUsd: number; reservedUsd: number } {
    this.reloadIfChanged();
    return { spentUsd: this.state.spentUsd, reservedUsd: this.reservedUsd() };
  }

  private reloadIfChanged(): void {
    if (!fs.existsSync(this.file)) return;
    const onDisk = fs.readFileSync(this.file, "utf8");
    if (onDisk === JSON.stringify(this.state, null, 2) + "\n") return;
    try {
      this.state = FileSpendStore.validate(JSON.parse(onDisk), this.state.capUsd ?? undefined, this.file);
    } catch {
      // On-disk state unparseable or cap-mismatched: keep in-memory state but
      // the next persist will overwrite. Treat as fresh-but-trusted only when
      // the cap matches; validate() already threw for mismatch above.
      throw new Error(`spend ledger file changed to an invalid state: ${this.file}`);
    }
  }
}
