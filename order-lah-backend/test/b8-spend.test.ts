// B8 STEP 3D/3E offline proofs: the typed per-leg price table, the MERaLiON
// free-tier counters, the one-reservation-per-turn ledger, the boot->turn
// router and the gated handleLiveTurn integration over them. No network:
// global fetch is a fake for exactly the TTS-client tests; the "spend store"
// is an in-test ledger double. 2026-11-27 table values are asserted exactly.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isPriced,
  legBoundUsd,
  makeLiveTurnLedger,
  makeTurnRouter,
  MeralionUsage,
  MERALION_FREE_TIER,
  NPC_INPUT_BYTES_BOUND,
  NPC_MAX_OUTPUT_TOKENS,
  NPC_MODEL,
  PRICE_TABLE_AS_OF,
  TTS_CHAR_BOUND,
  turnBounds,
} from "../src/livePricing";
import type { BeginResult } from "../src/livePricing";
import { handleLiveTurn, makeLiveNpcProviders } from "../src/liveTurn";
import { makeStubProviders } from "../src/providers";
import { MemoryStore } from "../src/store";
import { makeInworldTtsProvider } from "../src/inworldTtsClient";
import type { SpendStore } from "../src/spend";

const near = (a: number, b: number): void => {
  assert.ok(Math.abs(a - b) < 1e-12, `expected ${String(a)} ~= ${String(b)}`);
};

// A minimal honest SpendStore double mirroring fileSpend semantics.
function doubleStore(capUsd: number | undefined) {
  const state = { spent: 0, reserved: 0, calls: [] as string[], nextId: 0 };
  const reservedBy = new Map<string, number>(); // like the real ledger: settle/release clears the WHOLE reservation
  const store: SpendStore = {
    async reserve(usd: number): Promise<string | null> {
      state.calls.push(`reserve:${String(usd)}`);
      if (capUsd === undefined) return null; // fail closed, exactly like the real gate
      if (state.spent + state.reserved + usd > capUsd) return null;
      state.reserved += usd;
      const id = `res-${String(++state.nextId)}`;
      reservedBy.set(id, usd);
      return id;
    },
    async settle(id: string, usd: number): Promise<void> {
      state.calls.push(`settle:${id}:${String(usd)}`);
      state.reserved -= reservedBy.get(id) ?? usd;
      reservedBy.delete(id);
      state.spent += usd;
    },
    async release(id: string): Promise<void> {
      state.calls.push(`release:${id}`);
      state.reserved -= reservedBy.get(id) ?? 0;
      reservedBy.delete(id);
    },
    totals: () => ({ spentUsd: state.spent, reservedUsd: state.reserved }),
  };
  return { store, state };
}

describe("b8 price table", () => {
  it("the 2026-11-27 bounds: npc 0.000488, tts 0.0075, total 0.007988 USD", () => {
    assert.equal(PRICE_TABLE_AS_OF, "2026-11-27");
    const b = turnBounds();
    near(b.npcUsd, 0.000488); // (6000*0.07 + 200*0.34) / 1M
    near(b.ttsUsd, 0.0075); // 300 * 25 / 1M
    near(b.totalUsd, 0.007988);
    assert.equal(b.asrUsd, 0);
    assert.equal(NPC_INPUT_BYTES_BOUND, 6000);
    assert.equal(NPC_MAX_OUTPUT_TOKENS, 200);
    assert.equal(TTS_CHAR_BOUND, 300);
    near(legBoundUsd("inworld-npc"), b.npcUsd);
    near(legBoundUsd("inworld-tts"), b.ttsUsd);
  });

  it("unknown legs or models are not priced", () => {
    assert.equal(isPriced("inworld-npc", NPC_MODEL), true);
    assert.equal(isPriced("inworld-npc", "gemma-4-26b-a4b-it"), false, "the bare undocumented form is NOT priced");
    assert.equal(isPriced("inworld-npc", "gpt-whatever"), false);
    assert.equal(isPriced("inworld-tts", "inworld-tts-2"), true);
    assert.equal(isPriced("inworld-tts", "flash-x"), false);
    assert.equal(isPriced("meralion-asr", "MERaLiON/MERaLiON-3-3B-ASR-CTM"), true);
    assert.equal(isPriced("meralion-asr", "whisper"), false);
  });

  it("TASK 0 offline proof: the computed bounds are exactly 0.000488 / 0.0075 / 0.007988", () => {
    // (6000*0.07 + 200*0.34) / 1,000,000 = 488 / 1,000,000 = 0.000488.
    // Plus 300*25/1,000,000 = 0.0075 gives 0.007988 — the figure the live
    // ledger settled. Printed offline via tsx on 2026-11-28; pinned here.
    const b = turnBounds();
    // Pin the printed decimals: IEEE doubles carry a last-bit artifact
    // against the literals, so toFixed pins what the value actually IS.
    assert.equal(b.npcUsd.toFixed(6), "0.000488");
    assert.equal(b.ttsUsd.toFixed(6), "0.007500");
    assert.equal(b.totalUsd.toFixed(6), "0.007988");
    assert.ok(b.totalUsd < 0.01, "the whole-turn bound fits under the 0.01 SPEND_CAP_USD — begin() does not refuse");
  });
});

describe("b8 meralion free-tier counters", () => {
  it("5 req/min then a named stop; a new minute bucket reopens it", () => {
    let now = Date.UTC(2026, 10, 28, 1, 0, 0);
    const u = new MeralionUsage(() => now);
    for (let i = 0; i < MERALION_FREE_TIER.requestsPerMinute; i += 1) {
      assert.deepEqual(u.check(), { ok: true });
      u.record({ status: 200, totalTokens: 1, audioSeconds: 1 });
    }
    const stop = u.check();
    assert.equal(stop.ok, false);
    assert.match((stop as { reason: string }).reason, /5 req\/min — stopped, no retry/);
    now += 61_000; // next minute bucket
    assert.deepEqual(u.check(), { ok: true });
  });

  it("a recorded 429 stops the leg permanently (until the month rolls)", () => {
    let now = Date.UTC(2026, 10, 28, 1, 0, 0);
    const u = new MeralionUsage(() => now);
    u.record({ status: 429, totalTokens: null, audioSeconds: 1 });
    assert.equal(u.check().ok, false);
    now = Date.UTC(2026, 11, 1, 0, 0, 0); // new month lifts the quota stop
    assert.deepEqual(u.check(), { ok: true });
  });

  it("tokens are counted per response and the NEXT call is refused at 80 000", () => {
    const u = new MeralionUsage();
    u.record({ status: 200, totalTokens: MERALION_FREE_TIER.refuseTokensAt, audioSeconds: 1 });
    const r = u.check();
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /80000 of 100000\/month/);
  });

  it("the month audio-hour quota stops the leg", () => {
    const u = new MeralionUsage();
    u.record({ status: 200, totalTokens: 1, audioSeconds: 3601 });
    const r = u.check();
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /audio-hour/);
  });
});

describe("b8 one turn reservation", () => {
  it("begin reserves the SUM once; second begin refused; close settles billed legs at the bound", async () => {
    const { store, state } = doubleStore(1);
    const ledger = makeLiveTurnLedger(store);
    const began = await ledger.begin();
    assert.equal(began.ok, true);
    assert.deepEqual(state.calls, [`reserve:${String(turnBounds().totalUsd)}`], "ONE atomic reserve of the sum");
    const second = await ledger.begin();
    assert.equal(second.ok, false);
    assert.match((second as { reason: string }).reason, /already in flight/);

    const bill = (began as Extract<BeginResult, { ok: true }>).bill;
    const npc = bill.legStore("inworld-npc");
    assert.equal(await npc.reserve(legBoundUsd("inworld-npc") * 2), null, "a bound not in the table is refused");
    assert.equal(await npc.reserve(legBoundUsd("inworld-npc")), "leg:inworld-npc");
    await npc.settle("leg:inworld-npc", legBoundUsd("inworld-npc"));
    assert.equal(await npc.reserve(legBoundUsd("inworld-npc")), null, "one dispatch per leg per turn");
    await bill.close();
    assert.equal(state.spent, turnBounds().npcUsd, "settled at the BOUND for the one dispatched leg");
    near(state.reserved, 0);

    // A NEW turn after close means a NEW reservation.
    const again = await ledger.begin();
    assert.equal(again.ok, true);
  });

  it("nothing dispatched => the whole reservation is RELEASED, spent stays 0", async () => {
    const { store, state } = doubleStore(1);
    const began = await makeLiveTurnLedger(store).begin();
    assert.equal(began.ok, true);
    await (began as Extract<BeginResult, { ok: true }>).bill.close();
    assert.equal(state.spent, 0);
    near(state.reserved, 0);
    assert.ok(state.calls.some((c) => c.startsWith("release:")), "release, never settle");
  });

  it("unset cap or short headroom refuses begin by NAME; one live turn in flight", async () => {
    const noCap = doubleStore(undefined);
    const r1 = await makeLiveTurnLedger(noCap.store).begin();
    assert.equal(r1.ok, false);
    assert.match((r1 as { reason: string }).reason, /SPEND_CAP_USD is unset or the headroom is short/);
    const tight = doubleStore(0.001); // under the 0.007988 turn bounds
    const r2 = await makeLiveTurnLedger(tight.store).begin();
    assert.equal(r2.ok, false);
  });
});

interface LiveBillLike {
  ok: true;
  bill: {
    legStore(leg: "inworld-npc" | "inworld-tts"): SpendStore;
    close(): Promise<void>;
  };
}
type LiveBillType = LiveBillLike["bill"];

describe("b8 turn router + gated clients", () => {
  it("with no active bill every reserve is null (boot-built clients stay inert)", async () => {
    const { store } = doubleStore(10);
    const router = makeTurnRouter(store);
    assert.equal(await router.store("inworld-npc").reserve(legBoundUsd("inworld-npc")), null);
    assert.equal(await router.store("inworld-tts").reserve(legBoundUsd("inworld-tts")), null);
  });

  it("a live turn settles the dispatched TTS leg through the router at the bound", async () => {
    const { store, state } = doubleStore(10);
    const ledger = makeLiveTurnLedger(store);
    const router = makeTurnRouter(store);
    const tts = makeInworldTtsProvider({
      creds: { credential: "test-credential" },
      spend: router.store("inworld-tts"),
      estimatedCostUsd: legBoundUsd("inworld-tts"),
      maxTextChars: TTS_CHAR_BOUND,
      voiceIdOverride: "test-voice",
    });
    const realFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "audio/mpeg" },
      arrayBuffer: async () => new Uint8Array([0xff, 0xfb, 1, 2]).buffer,
    });
    try {
      // Closed window first: the boot-built client cannot spend on its own.
      await assert.rejects(() => tts.synth("jolly", "coming right up", "pleased"), /spend gate refused/);
      const began = (await ledger.begin()) as LiveBillLike;
      router.activate(began.bill);
      await tts.synth("jolly", "coming right up, kopi O!", "pleased");
      await began.bill.close();
      router.deactivate();
      assert.equal(state.spent, turnBounds().ttsUsd, "settled at the 300-char bound, only the dispatched leg");
      near(state.reserved, 0);
      assert.equal(await router.store("inworld-tts").reserve(legBoundUsd("inworld-tts")), null, "inert again after deactivate");
    } finally {
      (globalThis as { fetch: unknown }).fetch = realFetch;
    }
  });

  it("TTS text over the 300-char bound is refused BEFORE dispatch; the reservation is released", async () => {
    const { store, state } = doubleStore(10);
    const router = makeTurnRouter(store);
    const tts = makeInworldTtsProvider({
      creds: { credential: "test-credential" },
      spend: router.store("inworld-tts"),
      estimatedCostUsd: legBoundUsd("inworld-tts"),
      maxTextChars: TTS_CHAR_BOUND,
      voiceIdOverride: "test-voice",
    });
    let fetches = 0;
    const realFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async () => {
      fetches += 1;
      throw new Error("must not be reached");
    };
    try {
      const began = (await makeLiveTurnLedger(store).begin()) as LiveBillLike;
      router.activate(began.bill);
      await assert.rejects(() => tts.synth("jolly", "x".repeat(TTS_CHAR_BOUND + 1), null), /over the documented 300 char limit/);
      await began.bill.close();
      assert.equal(fetches, 0, "over-bound text never reaches a request");
      assert.equal(state.spent, 0, "undispatched legs are released");
    } finally {
      (globalThis as { fetch: unknown }).fetch = realFetch;
    }
  });

  it("handleLiveTurn opens the reservation before the legs and closes it after (fake chain)", async () => {
    const { store } = doubleStore(10);
    const ledger = makeLiveTurnLedger(store);
    const router = makeTurnRouter(store);
    // The fake NPC "spends" through the router exactly like the real client:
    // reserve the bound, dispatch once, settle.
    const fakeNpc = {
      async reply() {
        const id = await router.store("inworld-npc").reserve(legBoundUsd("inworld-npc"));
        if (id === null) throw new Error("live_refused: no active bill");
        await router.store("inworld-npc").settle(id, legBoundUsd("inworld-npc"));
        return { speaker: "ahbeng" as const, english: "coming right up", emotion: "pleased" as const };
      },
    };
    const mem = new MemoryStore();
    const session = mem.createSession();
    session.scene = 3;
    const turn = mem.createTurn(session);
    await handleLiveTurn(
      {
        store: mem,
        providers: makeLiveNpcProviders(makeStubProviders(), fakeNpc),
        recordedClips: [],
        paidCallsEnabled: true,
        turnMoney: { ledger, router },
        liveEnglishTts: { async synth() { return { audioUrl: null }; } },
      },
      session,
      turn,
    );
    assert.equal(store.totals().spentUsd, turnBounds().npcUsd, "only the NPC leg was dispatched, settled at its bound");
    assert.equal(mem.turns.get(turn.turnId)!.poll.status, "partial");
    // Second turn while the first is still open would be refused — here the
    // first already closed, so a fresh reservation opens cleanly.
    const again = await ledger.begin();
    assert.equal(again.ok, true);
  });
});
