// B8 one-turn cap: an IN-MEMORY count of live turns this process has opened
// a money reservation for, taken BEFORE the first provider call of the turn.
// A turn that later fails still counts — it already reserved. At the cap,
// every further live turn is refused with a named reason and /health reports
// liveNpcReady false. Unset or invalid LIVE_TURN_LIMIT (config.liveTurnLimit
// null) refuses live fail-closed. Nothing here persists or touches money:
// the reservation itself stays entirely in src/livePricing.ts / fileSpend.ts.

export interface LiveTurnLimitState {
  /** The configured cap; null = unset/invalid (live always refused). */
  readonly limit: number | null;
  /** Live turns already counted in this process. */
  used(): number;
  /** True while the next live turn may still reserve money. */
  open(): boolean;
  /** Named refusal for the next live turn, or null when it may proceed. */
  refusal(): string | null;
  /** Count one reserved live turn. Call only AFTER the reserve succeeded. */
  take(): void;
}

export function makeLiveTurnLimit(limit: number | null): LiveTurnLimitState {
  let used = 0;
  const refusal = (): string | null => {
    if (limit === null) {
      return "LIVE_TURN_LIMIT is unset or invalid (only 0 or a positive integer is valid) — live turns are refused (fail closed)";
    }
    if (used >= limit) {
      return `live_turn_limit_reached — LIVE_TURN_LIMIT of ${String(limit)} reserved live turn(s) already counted in this process (a failed turn still counts); further live turns are refused until restart`;
    }
    return null;
  };
  return {
    limit,
    used: () => used,
    open: () => refusal() === null,
    refusal,
    take(): void {
      used += 1;
    },
  };
}
