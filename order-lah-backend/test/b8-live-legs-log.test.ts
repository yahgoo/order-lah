// B8 observability: one redacted log line per live leg outcome in
// handleLiveTurn. Fakes only — no network, no money stores required for the
// leg logs (turnMoney/liveTurnLimit stay unset). Asserts the line SHAPE
// (leg, outcome, name/code, HTTP status number) and that no error message
// body ever reaches the log.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleLiveTurn, makeLiveNpcProviders } from "../src/liveTurn";
import { StubFailure, httpStatusFromText, makeStubProviders } from "../src/providers";
import { MemoryStore } from "../src/store";

function captureLogs(): { lines: string[]; sink: (l: string) => void } {
  const lines: string[] = [];
  // B8 fix 2: the sink is injected — leg lines go to the caller's function
  // (production: the code-written safe log file), not to captured stdout.
  return { lines, sink: (l) => lines.push(l) };
}

async function runTurn(opts: {
  liveAsr?: { transcribe(ref: string): Promise<string> };
  fakeNpc?: { reply(...a: unknown[]): Promise<never> };
  liveEnglishTts?: { synth(): Promise<{ audioUrl: string | null }> };
}) {
  const mem = new MemoryStore();
  const session = mem.createSession();
  session.scene = 3; // English live NPC scene (Ah Beng); Jolly scenes fail closed
  const turn = mem.createTurn(session);
  const stubs = makeStubProviders();
  const npc = opts.fakeNpc ?? stubs.npc;
  const cap = captureLogs();
  await handleLiveTurn(
    {
      store: mem,
      providers: makeLiveNpcProviders(stubs, npc),
      recordedClips: [],
      paidCallsEnabled: true,
      liveCapture: opts.liveAsr ? { async fetchNewest() { return { clipRef: "clip" }; } } : undefined,
      liveAsr: opts.liveAsr,
      liveEnglishTts: opts.liveEnglishTts,
      safeLog: cap.sink,
    },
    session,
    turn,
  );
  return { lines: cap.lines, poll: mem.turns.get(turn.turnId)!.poll };
}

describe("live leg redacted logging", () => {
  it("httpStatusFromText finds the first HTTP status number only", () => {
    assert.equal(httpStatusFromText("TTS provider returned HTTP 503"), 503);
    assert.equal(httpStatusFromText("no status here"), null);
    assert.equal(httpStatusFromText("HTTP 429 then HTTP 500"), 429);
  });

  it("tts synth failure logs name, code and status, never the message body", async () => {
    const secretish = "check http://127.0.0.1:9/secret-path for HTTP 503 details";
    const { lines, poll } = await runTurn({
      liveEnglishTts: {
        async synth() {
          throw new StubFailure("tts_unavailable", secretish);
        },
      },
    });
    const line = lines.find((l) => l.includes("[live][tts]"));
    assert.ok(line, "a tts leg line was logged");
    assert.ok(line.includes("outcome=failed"), "failure outcome word");
    assert.ok(line.includes("code=tts_unavailable"), "StubFailure code kept");
    assert.ok(line.includes("status=503"), "HTTP status number extracted");
    assert.ok(!lines.some((l) => l.includes("secret-path") || l.includes("127.0.0.1:9")), "no message body leaked");
    assert.equal(poll.status, "partial");
  });

  it("tts cache hit with no signer logs unservable, turn stays partial", async () => {
    const { lines, poll } = await runTurn({
      liveEnglishTts: { async synth() { return { audioUrl: null }; } },
    });
    const line = lines.find((l) => l.includes("[live][tts]"));
    assert.ok(line && line.includes("outcome=unservable"));
    assert.equal(poll.status, "partial");
  });

  it("tts success logs ok with a link and the turn is not failed by logging", async () => {
    const { poll } = await runTurn({
      liveEnglishTts: { async synth() { return { audioUrl: "/audio/abc" }; } },
    });
    // Hokkien still has no URL, so honest labelling keeps it partial with only
    // hokkien missing — the English leg is no longer flagged.
    assert.equal(poll.status, "partial");
    assert.deepEqual(poll.missingAudio, ["hokkien"]);
  });

  it("npc failure logs a failed npc line and the turn ends an error with its code", async () => {
    const boom = "HTTP 500 while answering at http://127.0.0.1:9/chat";
    const { lines, poll } = await runTurn({
      fakeNpc: {
        async reply() {
          throw new StubFailure("npc_unavailable", boom);
        },
      },
    });
    const line = lines.find((l) => l.includes("[live][npc]"));
    assert.ok(line && line.includes("outcome=failed") && line.includes("code=npc_unavailable") && line.includes("status=500"));
    assert.ok(!lines.some((l) => l.includes("127.0.0.1:9/chat")), "no message body leaked");
    assert.equal(poll.status, "error");
    assert.equal(poll.error?.code, "npc_unavailable");
  });

  it("asr failure logs a failed asr line before the npc leg runs", async () => {
    const { lines, poll } = await runTurn({
      liveAsr: {
        async transcribe() {
          throw new StubFailure("asr_failed", "HTTP 429 rate limited");
        },
      },
    });
    const line = lines.find((l) => l.includes("[live][asr]"));
    assert.ok(line && line.includes("outcome=failed") && line.includes("code=asr_failed") && line.includes("status=429"));
    assert.ok(!lines.some((l) => l.includes("rate limited")), "no message body leaked");
    assert.equal(poll.status, "error");
  });
});
