// B8 STEP 3D: the typed per-leg price table that REPLACES the single
// LIVE_CALL_EST_USD env number, plus the MERaLiON free-tier usage counters
// and the one-turn-in-flight money ledger.
//
// Money semantics per turn:
//   - open: ONE atomic reserve of the SUM of the leg bounds (cap enforced by
//     the shared SpendStore; unset cap or short headroom => refused).
//   - legs: inworld text + inworld voice spend through bill.legStore(...).
//   - close: settle at the BOUND for whatever leg(s) were dispatched; release
//     the whole reservation ONLY when nothing was dispatched.
//   - a retry means a NEW turn, which means a NEW reservation. One live turn
//     may be in flight; a second begin() is refused, not queued.
//   - meralion-asr is 0 USD (free tier): it never touches the money bill. Its
//     ceilings are the local MeralionUsage counters below.

import { StubFailure } from "./providers";
import type { SpendStore } from "./spend";

/** Every table entry was read on 2026-11-27; re-verify before any change. */
export const PRICE_TABLE_AS_OF = "2026-11-27";

// Legs and their priced models. An unknown leg or model is refused.
// Sources (comments only — the hygiene scan strips comments):
//   meralion-asr: MERaLiON console free tier, 2026-11-27 — 5 req/min,
//     1K req/month, 1 hr audio/month, 100K tokens/month, 0 USD.
//   inworld-npc:  inworld.ai/models + inworld.ai/pricing, 2026-11-27 —
//     gemma-4-26b-a4b-it at 0.07 USD / 1M input tokens and
//     0.34 USD / 1M output tokens.
//   inworld-tts:  inworld.ai/pricing, 2026-11-27 — inworld-tts-2 at
//     25 USD / 1M characters.
export const ASR_MODEL = "MERaLiON/MERaLiON-3-3B-ASR-CTM";
// Prefixed form exactly as the official model page documents it. No local
// record exists of a successful bare-form request; the table, the boot check
// and the request body all key off this single constant.
export const NPC_MODEL = "inworld/models/gemma-4-26b-a4b-it";
export const TTS_MODEL_ID = "inworld-tts-2";

// Bound inputs (STEP 3D):
//   NPC: the whole request is counted at 1 UTF-8 byte = 1 token and a request
//   over 6000 bytes is REFUSED before dispatch; output is bounded by
//   max_tokens 200. The reservation uses the worst-case bound.
//   TTS: at most 300 characters may be dispatched; the bound is reserved
//   BEFORE the text is even generated.
export const NPC_INPUT_BYTES_BOUND = 6000;
export const NPC_MAX_OUTPUT_TOKENS = 200;
export const TTS_CHAR_BOUND = 300;

export type MoneyLeg = "inworld-npc" | "inworld-tts";
export type UsageLeg = "meralion-asr";
export type LiveLeg = MoneyLeg | UsageLeg;

export interface TurnBoundsUsd {
  asrUsd: number;
  npcUsd: number;
  ttsUsd: number;
  totalUsd: number;
}

/** True only when leg+model match the table. Unknown => caller refuses. */
export function isPriced(leg: LiveLeg, model: string): boolean {
  if (leg === "meralion-asr") return model === ASR_MODEL;
  if (leg === "inworld-npc") return model === NPC_MODEL;
  return model === TTS_MODEL_ID;
}

// 0.07 and 0.34 USD per 1M tokens (input/output) and 25 USD per 1M chars.
export function turnBounds(): TurnBoundsUsd {
  const npcUsd = (NPC_INPUT_BYTES_BOUND * 0.07 + NPC_MAX_OUTPUT_TOKENS * 0.34) / 1_000_000;
  const ttsUsd = (TTS_CHAR_BOUND * 25) / 1_000_000;
  return { asrUsd: 0, npcUsd, ttsUsd, totalUsd: npcUsd + ttsUsd };
}

export function legBoundUsd(leg: MoneyLeg): number {
  const b = turnBounds();
  return leg === "inworld-npc" ? b.npcUsd : b.ttsUsd;
}

// ---------------------------------------------------------------------------
// MERaLiON free-tier local counters. 429 or a quota breach STOPS the leg:
// once halted nothing further is dispatched (no retries, ever).
// ---------------------------------------------------------------------------

export const MERALION_FREE_TIER = {
  requestsPerMinute: 5,
  requestsPerMonth: 1000,
  audioSecondsPerMonth: 3600,
  tokensPerMonth: 100_000,
  // Counted per response from usage.total_tokens; refuse the NEXT call at.
  refuseTokensAt: 80_000,
} as const;

export interface MeralionRecordInput {
  status: number;
  totalTokens: number | null;
  audioSeconds: number;
}

export class MeralionUsage {
  private minuteBucket = "";
  private minuteCount = 0;
  private monthBucket = "";
  private monthRequests = 0;
  private monthAudioSeconds = 0;
  private monthTokens = 0;
  private stopReason: string | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  private roll(): void {
    const d = new Date(this.now());
    const minute = `${String(d.getUTCFullYear())}-${String(d.getUTCMonth())}-${String(d.getUTCDate())} ${String(d.getUTCHours())}:${String(d.getUTCMinutes())}`;
    if (minute !== this.minuteBucket) {
      this.minuteBucket = minute;
      this.minuteCount = 0;
    }
    const month = `${String(d.getUTCFullYear())}-${String(d.getUTCMonth())}`;
    if (month !== this.monthBucket) {
      this.monthBucket = month;
      this.monthRequests = 0;
      this.monthAudioSeconds = 0;
      this.monthTokens = 0;
      this.stopReason = null; // a new month lifts the monthly quota stop
    }
  }

  /** Called BEFORE every ASR dispatch. Names the ceiling, never a key. */
  check(): { ok: true } | { ok: false; reason: string } {
    this.roll();
    if (this.stopReason !== null) return { ok: false, reason: `meralion stopped: ${this.stopReason}` };
    if (this.minuteCount >= MERALION_FREE_TIER.requestsPerMinute) {
      return { ok: false, reason: `meralion free tier at ${String(MERALION_FREE_TIER.requestsPerMinute)} req/min — stopped, no retry` };
    }
    if (this.monthRequests >= MERALION_FREE_TIER.requestsPerMonth) {
      return { ok: false, reason: "meralion free tier month request quota reached — stopped" };
    }
    if (this.monthAudioSeconds >= MERALION_FREE_TIER.audioSecondsPerMonth) {
      return { ok: false, reason: "meralion free tier month audio-hour quota reached — stopped" };
    }
    if (this.monthTokens >= MERALION_FREE_TIER.refuseTokensAt) {
      return { ok: false, reason: `meralion free tier tokens at ${String(MERALION_FREE_TIER.refuseTokensAt)} of ${String(MERALION_FREE_TIER.tokensPerMonth)}/month — refused` };
    }
    return { ok: true };
  }

  record(input: MeralionRecordInput): void {
    this.roll();
    this.minuteCount += 1;
    this.monthRequests += 1;
    if (Number.isFinite(input.audioSeconds) && input.audioSeconds > 0) {
      this.monthAudioSeconds += input.audioSeconds;
    }
    if (input.totalTokens !== null && Number.isFinite(input.totalTokens) && input.totalTokens > 0) {
      this.monthTokens += input.totalTokens;
    }
    if (input.status === 429) this.stopReason = "HTTP 429 from the ASR endpoint (rate limited)";
    if (this.monthAudioSeconds >= MERALION_FREE_TIER.audioSecondsPerMonth) this.stopReason = "month audio-hour quota reached";
    if (this.monthTokens >= MERALION_FREE_TIER.tokensPerMonth) this.stopReason = "month token quota reached";
  }
}

// ---------------------------------------------------------------------------
// The turn bill: ONE reservation up front; leg stores are SpendStore VIEWS
// passed to the live clients, so their existing reserve->attempt->settle gate
// semantics run against this single reservation without a second one.
// ---------------------------------------------------------------------------

export type BeginResult = { ok: true; bill: LiveTurnBill } | { ok: false; reason: string };

export interface LiveTurnBill {
  legStore(leg: MoneyLeg): SpendStore;
  /** Settle at the bound for dispatched legs, or release when none ran. */
  close(): Promise<void>;
}

export interface LiveTurnLedger {
  begin(): Promise<BeginResult>;
}

// The per-turn money pair threaded boot -> pipeline -> live turn: the ledger
// opens ONE reservation per turn and the router points the boot-built live
// clients at it. Absent = the pre-B8 behavior (clients hold their own store).
export interface TurnMoney {
  ledger: LiveTurnLedger;
  router: TurnRouter;
}

type LegState = "open" | "billed" | "released";

export function makeLiveTurnLedger(store: SpendStore): LiveTurnLedger {
  let inFlight = false;
  return {
    async begin(): Promise<BeginResult> {
      if (inFlight) {
        return { ok: false, reason: "one live turn is already in flight — a retry needs a NEW reservation after it closes" };
      }
      const bounds = turnBounds();
      let reservationId: string | null;
      try {
        // ONE atomic reserve of the SUM against the shared capped store.
        reservationId = await store.reserve(bounds.totalUsd);
      } catch (e) {
        return { ok: false, reason: `spend store error — live turn refused: ${e instanceof Error ? e.message : "unknown"}` };
      }
      if (reservationId === null) {
        return { ok: false, reason: "SPEND_CAP_USD is unset or the headroom is short of the turn bounds — live turn refused" };
      }
      inFlight = true;
      const states: Record<MoneyLeg, LegState> = { "inworld-npc": "open", "inworld-tts": "open" };
      let closed = false;

      const legStore = (leg: MoneyLeg): SpendStore => ({
        async reserve(usd: number): Promise<string | null> {
          if (closed || states[leg] !== "open") return null; // no second dispatch per leg
          if (usd !== legBoundUsd(leg)) return null; // unknown/other bound refused
          return `leg:${leg}`;
        },
        async settle(): Promise<void> {
          if (!closed && states[leg] === "open") states[leg] = "billed"; // billed = dispatched
        },
        async release(): Promise<void> {
          if (!closed && states[leg] === "open") states[leg] = "released";
        },
        totals: () => store.totals(),
      });

      const bill: LiveTurnBill = {
        legStore,
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          inFlight = false;
          let billed = 0;
          for (const leg of Object.keys(states) as MoneyLeg[]) {
            // Undispatched legs keep their pre-settle "open" state here, e.g.
            // the turn failed before that leg ran: never charged.
            if (states[leg] === "billed") billed += legBoundUsd(leg);
          }
          if (billed === 0) {
            // Release ONLY because provably nothing was dispatched.
            await store.release(reservationId as string);
            return;
          }
          await store.settle(reservationId as string, billed); // settle at the bound
        },
      };
      return { ok: true, bill };
    },
  };
}

/** Throw the standard refusal when a turn cannot open its reservation. */
export function ledgerRefusal(reason: string): StubFailure {
  return new StubFailure("live_refused", reason);
}

// ---------------------------------------------------------------------------
// B8 router: the live clients are constructed ONCE at boot with a SpendStore,
// but the reservation exists only while a turn is in flight. A routing view
// forwards each leg store to the ACTIVE turn bill; with no active bill every
// reserve returns null — the same fail-closed refusal as cap exhaustion.
// ---------------------------------------------------------------------------

export interface TurnRouter {
  /** Stable SpendStore to hand to the boot-built NPC / English-voice clients. */
  store(leg: MoneyLeg): SpendStore;
  /** Exactly one bill may be active at a time (the ledger already enforces one turn). */
  activate(bill: LiveTurnBill): void;
  deactivate(): void;
}

export function makeTurnRouter(store: SpendStore): TurnRouter {
  let active: LiveTurnBill | null = null;
  const view = (leg: MoneyLeg): SpendStore => ({
    async reserve(usd: number): Promise<string | null> {
      return active === null ? null : active.legStore(leg).reserve(usd);
    },
    async settle(id: string, usd: number): Promise<void> {
      if (active !== null) await active.legStore(leg).settle(id, usd);
    },
    async release(id: string): Promise<void> {
      if (active !== null) await active.legStore(leg).release(id);
    },
    totals: () => store.totals(),
  });
  const views: Record<MoneyLeg, SpendStore> = {
    "inworld-npc": view("inworld-npc"),
    "inworld-tts": view("inworld-tts"),
  };
  return {
    store: (leg) => views[leg],
    activate(bill) {
      active = bill;
    },
    deactivate() {
      active = null;
    },
  };
}
