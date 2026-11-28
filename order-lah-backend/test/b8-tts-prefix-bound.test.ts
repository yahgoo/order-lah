// B8 TASK 1 proofs (2026-11-28): the TOTAL text sent to the TTS provider
// (steering prefix plus NPC reply) fits INSIDE the 300-char priced bound.
// A prefix that would push the total past the limit is DROPPED (not a model
// fallback, not a retry); a reply over the limit on its own keeps the
// pre-dispatch refusal. Fake fetch only, loopback URL, never bound.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TTS_CHAR_BOUND } from "../src/livePricing";
import { makeInworldTtsProvider } from "../src/inworldTtsClient";
import { InMemoryFakeSpend } from "../src/spend";
import { synthesizeEnglishTts } from "../src/ttsFlow";

function ttsDouble(maxTextChars: number, texts: string[]) {
  return makeInworldTtsProvider({
    creds: { credential: "test-credential" },
    spend: new InMemoryFakeSpend(1),
    estimatedCostUsd: 0.01,
    maxTextChars,
    baseUrl: "http://127.0.0.1:9",
  });
}

function fakeFetchFor(texts: string[]) {
  const original = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
    texts.push(String(body.text));
    return new Response(JSON.stringify({ audioContent: Buffer.from([0xff, 0xfb, 0x90, 0x01]).toString("base64") }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return () => (globalThis as { fetch: unknown }).fetch = original;
}

describe("tts prefix fits inside the 300-char priced bound", () => {
  it("a 300-char line with the longest prefix sends NO prefix and stays at exactly 300", async () => {
    const texts: string[] = [];
    const restore = fakeFetchFor(texts);
    try {
      const reply = "x".repeat(TTS_CHAR_BOUND); // exactly 300
      await ttsDouble(TTS_CHAR_BOUND, texts).synth("ahlian", reply, "sarcastic"); // longest: [say sarcastically]
      assert.equal(texts.length, 1, "one dispatch");
      assert.equal(texts[0], reply, "the prefix was dropped");
      assert.equal(texts[0]!.length, TTS_CHAR_BOUND, "sent length is exactly the bound, never above");
    } finally {
      restore();
    }
  });

  it("a 250-char line with a short prefix sends the prefix (265 units)", async () => {
    const texts: string[] = [];
    const restore = fakeFetchFor(texts);
    try {
      const line = "y".repeat(250);
      await ttsDouble(TTS_CHAR_BOUND, texts).synth("jolly", line, "pleased"); // [say happily] = 13 chars
      assert.equal(texts[0], `[say happily] ${line}`);
      assert.equal(texts[0]!.length, 264, "13 + space + 250");
    } finally {
      restore();
    }
  });

  it("the longest prefix with a short line sends the prefix", async () => {
    const texts: string[] = [];
    const restore = fakeFetchFor(texts);
    try {
      const line = "no can do";
      await ttsDouble(TTS_CHAR_BOUND, texts).synth("ahbeng", line, "sarcastic");
      assert.equal(texts[0], `[say sarcastically] ${line}`);
    } finally {
      restore();
    }
  });

  it("a line over the bound alone is still refused BEFORE any dispatch", async () => {
    const texts: string[] = [];
    const restore = fakeFetchFor(texts);
    try {
      await assert.rejects(
        ttsDouble(TTS_CHAR_BOUND, texts).synth("ahlian", "x".repeat(TTS_CHAR_BOUND + 1), "angry"),
        /char limit/,
      );
      assert.equal(texts.length, 0, "over-bound text never reaches the provider");
    } finally {
      restore();
    }
  });

  it("flow level: the SENT length is never above the configured limit, any emotion or length", async () => {
    const emotions: Array<"angry" | "sarcastic" | "pleased" | null> = ["angry", "sarcastic", "pleased", null];
    const limit = TTS_CHAR_BOUND;
    for (const emotion of emotions) {
      for (const len of [0, 1, 280, 281, 282, 300, 2000]) {
        const reqs: Array<{ spokenText: string }> = [];
        const out = await synthesizeEnglishTts({
          speaker: "jolly",
          text: "z".repeat(len),
          emotion,
          charLimit: limit,
          voiceIdOverride: undefined,
          transport: async (req) => {
            reqs.push(req);
            return new Uint8Array([0xff, 0xfb]);
          },
        }).catch((e: unknown) => e);
        if (len > limit) {
          assert.ok(out instanceof Error, `${String(len)} over the limit still refuses`);
          assert.equal(reqs.length, 0);
          continue;
        }
        assert.equal(reqs.length, 1);
        const sent = reqs[0]!.spokenText;
        assert.ok(sent.length <= limit, `sent ${String(sent.length)} must stay <= ${String(limit)}`);
        // Prefix kept only when it fits; otherwise the line goes verbatim.
        if (emotion !== null && sent !== "z".repeat(len)) {
          assert.ok(sent.startsWith("[say "), "a kept prefix is the inline steering form");
          assert.ok(sent.length === len + ("[say angrily]".length + 1) || sent.length === len + ("[say sarcastically]".length + 1) || sent.length === len + ("[say happily]".length + 1));
        }
      }
    }
  });
});
