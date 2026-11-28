// OFFLINE proof of the live turn branch. Nothing here reaches a network:
// global fetch is replaced by a thrower for the whole file, the "live"
// providers are fakes, and recorded-clip tests use files created in a throw
// away temp directory. Covers: LIVE_ENABLED off == today's stub output, the
// closed-gate refusals, one-call-per-turn NPC behaviour, exact-===
// recorded-audio matching (and near-miss rejection), and the existing spend
// gate's release/settle rules applied to a live turn.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadConfig, type Config } from "../src/config";
import {
  APPROVED_RECORDED_ENGLISH_CLIPS,
  APPROVED_STUB_LINES,
  LIVE_APPROVED_PLAYER_TEXT,
  type RecordedEnglishClip,
  stubTurnResult,
} from "../src/fixtures";
import { clipForLine, filterExistingClips, isLiveNpcProviders, makeLiveNpcProviders } from "../src/liveTurn";
import { runTurn, type PipelineDeps } from "../src/pipeline";
import { makeStubProviders, StubFailure, type NpcTextProvider, type Providers } from "../src/providers";
import { resolveLiveSet } from "../src/server";
import { gatedLiveCall, InMemoryFakeSpend, PreDispatchError } from "../src/spend";
import { MemoryStore, type SessionRecord, type TurnRecord } from "../src/store";
import type {
  LiveTurnResult,
  NpcReply,
  StubTurnResult,
  TurnPollResponse,
  TurnResult,
} from "../src/types";

// Any real network use in this file is a test failure, loudly.
const realFetch = globalThis.fetch;
before(() => {
  (globalThis as { fetch: unknown }).fetch = () => {
    throw new Error("OFFLINE TEST VIOLATION: a network call was attempted");
  };
});
after(() => {
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

function config(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({} as NodeJS.ProcessEnv),
    appToken: "test-app-token",
    stubStepMs: 0,
    ...over,
  };
}

// A fake "live" NPC provider: counts calls, records args, returns a fixed
// reply or throws a fixed error. NEVER touches a client or the network.
function fakeNpc(
  reply: NpcReply | null,
  failure: (() => Error) | null = null,
) {
  const state = { calls: 0, args: [] as Array<{ scene: number; playerText: string }> };
  const provider: NpcTextProvider = {
    async reply(scene, playerText) {
      state.calls += 1;
      state.args.push({ scene, playerText });
      if (failure) throw failure();
      return reply as NpcReply;
    },
  };
  return { provider, state };
}

interface Harness {
  deps: PipelineDeps;
  store: MemoryStore;
  session: SessionRecord;
  turn: TurnRecord;
  poll: () => TurnPollResponse;
}

function harness(
  providers: Providers,
  opts: { scene?: number; liveEnabled?: boolean; livePaidCalls?: boolean; recordedClips?: readonly RecordedEnglishClip[] } = {},
): Harness {
  const store = new MemoryStore();
  const deps: PipelineDeps = {
    config: config({ liveEnabled: opts.liveEnabled ?? true }),
    store,
    providers,
    recordedClips: opts.recordedClips ?? [],
    livePaidCalls: opts.livePaidCalls ?? true,
  };
  const session = store.createSession();
  session.scene = opts.scene ?? 3;
  const turn = store.createTurn(session);
  return { deps, store, session, turn, poll: () => store.turns.get(turn.turnId)!.poll };
}

const BENG_LIVE_REPLY: NpcReply = {
  speaker: "ahbeng",
  english: APPROVED_STUB_LINES.bengEmptyCup,
  emotion: "angry",
};

describe("live branch: gates", () => {
  it("LIVE_ENABLED off runs the stub pipeline unchanged and never enters the live branch", async () => {
    // A reply that is NOT an approved recorded line, so any stub/live
    // difference in the shaped result is visible.
    const distinct: NpcReply = { speaker: "ahbeng", english: "[LIVE-FAKE] not an approved line", emotion: "neutral" };
    const { provider, state } = fakeNpc(distinct);
    const h = harness(makeLiveNpcProviders(makeStubProviders(), provider), { liveEnabled: false, scene: 3 });
    await runTurn(h.deps, h.session, h.turn);

    // The NPC step ran on the STUB pipeline's transcript, not on the live
    // branch's fixed approved text.
    assert.equal(state.calls, 1);
    assert.match(state.args[0].playerText, /stub transcript/, "the stub ASR transcript must feed the NPC step");
    assert.ok(!state.args[0].playerText.includes("kopi O kosong"));

    // Shaping is the stub shape: every line stub-labelled, result.stub true,
    // and identical to what stubTurnResult builds for the same answer.
    assert.equal(h.poll().status, "done", "stub audio present on both languages => done, exactly as before");
    assert.deepEqual(h.poll().result, stubTurnResult(3, true, true, { english: distinct.english, emotion: distinct.emotion }));
    assert.ok(h.poll().result!.lines.every((l) => l.source === "stub" && l.audioUrl === null));
  });

  it("LIVE_ENABLED on with the paid-call opt-in closed fails closed: live_refused, zero provider calls", async () => {
    const { provider, state } = fakeNpc(BENG_LIVE_REPLY);
    const h = harness(makeLiveNpcProviders(makeStubProviders(), provider), { livePaidCalls: false });
    await runTurn(h.deps, h.session, h.turn);
    assert.equal(state.calls, 0);
    assert.equal(h.poll().status, "error");
    assert.equal(h.poll().error?.code, "live_refused");
    assert.match(h.poll().error?.message ?? "", /LIVE_PAID_CALLS/);
    assert.equal(h.poll().result, undefined, "a refused live turn returns no stub result relabelled");
  });

  it("LIVE_ENABLED on with an unbranded (stub) provider set fails closed, never as stub output", async () => {
    const h = harness(makeStubProviders(), { liveEnabled: true });
    await runTurn(h.deps, h.session, h.turn);
    assert.equal(h.poll().status, "error");
    assert.equal(h.poll().error?.code, "live_refused");
    assert.equal(h.poll().result, undefined);
    assert.equal(h.deps.providers!.calls.npc, 0);
  });

  it("the live brand is not forgeable by copying the provider object", () => {
    const branded = makeLiveNpcProviders(makeStubProviders(), fakeNpc(BENG_LIVE_REPLY).provider);
    assert.equal(isLiveNpcProviders(branded), true);
    assert.equal(isLiveNpcProviders({ ...branded }), false, "a spread copy must not carry the brand");
    assert.deepEqual(Object.keys(branded).filter((k) => k.startsWith("Symbol")), []);
  });

  it("scene 2 fails closed: no English live NPC, zero provider calls", async () => {
    const { provider, state } = fakeNpc(null);
    const stubs = makeStubProviders();
    const h = harness(makeLiveNpcProviders(stubs, provider), { scene: 2 });
    await runTurn(h.deps, h.session, h.turn);
    assert.equal(state.calls, 0);
    assert.equal(stubs.calls.npc, 0);
    assert.equal(h.poll().status, "error");
    assert.equal(h.poll().error?.code, "live_refused");
    assert.equal(h.poll().result, undefined);
  });
});

describe("live branch: one NPC call, honest labelling", () => {
  it("calls the live NPC exactly once with the approved fixture text and ends partial", async () => {
    const { provider, state } = fakeNpc(BENG_LIVE_REPLY);
    const stubs = makeStubProviders();
    const h = harness(makeLiveNpcProviders(stubs, provider), { scene: 3 });
    await runTurn(h.deps, h.session, h.turn);

    assert.equal(state.calls, 1, "exactly one provider call per turn, no retry");
    assert.deepEqual(state.args[0], { scene: 3, playerText: LIVE_APPROVED_PLAYER_TEXT });
    assert.equal(stubs.calls.npc, 0, "the stub NPC must not run on the live branch");
    assert.equal(h.poll().status, "partial", "missing audio can never report done");
    assert.deepEqual(h.poll().missingAudio, ["english", "hokkien"]);

    const lines = h.poll().result!.lines;
    const liveLine = lines.find((l) => l.source === "live")!;
    assert.equal(liveLine.text, BENG_LIVE_REPLY.english);
    assert.equal(liveLine.speaker, "ahbeng");
    assert.equal(liveLine.audioUrl, null, "no generated audio is wired, so no URL is claimed");
    const hokkien = lines.find((l) => l.language === "hokkien")!;
    assert.equal(hokkien.source, "stub", "the unvalidated Hokkien line is never labelled live");
    assert.match(hokkien.text, /HOKKIEN-PLACEHOLDER/);
    assert.equal(hokkien.audioUrl, null);
    // Aside line for an angry scene-3 reply stays a labelled stub.
    const aside = lines.find((l) => l.aside)!;
    assert.equal(aside.source, "stub");
    assert.equal(h.session.memory.length, 1);
    assert.equal(h.session.memory[0].english, BENG_LIVE_REPLY.english);
  });

  it("a live result is not a stub result", async () => {
    const { provider } = fakeNpc(BENG_LIVE_REPLY);
    const h = harness(makeLiveNpcProviders(makeStubProviders(), provider), { scene: 4 });
    await runTurn(h.deps, h.session, h.turn);
    const result = h.poll().result!;
    // Typed narrowing, no cast: stub:false selects the LiveTurnResult arm.
    if (result.stub) assert.fail("a live turn must never produce a StubTurnResult");
    const live: LiveTurnResult = result;
    assert.equal(live.stub, false);
    assert.equal(h.poll().status, "partial");
  });
});

describe("live branch: recorded audio matches only the exact approved line", () => {
  // A throwaway "audio" dir with one real file — the production map stays
  // empty because audio/ holds no approved recorded clips.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-clips-"));
  const clip: RecordedEnglishClip = {
    speaker: "ahbeng",
    english: APPROVED_STUB_LINES.bengEmptyCup,
    fileName: "beng-empty-cup.m4a",
    audioUrl: "/audio/beng-empty-cup.m4a",
  };
  fs.writeFileSync(path.join(dir, clip.fileName), "FAKE BYTES — test asset, not real audio");

  it("the production approved clip map is empty and every entry is existence-filtered", () => {
    assert.deepEqual(APPROVED_RECORDED_ENGLISH_CLIPS, []);
    assert.deepEqual(filterExistingClips([clip], dir), [clip], "an existing file survives");
    assert.deepEqual(filterExistingClips([clip], path.join(dir, "no-such-dir")), [], "a missing file never yields a URL");
  });

  it("the exact speaker+text match gets the recorded URL; the rest stay null", async () => {
    const { provider } = fakeNpc(BENG_LIVE_REPLY);
    const h = harness(makeLiveNpcProviders(makeStubProviders(), provider), {
      scene: 3,
      recordedClips: filterExistingClips([clip], dir),
    });
    await runTurn(h.deps, h.session, h.turn);

    const lines = h.poll().result!.lines;
    const liveLine = lines.find((l) => l.source === "live")!;
    assert.equal(liveLine.audioUrl, "/audio/beng-empty-cup.m4a");
    assert.deepEqual(h.poll().missingAudio, ["hokkien"], "English audio is served, so only Hokkien is missing");
    for (const other of lines.filter((l) => l !== liveLine)) assert.equal(other.audioUrl, null);
  });

  it("a near match (one extra word) gets NO audio and reports English as missing", async () => {
    const near: NpcReply = { speaker: "ahbeng", english: `${APPROVED_STUB_LINES.bengEmptyCup} today`, emotion: "angry" };
    const { provider } = fakeNpc(near);
    const clips = filterExistingClips([clip], dir);
    assert.equal(clips.length, 1, "the clip exists — rejection must come from the near match itself");
    assert.equal(clipForLine(clips, "ahbeng", near.english), null);
    const h = harness(makeLiveNpcProviders(makeStubProviders(), provider), { scene: 3, recordedClips: clips });
    await runTurn(h.deps, h.session, h.turn);
    assert.equal(h.poll().result!.lines.find((l) => l.source === "live")!.audioUrl, null);
    assert.deepEqual(h.poll().missingAudio, ["english", "hokkien"]);
  });

  it("the same approved words from a DIFFERENT speaker get no audio", () => {
    const clips = filterExistingClips([clip], dir);
    assert.equal(clipForLine(clips, "jolly", APPROVED_STUB_LINES.bengEmptyCup), null);
  });
});

describe("live branch: the existing spend gate still decides", () => {
  const EST = 0.02;

  it("cap reached => the gate refuses before any provider call, 0 provider calls, 0 spent", async () => {
    const spend = new InMemoryFakeSpend(EST);
    await spend.reserve(EST).then((id) => spend.settle(id!)); // cap fully spent
    const inner = { calls: 0 };
    const gated: NpcTextProvider = {
      reply: () =>
        gatedLiveCall(spend, EST, "inworld-npc", async () => {
          inner.calls += 1;
          return BENG_LIVE_REPLY;
        }),
    };
    const h = harness(makeLiveNpcProviders(makeStubProviders(), gated), { scene: 3 });
    await runTurn(h.deps, h.session, h.turn);
    assert.equal(inner.calls, 0, "a refused call never reaches the provider");
    assert.equal(h.poll().status, "error");
    assert.equal(h.poll().error?.code, "live_refused");
    assert.deepEqual(spend.totals(), { spentUsd: EST, reservedUsd: 0 });
  });

  it("a post-dispatch provider failure settles the FULL estimate exactly once, no retry, no hang", async () => {
    const spend = new InMemoryFakeSpend(1);
    const inner = { calls: 0 };
    const gated: NpcTextProvider = {
      reply: () =>
        gatedLiveCall(spend, EST, "inworld-npc", async () => {
          inner.calls += 1;
          throw new Error("connection dropped after the request was sent");
        }),
    };
    const h = harness(makeLiveNpcProviders(makeStubProviders(), gated), { scene: 3 });
    await runTurn(h.deps, h.session, h.turn);
    assert.equal(inner.calls, 1, "exactly one attempt — the gate never retries");
    assert.equal(h.poll().status, "error");
    assert.equal(h.poll().error?.code, "timeout");
    assert.deepEqual(spend.totals(), { spentUsd: EST, reservedUsd: 0 }, "may-have-dispatched bills the full estimate");
  });

  it("a provably pre-dispatch failure releases the reservation and spends nothing", async () => {
    const spend = new InMemoryFakeSpend(1);
    const gated: NpcTextProvider = {
      reply: () =>
        gatedLiveCall(spend, EST, "inworld-npc", async () => {
          throw new PreDispatchError("creds incomplete — request not sent");
        }),
    };
    const h = harness(makeLiveNpcProviders(makeStubProviders(), gated), { scene: 3 });
    await runTurn(h.deps, h.session, h.turn);
    assert.deepEqual(spend.totals(), { spentUsd: 0, reservedUsd: 0 });
    assert.equal(h.poll().status, "error");
  });

  it("a provider StubFailure keeps its own error code", async () => {
    const { provider } = fakeNpc(null, () => new StubFailure("npc_failed", "provider boom"));
    const h = harness(makeLiveNpcProviders(makeStubProviders(), provider), { scene: 3 });
    await runTurn(h.deps, h.session, h.turn);
    assert.equal(h.poll().status, "error");
    assert.equal(h.poll().error?.code, "npc_failed");
  });
});

describe("TurnResult typing and the fail-closed live turn", () => {
  it("(a) a stub result and a live result both satisfy TurnResult with no cast", () => {
    // The assignments below ARE the assertion: tsc fails if the union or a
    // producer drifts, so the suite never runs against a type lie.
    const produced = stubTurnResult(3, true, true);
    assert.equal(produced.stub, true);
    if (!produced.stub) assert.fail("stubTurnResult must produce the stub arm");
    const stubArm: StubTurnResult = produced; // narrowing, not a cast
    const stubAsResult: TurnResult = stubArm;

    const liveLiteral: TurnResult = {
      playerText: LIVE_APPROVED_PLAYER_TEXT,
      playerLanguage: "hokkien",
      lines: [],
      scene: 3,
      stub: false,
    };
    const liveArm: LiveTurnResult = {
      playerText: LIVE_APPROVED_PLAYER_TEXT,
      playerLanguage: "hokkien",
      lines: [],
      scene: 3,
      stub: false,
    };

    // Compile-time negative: a stub-flaged object is not a live result.
    // @ts-expect-error stub: true is not assignable to the LiveTurnResult arm
    const wrong: LiveTurnResult = { playerText: "p", playerLanguage: "hokkien", lines: [], scene: 3, stub: true };

    assert.equal(stubAsResult.stub, true);
    assert.equal(liveLiteral.stub, false);
    assert.equal(liveArm.stub, false);
    void wrong;
  });

  it("(b) the stub path result still deepEquals stubTurnResult output, stub flagged as before", async () => {
    const h = harness(makeStubProviders(), { liveEnabled: false, scene: 2 });
    await runTurn(h.deps, h.session, h.turn);
    const result = h.poll().result!;
    assert.equal(result.stub, true, "the stub arm keeps the literal true");
    assert.deepEqual(result, stubTurnResult(2, true, true));
    if (!result.stub) assert.fail("a stub turn must not produce the live arm");
  });

  it("(c) a live result is flagged live and a stub result is not", async () => {
    const { provider } = fakeNpc(BENG_LIVE_REPLY);
    const stubRun = harness(makeStubProviders(), { liveEnabled: false, scene: 2 });
    const liveRun = harness(makeLiveNpcProviders(makeStubProviders(), provider), { scene: 3 });
    await runTurn(stubRun.deps, stubRun.session, stubRun.turn);
    await runTurn(liveRun.deps, liveRun.session, liveRun.turn);
    assert.deepEqual(
      { stubTurn: stubRun.poll().result!.stub, liveTurn: liveRun.poll().result!.stub },
      { stubTurn: true, liveTurn: false },
    );
    // Every live-arm line keeps its own provenance label.
    const liveResult = liveRun.poll().result!;
    if (liveResult.stub) assert.fail("the live result must be the live arm");
    assert.ok(liveResult.lines.some((l) => l.source === "live"));
    assert.ok(stubRun.poll().result!.lines.length === 0);
  });

  it("(d) opt-in unset or inexact => stub set stays, live-mode turn refused, zero NPC calls", async () => {
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "closed-gate-"));
    for (const optIn of [undefined, "yes", "true", "1", " YES", "YES ", ""]) {
      const stubs = makeStubProviders();
      const cfg = config({
        liveEnabled: true,
        spendCapUsd: 0.5,
        spendLedgerFile: path.join(ledgerDir, `ledger-${String(optIn) ?? "unset"}.json`),
      });
      const env: NodeJS.ProcessEnv = optIn === undefined ? {} : { LIVE_PAID_CALLS: optIn };

      // Startup resolution: providers stay stub, reason names the switch.
      const out = resolveLiveSet(cfg, stubs, env);
      assert.equal(out.providers, stubs, `opt-in ${JSON.stringify(optIn)} must not swap providers`);
      assert.equal(out.livePaidCalls, false);
      assert.equal(isLiveNpcProviders(out.providers), false);
      assert.match(out.reason ?? "", /LIVE_PAID_CALLS/);

      // The real pipeline/handler path, wired exactly as server.ts wires it.
      const store = new MemoryStore();
      const deps: PipelineDeps = {
        config: cfg,
        store,
        providers: out.providers,
        recordedClips: [],
        livePaidCalls: out.livePaidCalls,
      };
      const session = store.createSession();
      session.scene = 3;
      const turn = store.createTurn(session);
      await runTurn(deps, session, turn);

      const poll = store.turns.get(turn.turnId)!.poll;
      assert.equal(poll.status, "error", `opt-in ${JSON.stringify(optIn)} must be refused`);
      assert.equal(poll.error?.code, "live_refused");
      assert.match(poll.error?.message ?? "", /LIVE_PAID_CALLS/);
      assert.equal(
        poll.result,
        undefined,
        "a refused live turn must never return a successful stub result labelled as live",
      );
      assert.equal(stubs.calls.npc, 0, "zero NPC calls of any kind");
      assert.equal(stubs.calls.capture, 0);
      assert.equal(stubs.calls.hokkienTts, 0);
      assert.equal(session.memory.length, 0, "no memory entry is appended by a refused turn");
    }
  });
});

describe("server startup resolution: the live set stays closed without every switch", () => {
  // The ledger path lives in a temp dir so these calls touch no repo state.
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "live-ledger-"));
  const stubs = makeStubProviders();
  const cfg = config({ liveEnabled: true, spendCapUsd: 0.5, spendLedgerFile: path.join(ledgerDir, "ledger.json") });
  // B8: no LIVE_CALL_EST_USD — the typed price table (src/livePricing.ts)
  // prices each leg; only the PRICED NPC model opens the gate.
  const open = { LIVE_PAID_CALLS: "YES" };
  const withCreds = { ...open, INWORLD_API_KEY: "credential-not-logged", INWORLD_MODEL: "inworld/models/gemma-4-26b-a4b-it" };

  it("opt-in closed (the default) keeps the stub providers, with a stated reason", () => {
    const out = resolveLiveSet(cfg, stubs, {});
    assert.equal(out.livePaidCalls, false);
    assert.equal(out.providers, stubs, "no live provider is built at all");
    assert.equal(isLiveNpcProviders(out.providers), false);
    assert.match(out.reason ?? "", /LIVE_PAID_CALLS/);
  });

  it("each missing switch on its own keeps the path closed and names the gap", () => {
    assert.match(resolveLiveSet(cfg, stubs, open).reason ?? "", /INWORLD_API_KEY.*INWORLD_MODEL/);
    assert.match(resolveLiveSet({ ...cfg, spendCapUsd: undefined }, stubs, withCreds).reason ?? "", /SPEND_CAP_USD/);
    assert.match(resolveLiveSet({ ...cfg, spendLedgerFile: "" }, stubs, withCreds).reason ?? "", /SPEND_LEDGER_FILE/);
    // B8: a model outside the price table is refused by NAME (value not
    // logged) — the retired LIVE_CALL_EST_USD no longer opens anything.
    const unpriced = resolveLiveSet(cfg, stubs, { ...open, INWORLD_API_KEY: "c", INWORLD_MODEL: "some-other-model" });
    assert.match(unpriced.reason ?? "", /INWORLD_MODEL.*price table/);
    assert.equal(unpriced.livePaidCalls, false);
    for (const out of [
      resolveLiveSet(cfg, stubs, open),
      resolveLiveSet({ ...cfg, spendCapUsd: undefined }, stubs, withCreds),
    ]) {
      assert.equal(out.providers, stubs, "a closed gate never swaps in a live provider");
      assert.equal(out.livePaidCalls, false);
    }
  });

  it("with every switch open the gated live set is BUILT (construction only) and branded", () => {
    const out = resolveLiveSet(cfg, stubs, withCreds);
    assert.equal(out.livePaidCalls, true);
    assert.equal(out.reason, null);
    assert.equal(isLiveNpcProviders(out.providers), true);
    // Construction performs NO provider call (global fetch is a thrower in
    // this file): only the ledger's own writability probe touches the temp
    // dir, and only the NPC slot changes.
    assert.notEqual(out.providers.npc, stubs.npc, "only the NPC slot changes");
    assert.equal(out.providers.capture, stubs.capture);
    assert.equal(out.providers.calls.npc, 0, "startup never calls a provider");
  });
});
