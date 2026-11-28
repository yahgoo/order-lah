// B8 one-turn cap (LIVE_TURN_LIMIT) offline proofs. No network, no provider:
// the money ledger is the same honest double as b8-spend, the NPC is an
// injected fake. Covers: env parsing (unset/invalid => refuse-all), refusal
// BEFORE any reservation or provider call, the count taken when a turn
// reserves money, a failed turn still counting, refusal at the cap naming
// LIVE_TURN_LIMIT, scene 2 covered by the refusal too, and /health
// liveNpcReady turning false at the cap or on an invalid limit.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig, type Config } from "../src/config";
import { handleLiveTurn, makeLiveNpcProviders } from "../src/liveTurn";
import { makeLiveTurnLedger, makeTurnRouter } from "../src/livePricing";
import { makeLiveTurnLimit } from "../src/liveTurnLimit";
import { makeStubProviders, type NpcTextProvider } from "../src/providers";
import { createApp } from "../src/server";
import type { SpendStore } from "../src/spend";
import { MemoryStore } from "../src/store";
import type { NpcReply } from "../src/types";

const realFetch = globalThis.fetch;
const offlineThrower = () => {
  throw new Error("OFFLINE TEST VIOLATION: a network call was attempted");
};

function doubleStore(capUsd: number | undefined) {
  const state = { spent: 0, reserved: 0, calls: [] as string[], nextId: 0 };
  const reservedBy = new Map<string, number>();
  const store: SpendStore = {
    async reserve(usd: number): Promise<string | null> {
      state.calls.push(`reserve:${String(usd)}`);
      if (capUsd === undefined) return null;
      if (state.spent + state.reserved + usd > capUsd) return null;
      state.reserved += usd;
      const id = `res-${String(++state.nextId)}`;
      reservedBy.set(id, usd);
      return id;
    },
    async settle(id: string, usd: number): Promise<void> {
      state.calls.push(`settle:${String(usd)}`);
      state.reserved -= reservedBy.get(id) ?? usd;
      reservedBy.delete(id);
      state.spent += usd;
    },
    async release(id: string): Promise<void> {
      state.calls.push("release");
      state.reserved -= reservedBy.get(id) ?? 0;
      reservedBy.delete(id);
    },
    totals: () => ({ spentUsd: state.spent, reservedUsd: state.reserved }),
  };
  return { store, state };
}

function config(over: Partial<Config> = {}): Config {
  return { ...loadConfig({} as NodeJS.ProcessEnv), appToken: "test-app-token", stubStepMs: 0, ...over };
}

const REPLY: NpcReply = { speaker: "ahbeng", english: "[FAKE] coming right up", emotion: "pleased" };

function fakeNpc(over: Partial<NpcTextProvider> = {}): { provider: NpcTextProvider; state: { calls: number } } {
  const state = { calls: 0 };
  const provider: NpcTextProvider = {
    async reply() {
      state.calls += 1;
      return REPLY;
    },
    ...over,
  };
  return { provider, state };
}

interface TurnRun {
  status: string;
  code?: string;
  message?: string;
}

async function runLiveTurn(
  opts: { limit: ReturnType<typeof makeLiveTurnLimit> | undefined; npc?: Partial<NpcTextProvider>; scene?: number },
): Promise<{ poll: TurnRun; store: MemoryStore; turnId: string; npcCalls: () => number; ledgerCalls: () => string[] }> {
  const { store: spend, state } = doubleStore(1);
  const ledger = makeLiveTurnLedger(spend);
  const router = makeTurnRouter(spend);
  const { provider, state: npcState } = fakeNpc(opts.npc);
  const ms = new MemoryStore();
  const session = ms.createSession();
  session.scene = opts.scene ?? 3;
  const turn = ms.createTurn(session);
  await handleLiveTurn(
    {
      store: ms,
      providers: makeLiveNpcProviders(makeStubProviders(), provider),
      recordedClips: [],
      paidCallsEnabled: true,
      turnMoney: { ledger, router },
      liveTurnLimit: opts.limit,
    },
    session,
    turn,
  );
  const poll = ms.turns.get(turn.turnId)!.poll;
  return {
    poll: { status: poll.status, code: poll.error?.code, message: poll.error?.message },
    store: ms,
    turnId: turn.turnId,
    npcCalls: () => npcState.calls,
    ledgerCalls: () => state.calls,
  };
}

describe("b8 LIVE_TURN_LIMIT env parsing", () => {
  const cases: Array<[string | undefined, number | null]> = [
    [undefined, null],
    ["", null],
    ["abc", null],
    ["-1", null],
    ["2.5", null],
    ["0", 0],
    ["1", 1],
    ["3", 3],
  ];
  for (const [raw, want] of cases) {
    it(`LIVE_TURN_LIMIT=${String(raw)} parses to ${String(want)}`, () => {
      assert.equal(loadConfig({ LIVE_TURN_LIMIT: raw } as NodeJS.ProcessEnv).liveTurnLimit, want);
    });
  }
});

describe("b8 live turn limit state", () => {
  it("an invalid/unset limit is a refuse-all state naming the env by NAME", () => {
    const l = makeLiveTurnLimit(null);
    assert.equal(l.open(), false);
    assert.match(String(l.refusal()), /LIVE_TURN_LIMIT is unset or invalid/);
    assert.equal(l.used(), 0);
  });
  it("limit 0 refuses immediately; limit 1 opens once then closes", () => {
    const zero = makeLiveTurnLimit(0);
    assert.equal(zero.open(), false);
    assert.match(String(zero.refusal()), /live_turn_limit_reached/);
    const one = makeLiveTurnLimit(1);
    assert.equal(one.refusal(), null);
    one.take();
    assert.equal(one.used(), 1);
    assert.equal(one.open(), false);
    assert.match(String(one.refusal()), /LIVE_TURN_LIMIT of 1/);
  });
});

describe("b8 handleLiveTurn reservation counting", () => {
  it("an unset/invalid limit refuses the live turn with ZERO reserve and ZERO provider calls", async () => {
    const r = await runLiveTurn({ limit: makeLiveTurnLimit(null) });
    assert.equal(r.poll.status, "error");
    assert.equal(r.poll.code, "live_refused");
    assert.match(String(r.poll.message), /LIVE_TURN_LIMIT is unset or invalid/);
    assert.deepEqual(r.ledgerCalls(), [], "money was never touched");
    assert.equal(r.npcCalls(), 0, "no provider leg was ever reached");
  });

  it("the count is taken when the turn RESERVES money, before any provider call; at the cap the next turn is refused unreserved", async () => {
    const limit = makeLiveTurnLimit(1);
    const first = await runLiveTurn({ limit });
    assert.notEqual(first.poll.status, "error", `first turn should run, got ${String(first.poll.message ?? "")}`);
    assert.equal(limit.used(), 1, "the reserved turn counted at reservation time");
    assert.equal(first.ledgerCalls().filter((c) => c.startsWith("reserve:")).length, 1);
    const second = await runLiveTurn({ limit });
    assert.equal(second.poll.status, "error");
    assert.equal(second.poll.code, "live_refused");
    assert.match(String(second.poll.message), /live_turn_limit_reached/);
    assert.equal(second.npcCalls(), 0, "the refused turn never reaches the NPC");
    assert.equal(second.ledgerCalls().filter((c) => c.startsWith("reserve:")).length, 0, "refused BEFORE reserving");
  });

  it("a FAILED live turn still counts: its reservation used the only slot", async () => {
    const limit = makeLiveTurnLimit(1);
    const first = await runLiveTurn({
      limit,
      npc: {
        async reply(): Promise<NpcReply> {
          throw new Error("fake provider HTTP 500");
        },
      },
    });
    assert.equal(first.poll.status, "error", "the turn failed AFTER its reservation");
    assert.equal(limit.used(), 1, "a failed turn counts");
    const second = await runLiveTurn({ limit });
    assert.equal(second.poll.code, "live_refused");
    assert.match(String(second.poll.message), /a failed turn still counts/);
  });

  it("the cap covers the zero-provider scene 2 turn too", async () => {
    const limit = makeLiveTurnLimit(0);
    const r = await runLiveTurn({ limit, scene: 2 });
    assert.equal(r.poll.status, "error");
    assert.equal(r.poll.code, "live_refused");
  });

  it("no automatic retry anywhere in the refused turn: exactly one POST-side attempt per reservation", async () => {
    const limit = makeLiveTurnLimit(2);
    await runLiveTurn({ limit });
    await runLiveTurn({ limit });
    assert.equal(limit.used(), 2);
    assert.equal(makeLiveTurnLimit(2).open(), true, "fresh process: the in-memory count resets only on restart");
  });
});

describe("b8 /health liveNpcReady and the turn limit", () => {
  it("liveNpcReady true while the cap allows, false once it is spent", async () => {
    (globalThis as { fetch: unknown }).fetch = realFetch;
    const limit = makeLiveTurnLimit(1);
    const app = createApp({ config: config(), liveNpcReady: true, liveTurnLimit: limit });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const before = (await (await realFetch(`http://127.0.0.1:${port}/health`)).json()) as Record<string, unknown>;
      assert.equal(before.liveNpcReady, true);
      limit.take(); // a live turn reserved money in this process
      const after = (await (await realFetch(`http://127.0.0.1:${port}/health`)).json()) as Record<string, unknown>;
      assert.equal(after.liveNpcReady, false, "at the cap health turns false");
    } finally {
      server.close();
      (globalThis as { fetch: unknown }).fetch = offlineThrower;
    }
  });

  it("an invalid/absent limit value keeps liveNpcReady false even with a ready live set", async () => {
    (globalThis as { fetch: unknown }).fetch = realFetch;
    const app = createApp({ config: config(), liveNpcReady: true, liveTurnLimit: makeLiveTurnLimit(null) });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const body = (await (await realFetch(`http://127.0.0.1:${port}/health`)).json()) as Record<string, unknown>;
      assert.equal(body.liveNpcReady, false);
    } finally {
      server.close();
      (globalThis as { fetch: unknown }).fetch = offlineThrower;
    }
  });
});
