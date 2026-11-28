// 28 Nov 2026 Inworld TTS contract proofs — fetch is replaced by an
// in-process loopback fake (no network), the cache is a temp-dir
// FileAudioCache and links are signed with a test-only secret. Covers:
// request field names, audioContent parsing to a cached MP3 + served URL,
// 4XX redacted logging with the honest partial, and fail-closed on a 200
// without audioContent (no retry).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { FileAudioCache } from "../src/audioCache";
import { makeAudioUrlSigner } from "../src/audioRoute";
import { makeInworldTtsProvider } from "../src/inworldTtsClient";
import { handleLiveTurn, makeLiveNpcProviders } from "../src/liveTurn";
import { InMemoryFakeSpend } from "../src/spend";
import { StubFailure, makeStubProviders } from "../src/providers";
import { MemoryStore } from "../src/store";
import { ENGLISH_TTS_MODEL } from "../src/ttsFlow";

const MP3_BYTES = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90]), Buffer.from("fake-mp3-payload")]);
const MP3_B64 = MP3_BYTES.toString("base64");

interface Captured {
  url: string;
  json: Record<string, unknown>;
}

function fakeFetch(responder: (c: Captured) => { status: number; contentType: string; body: string }) {
  const calls: Captured[] = [];
  const original = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (url: unknown, init?: { body?: string }) => {
    const c: Captured = { url: String(url), json: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> };
    calls.push(c);
    const r = responder(c);
    return new Response(r.body, { status: r.status, headers: { "content-type": r.contentType } });
  };
  return {
    calls,
    restore: () => (globalThis as { fetch: unknown }).fetch = original,
  };
}

describe("inworld tts contract (2026-11-28 docs)", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "ol-tts-"));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("(a) the request sends modelId, voiceId and audioConfig and no model/voice/steering field", async () => {
    const cache = FileAudioCache.open(dir);
    const fake = fakeFetch(() => ({ status: 200, contentType: "application/json", body: JSON.stringify({ audioContent: MP3_B64 }) }));
    try {
      const p = makeInworldTtsProvider({
        creds: { credential: "test-credential" },
        spend: new InMemoryFakeSpend(1),
        estimatedCostUsd: 0.01,
        maxTextChars: 300,
        cache,
        signer: makeAudioUrlSigner("test-only-secret", ""),
        baseUrl: "http://127.0.0.1:9",
      });
      await p.synth("jolly", "one kopi please", "angry");
      const body = fake.calls[0]!.json;
      assert.equal(body.modelId, ENGLISH_TTS_MODEL);
      assert.equal(body.voiceId, "Jason");
      assert.deepEqual(body.audioConfig, { audioEncoding: "MP3" });
      assert.equal(body.deliveryMode, "BALANCED", "tts-2 primary carries deliveryMode");
      assert.equal(body.text, "[say angrily] one kopi please", "steering is inline in text");
      for (const dead of ["model", "voice", "steering"]) assert.ok(!(dead in body), `no legacy ${dead} field`);
    } finally {
      fake.restore();
    }
  });

  it("(b) a 200 with only audioContent yields a cached MP3 and a signed served URL", async () => {
    const cache = FileAudioCache.open(dir);
    const fake = fakeFetch(() => ({ status: 200, contentType: "application/json", body: JSON.stringify({ audioContent: MP3_B64 }) }));
    try {
      const p = makeInworldTtsProvider({
        creds: { credential: "test-credential" },
        spend: new InMemoryFakeSpend(1),
        estimatedCostUsd: 0.01,
        maxTextChars: 300,
        cache,
        signer: makeAudioUrlSigner("test-only-secret", ""),
        baseUrl: "http://127.0.0.1:9",
      });
      const out = await p.synth("jolly", "one kopi o", "pleased");
      assert.ok(out.audioUrl !== null && /^\/audio\/[0-9a-f]{64}\?expires=\d+&sig=[0-9a-f]{64}$/.test(out.audioUrl!), "signed audio URL issued");
      const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
      assert.ok(files.length >= 1, "the parsed bytes reached the file cache");
    } finally {
      fake.restore();
    }
    // Second call = cache hit: zero provider calls, same link shape.
    const fake2 = fakeFetch(() => {
      throw new Error("must not be reached on a cache hit");
    });
    try {
      const p2 = makeInworldTtsProvider({
        creds: { credential: "test-credential" },
        spend: new InMemoryFakeSpend(1),
        estimatedCostUsd: 0.01,
        maxTextChars: 300,
        cache: FileAudioCache.open(dir),
        signer: makeAudioUrlSigner("test-only-secret", ""),
        baseUrl: "http://127.0.0.1:9",
      });
      const hit = await p2.synth("jolly", "one kopi o", "pleased");
      assert.ok(hit.audioUrl !== null, "cache hit still issues a link");
      assert.equal(fake2.calls.length, 0);
    } finally {
      fake2.restore();
    }
  });

  it("(c) a 4XX logs only the numeric code, caches nothing, and the turn ends the honest partial", async () => {
    const fake = fakeFetch(() => ({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({ code: 429, message: "do-not-log-this-marker SECRET-BODY-MARKER" }),
    }));
    const mem = new MemoryStore();
    const session = mem.createSession();
    session.scene = 3;
    const turn = mem.createTurn(session);
    const lines: string[] = [];
    try {
      const tts = makeInworldTtsProvider({
        creds: { credential: "test-credential" },
        spend: new InMemoryFakeSpend(1),
        estimatedCostUsd: 0.01,
        maxTextChars: 300,
        cache: FileAudioCache.open(dir),
        signer: makeAudioUrlSigner("test-only-secret", ""),
        baseUrl: "http://127.0.0.1:9",
      });
      await handleLiveTurn(
        {
          store: mem,
          providers: makeLiveNpcProviders(makeStubProviders(), {
            async reply() {
              return { speaker: "ahbeng" as const, english: "coming right up", emotion: "pleased" as const };
            },
          }),
          recordedClips: [],
          paidCallsEnabled: true,
          liveEnglishTts: tts,
          // B8 fix 2: leg lines reach the injected safe-log sink.
          safeLog: (l) => lines.push(l),
        },
        session,
        turn,
      );
    } finally {
      fake.restore();
    }
    const ttsLine = lines.find((l) => l.includes("[live][tts]"));
    assert.ok(ttsLine && ttsLine.includes("outcome=failed") && ttsLine.includes("status=429"), "failed tts line with the numeric status only");
    assert.ok(!lines.some((l) => l.includes("do-not-log-this-marker") || l.includes(MP3_B64)), "no response body ever logged");
    assert.equal(fake.calls.length, 1, "a 4XX is one dispatch, never a retry");
    assert.equal(mem.turns.get(turn.turnId)!.poll.status, "partial");
    assert.ok(mem.turns.get(turn.turnId)!.poll.missingAudio?.includes("english"));
  });

  it("(d) a 200 without audioContent fails closed with no retry and caches nothing new", async () => {
    const fake = fakeFetch(() => ({ status: 200, contentType: "application/json", body: JSON.stringify({ result: "nope" }) }));
    const beforeFiles = readdirSync(dir).length;
    try {
      const p = makeInworldTtsProvider({
        creds: { credential: "test-credential" },
        spend: new InMemoryFakeSpend(1),
        estimatedCostUsd: 0.01,
        maxTextChars: 300,
        cache: FileAudioCache.open(dir),
        signer: makeAudioUrlSigner("test-only-secret", ""),
        baseUrl: "http://127.0.0.1:9",
      });
      await assert.rejects(p.synth("ahlian", "thanks ah", null), (e: unknown) => {
        assert.ok(e instanceof StubFailure && e.code === "tts_unavailable");
        assert.match(e.message, /no audioContent/);
        return true;
      });
      assert.equal(fake.calls.length, 1, "no retry — one dispatch only");
      assert.equal(readdirSync(dir).length, beforeFiles, "no bytes were cached");
    } finally {
      fake.restore();
    }
    // An audioContent that is an empty string also fails closed.
    const fake0 = fakeFetch(() => ({ status: 200, contentType: "application/json", body: JSON.stringify({ audioContent: "" }) }));
    try {
      const p = makeInworldTtsProvider({
        creds: { credential: "test-credential" },
        spend: new InMemoryFakeSpend(1),
        estimatedCostUsd: 0.01,
        maxTextChars: 300,
        cache: FileAudioCache.open(dir),
        signer: makeAudioUrlSigner("test-only-secret", ""),
        baseUrl: "http://127.0.0.1:9",
      });
      await assert.rejects(p.synth("ahlian", "ok then", null), /no audioContent string/);
    } finally {
      fake0.restore();
    }
  });
});
