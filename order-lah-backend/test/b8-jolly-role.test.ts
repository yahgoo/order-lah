// Role-routing fix proofs — fake providers only, no network, no real money.
// Jolly speaks Hokkien (his recorded MOCK clips); he is never an English live
// NPC. A live turn whose scene maps to Jolly must fail closed BEFORE any
// reservation, provider call or turn-limit count. Only Ah Beng (scene 3) and
// Ah Lian (scene 4) reach the English live path. The app gates the LIVE button
// the same way and the protected MOCK data is hash-verified unchanged.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { handleLiveTurn, makeLiveNpcProviders, JOLLY_HOKKIEN_PENDING } from "../src/liveTurn";
import { makeLiveTurnLedger, makeTurnRouter } from "../src/livePricing";
import { InMemoryFakeSpend } from "../src/spend";
import { makeStubProviders } from "../src/providers";
import { MemoryStore } from "../src/store";
import { npcForScene } from "../src/personas";
import type { NpcReply } from "../src/types";

const APP = path.join(__dirname, "..", "..", "app");

function countingNpc(speaker: NpcReply["speaker"], counter: { npc: number }) {
  return {
    async reply(): Promise<NpcReply> {
      counter.npc += 1;
      return { speaker, english: "[LIVE-FAKE] coming right up", emotion: "pleased" as const };
    },
  };
}

describe("Jolly live request fails closed before money or providers", () => {
  it("scene 1 (Jolly): zero provider calls, zero ledger change, the pending status", async () => {
    const mem = new MemoryStore();
    const session = mem.createSession();
    session.scene = 1;
    const turn = mem.createTurn(session);
    const spend = new InMemoryFakeSpend(10);
    const turnMoney = { ledger: makeLiveTurnLedger(spend), router: makeTurnRouter(spend) };
    const calls = { npc: 0, tts: 0 };
    const stubs = makeStubProviders();
    await handleLiveTurn(
      {
        store: mem,
        providers: makeLiveNpcProviders(stubs, countingNpc("jolly", calls)),
        recordedClips: [],
        paidCallsEnabled: true,
        liveEnglishTts: { async synth() { calls.tts += 1; return { audioUrl: "/audio/never" }; } },
        turnMoney,
        safeLog: () => undefined,
      },
      session,
      turn,
    );
    const poll = mem.turns.get(turn.turnId)!.poll;
    assert.equal(poll.status, "error");
    assert.equal(poll.error?.code, "live_refused");
    assert.equal(poll.error?.message, JOLLY_HOKKIEN_PENDING);
    assert.equal(poll.result, undefined, "no live result is produced for Jolly");
    assert.equal(calls.npc, 0, "the English NPC prompt is never reached");
    assert.equal(calls.tts, 0, "the English TTS is never reached");
    assert.equal(stubs.calls.npc, 0);
    assert.equal(spend.totals().spentUsd, 0, "nothing settled");
    assert.equal(spend.totals().reservedUsd, 0, "no reservation was even opened");
  });

  it("the scene-to-speaker map keeps Jolly out of the English live seats", () => {
    assert.equal(npcForScene(1), "jolly");
    assert.equal(npcForScene(2), "jolly");
    assert.equal(npcForScene(3), "ahbeng");
    assert.equal(npcForScene(4), "ahlian");
  });
});

describe("Ah Beng and Ah Lian still reach the English live path", () => {
  for (const [scene, speaker] of [[3, "ahbeng"], [4, "ahlian"]] as const) {
    it(`scene ${scene} routes to ${speaker} with one NPC call and a live English line`, async () => {
      const mem = new MemoryStore();
      const session = mem.createSession();
      session.scene = scene;
      const turn = mem.createTurn(session);
      const calls = { npc: 0, tts: 0 };
      await handleLiveTurn(
        {
          store: mem,
          providers: makeLiveNpcProviders(makeStubProviders(), countingNpc(speaker, calls)),
          recordedClips: [],
          paidCallsEnabled: true,
          liveEnglishTts: { async synth() { calls.tts += 1; return { audioUrl: "/audio/fake" }; } },
          safeLog: () => undefined,
        },
        session,
        turn,
      );
      const poll = mem.turns.get(turn.turnId)!.poll;
      assert.notEqual(poll.error?.message, JOLLY_HOKKIEN_PENDING, "not the Jolly refusal");
      assert.equal(calls.npc, 1, "the English NPC answered exactly once");
      assert.equal(calls.tts, 1, "the English TTS ran exactly once");
      assert.ok(poll.result && poll.result.stub === false);
      const english = poll.result!.lines.find((l) => l.language === "english" && l.source === "live");
      assert.ok(english, "a live English line exists");
      assert.equal(english!.speaker, speaker);
      assert.equal(english!.audioUrl, "/audio/fake");
    });
  }
});

describe("app LIVE button gating (static) and protected MOCK data", () => {
  const turnControls = fs.readFileSync(path.join(APP, "src", "components", "TurnControls.tsx"), "utf8");
  const client = fs.readFileSync(path.join(APP, "src", "api", "client.ts"), "utf8");
  const game = fs.readFileSync(path.join(APP, "src", "state", "game.ts"), "utf8");
  const appTsx = fs.readFileSync(path.join(APP, "App.tsx"), "utf8");

  it("Scenes 1 and 2 show the pending status with a disabled button and no send handler", () => {
    assert.match(turnControls, /sceneIndex === 1 \|\| sceneIndex === 2 \?/);
    const start = turnControls.indexOf("sceneIndex === 1 || sceneIndex === 2 ?");
    const end = turnControls.indexOf(") : liveReady ? (", start);
    const pendingBranch = turnControls.slice(start, end);
    assert.ok(pendingBranch.includes("HOKKIEN_PENDING"), "the pending status renders");
    assert.match(pendingBranch, /title="Send saved Plaud recording" disabled/, "the button is disabled");
    assert.ok(!pendingBranch.includes("onPress"), "no send handler in the Jolly scenes");
  });

  it("Scenes 3 and 4 fall through to the enabled liveReady action", () => {
    const start = turnControls.indexOf(") : liveReady ? (");
    const liveBranch = turnControls.slice(start, turnControls.indexOf(") : (", start));
    assert.match(liveBranch, /disabled=\{liveTurnSent\}/, "enabled until the one-shot is used");
    assert.match(liveBranch, /onPress=\{\(\) => \{/, "the live send handler exists for 3/4");
  });

  it("the single pending status line is identical in app and backend (no new story strings)", () => {
    assert.equal(JOLLY_HOKKIEN_PENDING, "Jolly speaks Hokkien. Live Hokkien is pending.");
    assert.match(turnControls, /const HOKKIEN_PENDING = "Jolly speaks Hokkien\. Live Hokkien is pending\.";/);
  });

  it("the app targets its current scene on a live turn", () => {
    assert.match(client, /export function postTurn\(sessionId: string, source: TurnSource, audioBase64\?: string, scene\?: number\)/);
    assert.match(client, /\.\.\.\(scene !== undefined \? \{ scene \} : \{\}\)/);
    assert.match(game, /postTurn\(sessionIdRef\.current, source, audioBase64, sceneIndex\)/);
    assert.match(appTsx, /sceneIndex=\{game\.sceneIndex\}/);
  });

  it("the MOCK turn button and the protected mock.ts are unchanged", () => {
    assert.match(turnControls, /title="Simulate turn \(MOCK\)"/);
    const bytes = fs.readFileSync(path.join(APP, "src", "api", "mock.ts"));
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      "80f549f151a8ca8db61f2732883a383362f6bb54fb1abe26c0e005b32912309f",
    );
  });
});