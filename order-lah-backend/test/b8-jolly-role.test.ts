// LIVE-follows-MOCK speaker routing proofs — fake providers only, no network,
// no real money. Only Ah Beng (scene 3, male voice Mortimer) and Ah Lian
// (scene 4, female voice Sarah) reach the English live path. Jolly and the
// kopi boy are Hokkien: their live requests fail closed BEFORE any provider
// call, spend or ledger begin, and the app keeps their recorded MOCK clips
// (MOCK badge), never presented as live. The protected MOCK data is
// hash-verified unchanged.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  handleLiveTurn,
  makeLiveNpcProviders,
  HOKKIEN_VOICE_PENDING,
  LIVE_ENGLISH_SPEAKERS,
} from "../src/liveTurn";
import { makeLiveTurnLedger, makeTurnRouter } from "../src/livePricing";
import { InMemoryFakeSpend } from "../src/spend";
import { makeStubProviders } from "../src/providers";
import { MemoryStore } from "../src/store";
import { npcForScene } from "../src/personas";
import { englishVoiceFor, resolveEnglishVoice } from "../src/ttsFlow";
import type { NpcReply, Speaker } from "../src/types";

const APP = path.join(__dirname, "..", "..", "app");

function countingNpc(speaker: Speaker, counter: { npc: number }) {
  return {
    async reply(): Promise<NpcReply> {
      counter.npc += 1;
      return { speaker, english: "[LIVE-FAKE] coming right up", emotion: "pleased" as const };
    },
  };
}

async function liveTurnAt(scene: number, speaker: Speaker) {
  const mem = new MemoryStore();
  const session = mem.createSession();
  session.scene = scene;
  const turn = mem.createTurn(session);
  const spend = new InMemoryFakeSpend(10);
  const turnMoney = { ledger: makeLiveTurnLedger(spend), router: makeTurnRouter(spend) };
  const calls = { npc: 0, tts: 0 };
  const ttsSpeakers: Speaker[] = [];
  const stubs = makeStubProviders();
  await handleLiveTurn(
    {
      store: mem,
      providers: makeLiveNpcProviders(stubs, countingNpc(speaker, calls)),
      recordedClips: [],
      paidCallsEnabled: true,
      liveEnglishTts: {
        async synth(s) {
          calls.tts += 1;
          ttsSpeakers.push(s);
          return { audioUrl: "/audio/fake" };
        },
      },
      turnMoney,
      safeLog: () => undefined,
    },
    session,
    turn,
  );
  return { poll: mem.turns.get(turn.turnId)!.poll, calls, ttsSpeakers, spend, stubs };
}

describe("Hokkien roles fail closed before money or providers", () => {
  it("the pending status is the single new live string", () => {
    assert.equal(HOKKIEN_VOICE_PENDING, "Hokkien voice is pending. Live Hokkien is not built.");
    assert.deepEqual([...LIVE_ENGLISH_SPEAKERS], ["ahbeng", "ahlian"]);
  });

  for (const scene of [1, 2, 99]) {
    it(`scene ${scene} (Jolly / unknown): zero provider calls, zero ledger change, pending status`, async () => {
      const r = await liveTurnAt(scene, "jolly");
      assert.equal(r.poll.status, "error");
      assert.equal(r.poll.error?.code, "live_refused");
      assert.equal(r.poll.error?.message, HOKKIEN_VOICE_PENDING);
      assert.equal(r.poll.result, undefined);
      assert.equal(r.calls.npc, 0, "the English NPC prompt is never reached");
      assert.equal(r.calls.tts, 0, "the English TTS is never reached");
      assert.equal(r.stubs.calls.npc, 0);
      assert.equal(r.spend.totals().spentUsd, 0, "nothing settled");
      assert.equal(r.spend.totals().reservedUsd, 0, "no reservation was even opened");
    });
  }

  it("the kopi boy is never a scene NPC and has no English voice", () => {
    for (const scene of [1, 2, 3, 4]) {
      assert.notEqual(npcForScene(scene), "kopiboy");
    }
    assert.ok(!LIVE_ENGLISH_SPEAKERS.includes("kopiboy"));
    assert.ok(!LIVE_ENGLISH_SPEAKERS.includes("jolly"));
    // No verified English TTS voice maps to the kopi boy: a config error, never
    // a silent default — so he can never be spoken by English TTS.
    assert.throws(() => englishVoiceFor("kopiboy"), /no verified English TTS voice/);
  });
});

describe("Ah Beng and Ah Lian reach the English live path with gender-correct voices", () => {
  it("the verified voice map casts Beng male (Mortimer) and Lian female (Sarah)", () => {
    assert.equal(resolveEnglishVoice("ahbeng"), "Mortimer");
    assert.equal(resolveEnglishVoice("ahlian"), "Sarah");
    assert.notEqual(resolveEnglishVoice("ahbeng"), resolveEnglishVoice("ahlian"));
  });

  for (const [scene, speaker, voice] of [[3, "ahbeng", "Mortimer"], [4, "ahlian", "Sarah"]] as const) {
    it(`scene ${scene} routes to ${speaker} (${voice}) with one NPC call and a live English line`, async () => {
      const r = await liveTurnAt(scene, speaker);
      assert.notEqual(r.poll.error?.message, HOKKIEN_VOICE_PENDING);
      assert.equal(r.calls.npc, 1, "the English NPC answered exactly once");
      assert.equal(r.calls.tts, 1, "the English TTS ran exactly once");
      assert.deepEqual(r.ttsSpeakers, [speaker], "the voice is chosen for the scene's NPC");
      assert.equal(resolveEnglishVoice(r.ttsSpeakers[0]!), voice);
      assert.ok(r.poll.result && r.poll.result.stub === false);
      const english = r.poll.result!.lines.find((l) => l.language === "english" && l.source === "live");
      assert.ok(english);
      assert.equal(english!.speaker, speaker);
      assert.equal(english!.audioUrl, "/audio/fake");
    });
  }
});

describe("app LIVE follows the MOCK sequence (static) and protected MOCK data", () => {
  const turnControls = fs.readFileSync(path.join(APP, "src", "components", "TurnControls.tsx"), "utf8");
  const game = fs.readFileSync(path.join(APP, "src", "state", "game.ts"), "utf8");
  const client = fs.readFileSync(path.join(APP, "src", "api", "client.ts"), "utf8");
  const appTsx = fs.readFileSync(path.join(APP, "App.tsx"), "utf8");

  it("the pending status line is identical in app and backend (no new story strings)", () => {
    assert.match(turnControls, /const HOKKIEN_PENDING = "Hokkien voice is pending\. Live Hokkien is not built\.";/);
  });

  it("Scenes 1 and 2 play the recorded MOCK clips with the pending note, no live turn", () => {
    const start = turnControls.indexOf("sceneIndex === 1 || sceneIndex === 2 ?");
    const end = turnControls.indexOf(") : liveReady ? (", start);
    const pendingBranch = turnControls.slice(start, end);
    assert.ok(pendingBranch.includes("HOKKIEN_PENDING"));
    assert.match(pendingBranch, /title="Play recorded clips \(MOCK\)"/);
    assert.ok(!pendingBranch.includes("Send saved Plaud"), "no live send in the Jolly scenes");
  });

  it("Scenes 3 and 4 fall through to the enabled one-shot live action", () => {
    const start = turnControls.indexOf(") : liveReady ? (");
    const liveBranch = turnControls.slice(start, turnControls.indexOf(") : (", start));
    assert.match(liveBranch, /disabled=\{liveTurnSent\}/);
    assert.match(liveBranch, /title="Send saved Plaud recording"/);
  });

  it("the limit/cap and unreachable notices replace 'Mic not connected'", () => {
    assert.match(game, /export const LIVE_LIMIT_REACHED = "Approved test limit reached\. No further live calls\.";/);
    assert.match(game, /export const LIVE_BACKEND_UNREACHABLE = "Backend unreachable";/);
    assert.match(game, /live_turn_limit_reached\|SPEND_CAP\|headroom\|in flight/);
    assert.match(turnControls, /title=\{liveNotice \?\? "Mic not connected"\}/);
  });

  it("LIVE composes the MOCK skeleton: only Beng/Lian go live, Hokkien stays MOCK", () => {
    assert.match(game, /const englishNpc: Speaker \| null = scene === 3 \? "ahbeng" : scene === 4 \? "ahlian" : null/);
    assert.match(game, /if \(!englishNpc\) \{\s*\/\/ Jolly's scenes/);
    assert.match(game, /l\.speaker === englishNpc && l\.source === "live"/);
    assert.match(game, /source: "live" as const/);
    assert.match(game, /audioStatus: "MISSING" as const, source: "live" as const/);
    // The app targets its current scene on a live turn.
    assert.match(client, /scene\?: number/);
    assert.match(game, /postTurn\(sessionIdRef\.current, source, audioBase64, scene\)/);
  });

  it("DialogueList + SubtitleBar render in both modes; kopi boy stays audio-only", () => {
    assert.ok(!appTsx.includes("LiveTurnPanel"), "the live-only panel is replaced by the shared dialogue view");
    assert.match(appTsx, /<DialogueList lines=\{game\.current\.lines\}/);
    assert.match(appTsx, /liveNotice=\{game\.liveNotice\}/);
    const dialogue = fs.readFileSync(path.join(APP, "src", "components", "DialogueList.tsx"), "utf8");
    assert.match(dialogue, /line\.speaker === "kopiboy" \? null/);
    const subtitle = fs.readFileSync(path.join(APP, "src", "components", "SubtitleBar.tsx"), "utf8");
    assert.match(subtitle, /line\.speaker === "kopiboy"/);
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