// B2 offline tests: English TTS flow (voice mapping, char limit,
// primary-then-flash selection), the audio cache (in-memory + temporary
// local file adapter, namespace checked on read), the cached STUB provider
// and pipeline behavior, and spend-gate settlement with fakes.
// Everything runs offline: no fetch, no hosts, no provider SDK, no live
// client (src/inworldTtsClient.ts is asserted unreachable by hygiene and is
// never imported here).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  cacheAudioKey,
  FileAudioCache,
  InMemoryAudioCache,
  type AudioCache,
  type AudioNamespace,
} from "../src/audioCache";
import { loadConfig } from "../src/config";
import { MemoryStore } from "../src/store";
import { runTurn } from "../src/pipeline";
import { makeStubProviders, StubFailure } from "../src/providers";
import { checkLiveSpend, gatedLiveCall, InMemoryFakeSpend, PreDispatchError, type SpendStore } from "../src/spend";
import {
  ENGLISH_TTS_CHAR_LIMIT,
  ENGLISH_TTS_DELIVERY_MODE,
  ENGLISH_TTS_MODEL,
  englishVoiceFor,
  JOLLY_ENGLISH_VOICE,
  stubAudioBytes,
  synthesizeEnglishTts,
  TtsConfigError,
  TtsInputError,
  type TtsRequest,
} from "../src/ttsFlow";

const TEXT = "Aiya, sorry ah — Jolly, one kopi O kosong, okay or not?";

function testConfig() {
  return loadConfig({ STUB_STEP_MS: "0", APP_TOKEN: "test-token" } as NodeJS.ProcessEnv);
}

// Records every provider attempt so "exactly once / no retries" is provable.
function makeTransport(
  behavior: (req: TtsRequest) => Uint8Array | Promise<Uint8Array>,
): { requests: TtsRequest[]; transport: (req: TtsRequest) => Promise<Uint8Array> } {
  const requests: TtsRequest[] = [];
  return {
    requests,
    async transport(req) {
      requests.push(req);
      return behavior(req);
    },
  };
}

const okBytes = (tag: string): Uint8Array => new TextEncoder().encode(tag);

describe("b2 english voice mapping", () => {
  it("Jolly maps to Jason, Ah Beng to Mortimer and Ah Lian to Sarah — the verified map only", () => {
    assert.equal(englishVoiceFor("jolly"), "Jason");
    assert.equal(englishVoiceFor("ahbeng"), "Mortimer");
    assert.equal(englishVoiceFor("ahlian"), "Sarah");
    assert.equal(JOLLY_ENGLISH_VOICE, "Jason");
  });

  it("an unmapped speaker id is an explicit config error, never a silent default", () => {
    assert.throws(() => englishVoiceFor("kopiboy"), (e: unknown) => {
      assert.ok(e instanceof TtsConfigError);
      assert.match(e.message, /refusing silent default/);
      return true;
    });
    // The error must also fire through the flow BEFORE any transport call.
    const t = makeTransport(() => okBytes("x"));
    assert.rejects(
      synthesizeEnglishTts({ speaker: "kopiboy", text: TEXT, emotion: "neutral", transport: t.transport }),
      TtsConfigError,
    );
    assert.equal(t.requests.length, 0, "unmapped speaker must not reach any provider call");
  });
});

describe("b2 english tts flow", () => {
  it("primary call carries inworld-tts-2, the mapped voice and the inline [say …] steering prefix", async () => {
    const t = makeTransport(() => okBytes("audio"));
    const res = await synthesizeEnglishTts({
      speaker: "ahbeng",
      text: TEXT,
      emotion: "angry",
      transport: t.transport,
    });
    assert.equal(t.requests.length, 1);
    assert.equal(t.requests[0].model, ENGLISH_TTS_MODEL);
    assert.equal(t.requests[0].voiceId, "Mortimer");
    assert.equal(t.requests[0].spokenText, `[say angrily] ${TEXT}`, "steering is an inline text prefix (28 Nov 2026 docs)");
    assert.equal(res.attempts.length, 1);
    assert.deepEqual(res.attempts, [ENGLISH_TTS_MODEL]);
    assert.equal(res.modelUsed, ENGLISH_TTS_MODEL);
  });

  it("text over 2000 chars is rejected BEFORE any provider call", () => {
    const t = makeTransport(() => okBytes("audio"));
    const tooLong = "a".repeat(ENGLISH_TTS_CHAR_LIMIT + 1);
    assert.rejects(
      synthesizeEnglishTts({ speaker: "ahbeng", text: tooLong, emotion: null, transport: t.transport }),
      (e: unknown) => {
        assert.ok(e instanceof TtsInputError);
        assert.match(e.message, /request not sent/);
        return true;
      },
    );
    assert.equal(t.requests.length, 0, "over-limit text must never reach a provider");
  });

  it("text at exactly the 2000-char limit passes validation", async () => {
    const t = makeTransport(() => okBytes("audio"));
    const res = await synthesizeEnglishTts({
      speaker: "ahlian",
      text: "b".repeat(ENGLISH_TTS_CHAR_LIMIT),
      emotion: null,
      transport: t.transport,
    });
    assert.equal(t.requests.length, 1);
    assert.equal(t.requests[0].spokenText, "b".repeat(ENGLISH_TTS_CHAR_LIMIT), "no emotion means no steering prefix");
    assert.equal(res.modelUsed, ENGLISH_TTS_MODEL);
  });

  it("a primary failure uses the flash fallback exactly once — and the fallback carries no prefix", async () => {
    const t = makeTransport((req) => {
      if (req.model === ENGLISH_TTS_MODEL) throw new Error("primary HTTP 503");
      return okBytes("fallback-audio");
    });
    const res = await synthesizeEnglishTts({
      speaker: "ahlian",
      text: TEXT,
      emotion: "warm",
      fallbackModelId: "fake-flash-model-id", // offline tests inject a fake id
      transport: t.transport,
    });
    assert.equal(t.requests.length, 2);
    assert.deepEqual(res.attempts, [ENGLISH_TTS_MODEL, "fake-flash-model-id"]);
    assert.equal(res.modelUsed, "fake-flash-model-id");
    assert.equal(res.voiceId, "Sarah");
    const fb = t.requests[1];
    assert.equal(fb.spokenText, TEXT, "flash fallback text is verbatim — no steering prefix");
  });

  it("both models failing is one primary + one fallback attempt, then tts_unavailable — never a silent success", async () => {
    const t = makeTransport((req) => {
      throw new Error(`${req.model} HTTP 500`);
    });
    await assert.rejects(
      synthesizeEnglishTts({
        speaker: "ahbeng",
        text: TEXT,
        emotion: "neutral",
        fallbackModelId: "fake-flash-model-id",
        transport: t.transport,
      }),
      (e: unknown) => {
        assert.ok(e instanceof StubFailure);
        assert.equal(e.code, "tts_unavailable");
        assert.match(e.message, /both English TTS models failed/);
        assert.match(e.message, /no retries/);
        return true;
      },
    );
    assert.equal(t.requests.length, 2, "exactly primary once + fallback once, no retries");
  });

  it("an UNSET fallback id blocks the fallback attempt entirely and reports UNVERIFIED", async () => {
    const t = makeTransport(() => {
      throw new Error("primary HTTP 500");
    });
    await assert.rejects(
      synthesizeEnglishTts({
        speaker: "ahbeng",
        text: TEXT,
        emotion: "neutral",
        fallbackModelId: "", // unset by design (docs confirmation pending)
        transport: t.transport,
      }),
      (e: unknown) => {
        assert.ok(e instanceof StubFailure);
        assert.equal(e.code, "tts_unavailable");
        assert.match(e.message, /no flash fallback id is configured/);
        assert.match(e.message, /UNVERIFIED/);
        return true;
      },
    );
    assert.equal(t.requests.length, 1, "unset id means the fallback call is never made");
  });
});

describe("b2 audio cache", () => {
  it("key covers text + voice + model so the same line in another voice is a different entry", () => {
    const a = cacheAudioKey(TEXT, "mortimer", "m1");
    assert.equal(a, cacheAudioKey(TEXT, "mortimer", "m1"));
    assert.notEqual(a, cacheAudioKey(TEXT, "sarah", "m1"));
    assert.notEqual(a, cacheAudioKey("other text", "mortimer", "m1"));
    assert.notEqual(a, cacheAudioKey(TEXT, "mortimer", "m2"));
    assert.match(a, /^[0-9a-f]{64}$/);
  });

  it("a stub entry is a MISS for a live read and a live entry is a miss for a stub read (checked on read)", async () => {
    const cache = new InMemoryAudioCache();
    const stubKey = cacheAudioKey(TEXT, "mortimer", "stub-tts");
    const liveKey = cacheAudioKey(TEXT, "mortimer", ENGLISH_TTS_MODEL);
    await cache.put(stubKey, okBytes("stub-bytes"), "stub");
    await cache.put(liveKey, okBytes("live-bytes"), "live");
    assert.equal(await cache.get(liveKey, "stub"), null, "live bytes must never answer a stub read");
    assert.equal(await cache.get(stubKey, "live"), null, "stub bytes must never answer a live read");
    assert.deepEqual(await cache.get(stubKey, "stub"), okBytes("stub-bytes"));
    assert.deepEqual(await cache.get(liveKey, "live"), okBytes("live-bytes"));
    // Same key, wrong namespace: still a miss, even when the bytes exist.
    assert.equal(cache.misses.live, 1, "the cross-namespace live read was a miss");
    assert.equal(cache.misses.stub, 1, "the cross-namespace stub read was a miss");
    assert.equal(cache.hits.live, 1, "only the matching-namespace read hit");
    assert.equal(cache.hits.stub, 1);
  });

  it("the temporary FILE adapter writes atomically, is namespace-checked on read, and survives reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orderlah-b2-cache-"));
    try {
      const cache = FileAudioCache.open(dir);
      const key = cacheAudioKey(TEXT, "sarah", ENGLISH_TTS_MODEL);
      await cache.put(key, okBytes("file-bytes"), "stub");
      // Simulated restart: a brand-new handle over the same directory.
      const reopened = FileAudioCache.open(dir);
      assert.deepEqual(await reopened.get(key, "stub"), okBytes("file-bytes"), "cache survives restart");
      assert.equal(await reopened.get(key, "live"), null, "namespace checked on read after reload");
      assert.equal(await reopened.get(cacheAudioKey("never", "sarah", ENGLISH_TTS_MODEL), "stub"), null);
      // Entry file is the hash only — a non-hex key can never reach the filesystem.
      await assert.rejects(reopened.get("../escape", "stub"), /not sha256 hex/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a corrupt entry file reads as a miss, never as broken bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orderlah-b2-cache-"));
    try {
      const cache = FileAudioCache.open(dir);
      const key = cacheAudioKey(TEXT, "mortimer", ENGLISH_TTS_MODEL);
      writeFileSync(join(dir, `${key}.json`), "{not json");
      assert.equal(await cache.get(key, "stub"), null, "corrupt entry = miss");
      await cache.put(key, okBytes("repaired"), "stub");
      assert.deepEqual(await cache.get(key, "stub"), okBytes("repaired"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a missing/unwritable cache directory fails closed at open with an explicit report", () => {
    const dir = mkdtempSync(join(tmpdir(), "orderlah-b2-cache-"));
    try {
      const blocker = join(dir, "blocker");
      writeFileSync(blocker, "a regular file where a directory must be");
      assert.throws(() => FileAudioCache.open(join(blocker, "sub")), /audio cache directory is not (writable|usable)/);
      assert.throws(() => FileAudioCache.open(join(blocker, "sub")), (e: unknown) => {
        assert.match(e instanceof Error ? e.message : "", /audio cache directory/);
        return true;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("b2 cached stub english tts + pipeline", () => {
  it("scene 3 stub audio is cached under Mortimer, labelled stub:true, in the stub namespace", async () => {
    const cache = new InMemoryAudioCache();
    const providers = makeStubProviders({}, cache);
    const res = await providers.englishTts.synth("ahbeng", TEXT, "apologetic");
    assert.equal(res.audioUrl, null, "stub never serves fake audio");
    const key = cacheAudioKey(TEXT, "Mortimer", "stub-tts");
    const bytes = await cache.get(key, "stub");
    assert.ok(bytes !== null, "stub miss synthesised and stored");
    const label = new TextDecoder().decode(bytes);
    assert.match(label, /stub:true/);
    assert.match(label, /voice=Mortimer/);
    assert.match(label, /PENDING VALIDATION/);
    assert.equal(cache.puts.stub, 1);
  });

  it("scene 4 stub audio uses Sarah", async () => {
    const cache = new InMemoryAudioCache();
    const providers = makeStubProviders({}, cache);
    await providers.englishTts.synth("ahlian", TEXT, "warm");
    assert.ok((await cache.get(cacheAudioKey(TEXT, "Sarah", "stub-tts"), "stub")) !== null);
  });

  it("the same line + voice twice is a cache hit: the provider step runs twice, synthesis once", async () => {
    const cache = new InMemoryAudioCache();
    const providers = makeStubProviders({}, cache);
    await providers.englishTts.synth("ahbeng", TEXT, "apologetic");
    await providers.englishTts.synth("ahbeng", TEXT, "apologetic");
    assert.equal(providers.calls.englishTts, 2, "the tts step still ran both times");
    assert.equal(providers.calls.englishTtsSynth, 1, "zero provider work on a cache hit");
    assert.deepEqual(
      { hits: cache.hits.stub, misses: cache.misses.stub, puts: cache.puts.stub },
      { hits: 1, misses: 1, puts: 1 },
    );
  });

  it("pipeline: a scene-3 turn caches its English audio under the stub namespace and finishes done", async () => {
    const config = testConfig();
    const store = new MemoryStore();
    const cache = new InMemoryAudioCache();
    const providers = makeStubProviders({}, cache);
    const session = store.createSession();
    session.scene = 3;
    const turn = store.createTurn(session);
    await runTurn({ config, store, providers }, session, turn);
    assert.equal(turn.poll.status, "done");
    assert.equal(providers.calls.englishTts, 1);
    assert.equal(providers.calls.englishTtsSynth, 1, "first-ever line is a miss that stores");
    assert.equal(cache.puts.stub, 1, "stored under the STUB namespace only");
    assert.equal(cache.puts.live, 0, "the stub flow never writes the live namespace");
    // The stored line is exactly the cache lookup the next identical turn
    // would hit (provider-level hit behaviour is proven above).
    assert.equal(cache.misses.stub, 1);
  });

  it("pipeline: a broken cache fails closed — partial with missingAudio english, never done, never silent", async () => {
    const config = testConfig();
    const store = new MemoryStore();
    const broken: AudioCache = {
      async get(_key: string, _ns: AudioNamespace): Promise<Uint8Array | null> {
        throw new Error("ENOSPC: simulated cache directory failure");
      },
      async put(_key: string, _bytes: Uint8Array, _ns: AudioNamespace): Promise<void> {
        throw new Error("ENOSPC: simulated cache directory failure");
      },
    };
    const providers = makeStubProviders({}, broken);
    const session = store.createSession();
    session.scene = 3;
    const turn = store.createTurn(session);
    await runTurn({ config, store, providers }, session, turn);
    assert.equal(turn.poll.status, "partial", "a broken cache is never a silent skip to done");
    assert.deepEqual(turn.poll.missingAudio, ["english"]);
    assert.ok(turn.poll.result, "text and subtitles still return on partial");
  });

  it("pipeline live refusal still stands with LIVE_ENABLED=true plus cap and key-shaped env", async () => {
    const config = { ...testConfig(), liveEnabled: true, spendCapUsd: 0.05 };
    const store = new MemoryStore();
    const providers = makeStubProviders();
    const session = store.createSession();
    session.scene = 3;
    const turn = store.createTurn(session);
    await runTurn({ config, store, providers }, session, turn);
    assert.equal(turn.poll.status, "error");
    assert.equal(turn.poll.error?.code, "live_refused");
    assert.equal(providers.calls.englishTts, 0, "nothing may call the TTS provider on a live path");
    assert.equal(providers.calls.englishTtsSynth, 0);
  });

  it("config: cache dir and fallback id read from env with safe defaults (fallback UNSET)", () => {
    const dflt = loadConfig({} as NodeJS.ProcessEnv);
    assert.equal(dflt.audioCacheDir, "audio-cache");
    assert.equal(dflt.ttsFallbackModel, "", "flash fallback id is unset by design");
    const custom = loadConfig({ AUDIO_CACHE_DIR: "/tmp/x", TTS_FALLBACK_MODEL: "some-id" } as NodeJS.ProcessEnv);
    assert.equal(custom.audioCacheDir, "/tmp/x");
    assert.equal(custom.ttsFallbackModel, "some-id");
    const empty = loadConfig({ AUDIO_CACHE_DIR: "" } as NodeJS.ProcessEnv);
    assert.equal(empty.audioCacheDir, "audio-cache", "empty value falls back, never to an empty path");
  });

  it("stubAudioBytes output is clearly labelled and never looks like provider output", () => {
    const label = new TextDecoder().decode(stubAudioBytes("mortimer", "hello"));
    assert.match(label, /^ORDERLAH-STUB-AUDIO stub:true voice=mortimer model=stub-tts/);
    assert.match(label, /spoken="hello"/);
  });
});

describe("b2 spend gate settlement (fakes, offline)", () => {
  // Recording wrapper: proves reserve/settle/release ordering per attempt.
  function recorder(capUsd: number | undefined): { log: string[]; store: SpendStore; totals: () => { spentUsd: number; reservedUsd: number } } {
    const inner = new InMemoryFakeSpend(capUsd);
    const log: string[] = [];
    return {
      log,
      totals: () => inner.totals(),
      store: {
        async reserve(cost) {
          log.push(`reserve:${cost}`);
          return inner.reserve(cost);
        },
        async settle(id, actual) {
          log.push(`settle:${id ? "full-estimate" : "none"}`);
          return inner.settle(id, actual);
        },
        async release(id) {
          log.push("release");
          return inner.release(id);
        },
        totals: () => inner.totals(),
      },
    };
  }

  it("cap unset: the gate refuses before any call — zero provider requests, the reserve attempt returns nothing", async () => {
    const rec = recorder(undefined); // Sum has not set a number
    const t = makeTransport(() => okBytes("never"));
    await assert.rejects(
      synthesizeEnglishTts({
        speaker: "ahbeng",
        text: TEXT,
        emotion: null,
        transport: (req) => gatedLiveCall(rec.store, 0.01, `tts:${req.model}`, () => t.transport(req)),
      }),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.match(e.message, /live_refused/);
        return true;
      },
    );
    assert.equal(t.requests.length, 0);
    // The store's reserve was ASKED and returned null (unset cap) — nothing
    // was held and no request was ever made.
    assert.deepEqual(rec.log, ["reserve:0.01"]);
    assert.deepEqual(rec.totals(), { spentUsd: 0, reservedUsd: 0 });
  });

  it("invalid cost estimate refuses too (Number.isFinite and > 0 only)", async () => {
    const rec = recorder(1);
    await assert.rejects(
      gatedLiveCall(rec.store, 0, "tts-zero", async () => "x"),
      /live_refused.*invalid cost estimate/,
    );
    assert.deepEqual(await checkLiveSpend(rec.store, Number.NaN), { ok: false, reason: "invalid cost estimate" });
    assert.deepEqual(rec.log, [], "an invalid estimate never reserves");
  });

  it("a provably pre-dispatch failure releases; any post-dispatch failure settles the FULL estimate", async () => {
    const rec = recorder(1);
    await assert.rejects(
      gatedLiveCall(rec.store, 0.01, "tts-pre", async () => {
        throw new PreDispatchError("simulated: request not sent");
      }),
      PreDispatchError,
    );
    assert.deepEqual(rec.log, ["reserve:0.01", "release"]);
    assert.deepEqual(rec.totals(), { spentUsd: 0, reservedUsd: 0 });

    await assert.rejects(
      gatedLiveCall(rec.store, 0.01, "tts-amb", async () => {
        throw new Error("simulated: connection dropped after send");
      }),
      /connection dropped/,
    );
    assert.deepEqual(rec.log, ["reserve:0.01", "release", "reserve:0.01", "settle:full-estimate"]);
    assert.deepEqual(rec.totals(), { spentUsd: 0.01, reservedUsd: 0 }, "ambiguous failure bills the full estimate");
  });

  it("primary fails post-dispatch then fallback fails too: BOTH attempts settle in full — two reservations, no releases, no retries", async () => {
    const rec = recorder(0.03);
    const t = makeTransport((req) => {
      throw new Error(`${req.model}: HTTP 502 after send`);
    });
    await assert.rejects(
      synthesizeEnglishTts({
        speaker: "ahbeng",
        text: TEXT,
        emotion: "neutral",
        fallbackModelId: "fake-flash-model-id",
        transport: (req) => gatedLiveCall(rec.store, 0.01, `tts:${req.model}`, () => t.transport(req)),
      }),
      StubFailure,
    );
    assert.equal(t.requests.length, 2);
    assert.deepEqual(rec.log, ["reserve:0.01", "settle:full-estimate", "reserve:0.01", "settle:full-estimate"]);
    assert.deepEqual(rec.totals(), { spentUsd: 0.02, reservedUsd: 0 });
  });

  it("a settlement failure keeps the reservation pending against the cap (manual reconciliation), never auto-released", async () => {
    const log: string[] = [];
    const hostile: SpendStore = {
      async reserve() {
        log.push("reserve");
        return "rsv-1";
      },
      async settle() {
        log.push("settle-failed");
        throw new Error("ledger disk failure");
      },
      async release() {
        log.push("release-MUST-NOT-HAPPEN");
      },
      totals: () => ({ spentUsd: 0, reservedUsd: 0 }),
    };
    await assert.rejects(
      gatedLiveCall(hostile, 0.01, "tts", async () => okBytes("fine")),
      (e: unknown) => {
        assert.equal((e as Error).name, "SpendAccountingError");
        assert.match((e as Error).message, /rsv-1/);
        return true;
      },
    );
    assert.deepEqual(log, ["reserve", "settle-failed"], "pending stays pending until manually reconciled");
  });
});
