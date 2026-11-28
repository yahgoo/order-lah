// Spend cap interface + IN-MEMORY FAKE only (B0). The Postgres-backed store
// arrives with schema.sql in a later approved phase; restart-safety is NOT
// proven in B0.

export interface SpendStore {
  // Atomic: reserves cost against the cap. Returns a reservation id, or null
  // when the cap is unset or would be exceeded (fail closed).
  reserve(costUsd: number): Promise<string | null>;
  settle(reservationId: string, actualCostUsd?: number): Promise<void>;
  release(reservationId: string): Promise<void>;
  totals(): { spentUsd: number; reservedUsd: number };
}

export class InMemoryFakeSpend implements SpendStore {
  private reservations = new Map<string, number>();
  private spent = 0;

  // capUsd undefined BY DEFAULT: no number is decided except by Sum.
  constructor(private capUsd: number | undefined = undefined) {}

  async reserve(costUsd: number): Promise<string | null> {
    if (this.capUsd === undefined || !Number.isFinite(this.capUsd)) return null;
    if (costUsd < 0) return null;
    const reservedUsd = this.reserved();
    if (this.spent + reservedUsd + costUsd > this.capUsd) return null;
    const id = `rsv-${this.reservations.size + 1}-${Math.random().toString(36).slice(2)}`;
    // Written synchronously before any await: JS run-to-completion makes the
    // check-and-reserve atomic, so concurrent callers cannot exceed the cap.
    this.reservations.set(id, costUsd);
    return id;
  }

  async settle(reservationId: string, actualCostUsd?: number): Promise<void> {
    const reserved = this.reservations.get(reservationId);
    if (reserved === undefined) return;
    this.reservations.delete(reservationId);
    const actual = actualCostUsd === undefined || !Number.isFinite(actualCostUsd) ? reserved : actualCostUsd;
    if (actual > reserved && this.capUsd !== undefined && this.spent + this.reserved() + (actual - reserved) > this.capUsd) {
      // Overshoot beyond the cap: clamp and keep the cap as the hard stop.
      this.spent = this.capUsd - this.reserved();
      return;
    }
    this.spent += actual;
  }

  async release(reservationId: string): Promise<void> {
    this.reservations.delete(reservationId);
  }

  totals() {
    return { spentUsd: this.spent, reservedUsd: this.reserved() };
  }

  private reserved(): number {
    let sum = 0;
    for (const v of this.reservations.values()) sum += v;
    return sum;
  }
}

export type LiveSpendResult = { ok: true; reservationId: string } | { ok: false; reason: string };

// Every live path must pass through this gate BEFORE touching a provider.
// B1 safety rules: only Number.isFinite and > 0 estimates may reserve;
// ambiguous failures are billable (see gatedLiveCall).
export async function checkLiveSpend(
  store: SpendStore,
  estimatedCostUsd: number,
): Promise<LiveSpendResult> {
  if (!Number.isFinite(estimatedCostUsd) || estimatedCostUsd <= 0) {
    return { ok: false, reason: "invalid cost estimate" };
  }
  try {
    const id = await store.reserve(estimatedCostUsd);
    if (id === null) {
      return { ok: false, reason: "spend cap not set or would be exceeded — live path refused" };
    }
    return { ok: true, reservationId: id };
  } catch (e) {
    return { ok: false, reason: `spend store error — live path refused: ${e instanceof Error ? e.message : "unknown"}` };
  }
}

// A failure that PROVES the request never left this process (config/URL
// validation before fetch). Only PreDispatchError may release a reservation.
export class PreDispatchError extends Error {
  constructor(message: string) {
    super(`pre-dispatch: ${message}`);
    this.name = "PreDispatchError";
  }
}

// settle() itself failed on a billable call: the reservation stays PENDING
// (counts against the cap) until manually reconciled. Never auto-released.
export class SpendAccountingError extends Error {
  constructor(
    public readonly reservationId: string,
    message: string,
  ) {
    super(`spend_accounting: ${message} (reservation ${reservationId})`);
    this.name = "SpendAccountingError";
  }
}

// B1 conservative billing, exactly one provider attempt per call:
//  - gate refuses invalid/unset/reached caps BEFORE reserving (never called);
//  - PreDispatchError (request provably never sent) => release, rethrow;
//  - success OR any other failure (timeout after send, dropped connection,
//    non-2xx, body read/parse throw, later closure throw) => settle the FULL
//    estimate as spent, then rethrow the original error. Never release.
//  - settle failing => keep the reservation pending, throw SpendAccountingError.
export async function gatedLiveCall<T>(
  spend: SpendStore,
  estimatedCostUsd: number,
  label: string,
  call: () => Promise<T>,
): Promise<T> {
  const gate = await checkLiveSpend(spend, estimatedCostUsd);
  if (!gate.ok) {
    throw new Error(`live_refused: spend gate refused ${label} — ${gate.reason}`);
  }
  const reservationId = gate.reservationId;

  let value: T | undefined;
  let billableFailure: { error: unknown } | undefined;
  try {
    value = await call();
  } catch (e) {
    if (e instanceof PreDispatchError) {
      // Provably pre-dispatch: the request never reached the provider.
      await spend.release(reservationId);
      throw e;
    }
    billableFailure = { error: e }; // billing unknown or known-billed: assume spent
  }

  try {
    await spend.settle(reservationId); // full estimate — no actual-cost argument
  } catch (e) {
    throw new SpendAccountingError(
      reservationId,
      `could not settle ${label} (${e instanceof Error ? e.message : "store error"}) — ` +
        "reservation stays pending and counts against the cap until manually reconciled",
    );
  }

  if (billableFailure) throw billableFailure.error;
  return value as T;
}
