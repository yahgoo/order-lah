// B4 offline tests: dynamic interpreter contract (subtitle === sourceText,
// PENDING VALIDATION, scripted fallback with SCRIPTED badge, interpret_failed),
// backup-lines honesty (null + unverified, verbatim reuse only), and the
// cache-first Hokkien TTS flow (namespace isolation, partial on failure,
// unreachable live path refused through the real spend gate). Everything runs
// offline: injected fakes only, no provider, no keys, no hosts.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { cacheAudioKey, InMemoryAudioCache } from "../src/audioCache";
import { APPROVED_STUB_LINES } from "../src/fixtures";
import {
  HOKKIEN_VOICE_ID,
  HOKKIEN_TTS_MODEL,
  HokkienTtsFailure,
  makeFakeHokkienSynth,
  synthesizeHokkienAudio,
  UnreachableLiveHokkienSynth,
} from "../src/hokkienTtsFlow";
import {
  buildBackupTable,
  dynamicLine,
  interpretLine,
  INTERPRET_ERROR_CODE,
  INTERPRET_PENDING_VALIDATION_LABEL,
  InterpretError,
  isInterpretError,
  makeFakeDynamicInterpreter,
  productionBackupLookup,
  UnreachableLiveDynamicInterpreter,
} from "../src/interpret/interpreter";
import type { BackupLookup } from "../src/interpret/interpreter";
import { assertBackupIntegrity, HOKKIEN_SEEDS, lookupBackupLine } from "../src/interpret/backupLines";
import { StubFailure } from "../src/providers";
import { ENGLISH_TTS_MODEL, englishVoiceFor, stubAudioBytes } from "../src/ttsFlow";
import { InMemoryFakeSpend } from "../src/spend";
import type { DynamicInterpretRaw } from "../src/interpret/interpreter";

const ROOT_DIR = path.join(__dirname, "..");
const { bengEmptyCup, lianInvisible, jollyOrder, kopiboyAside } = APPROVED_STUB_LINES;

// Test-only injected backup table: scripted-fallback mechanics are proven on
// synthetic data, NEVER on the production table (whose entries are all null).
function testBackup(overrides: { hokkienText?: string | null; english?: string; speaker?: "jolly" | "ahbeng" | "ahlian" | "kopiboy" } = {}): BackupLookup {
  return buildBackupTable([
    {
      english: overrides.english ?? bengEmptyCup,
      speaker: overrides.speaker ?? "ahbeng",
      interprets: "kopiboy",
      hokkienText: overrides.hokkienText === undefined ? "fake whole-sentence rendering (test data)" : overrides.hokkienText,
      unverified: true,
      pendingValidation: true,
      nativeValidated: false,
      citation: "test-only",
    },
  ]);
}

describe("b4 dynamic interpreter contract", () => {
  it("englishSubtitle equals sourceText equals the exact English input on the dynamic path", async () => {
    const provider = makeFakeDynamicInterpreter({ hokkienText: "fake hokkien line" });
    const line = await interpretLine(provider, "kopiboy", bengEmptyCup);
    assert.equal(line.source, "dynamic");
    assert.equal(line.englishSubtitle, line.sourceText);
    assert.equal(line.sourceText, bengEmptyCup);
    assert.deepEqual(provider.calls, [{ speaker: "kopiboy", englishText: bengEmptyCup }]);
  });

  it("dynamic success carries the provider Hokkien, source dynamic, no SCRIPTED badge", async () => {
    const line = await interpretLine(makeFakeDynamicInterpreter({ hokkienText: "fake" }), "kopiboy", lianInvisible);
    assert.equal(line.hokkienText, "fake");
    assert.equal(line.source, "dynamic");
    assert.equal(line.scriptedBadge, undefined);
    assert.equal(line.dynamicFailure, undefined);
  });

  it("a subtitle that is not sourceText is rejected, never stored", async () => {
    assert.throws(
      () =>
        dynamicLine("kopiboy", {
          hokkienText: "x",
          sourceText: bengEmptyCup,
          englishSubtitle: "something else",
          pendingValidation: true,
        }),
      /englishSubtitle must equal sourceText/,
    );
    // Through the provider path the same invariant forces the scripted
    // fallback (with badge) rather than storing a bad line — on the injected
    // test table only.
    const line = await interpretLine(
      makeFakeDynamicInterpreter({ subtitleMismatch: true }),
      "ahbeng",
      bengEmptyCup,
      testBackup(),
    );
    assert.equal(line.source, "scripted");
    assert.equal(line.scriptedBadge, "SCRIPTED");
    assert.equal(line.englishSubtitle, bengEmptyCup);
  });

  it("pendingValidation is always true and nativeValidated is always false", async () => {
    const bad = await interpretLine(
      makeFakeDynamicInterpreter({ pendingValidation: false }),
      "ahbeng",
      bengEmptyCup,
      testBackup(),
    );
    assert.equal(bad.pendingValidation, true, "a contract-violating provider falls back, never flips the flag");
    const good = await interpretLine(makeFakeDynamicInterpreter(), "kopiboy", bengEmptyCup);
    assert.equal(good.pendingValidation, true);
    const scripted = await interpretLine(
      makeFakeDynamicInterpreter({ failure: "boom" }),
      "ahlian",
      lianInvisible,
      testBackup({ english: lianInvisible, speaker: "ahlian" }),
    );
    assert.equal(scripted.pendingValidation, true);
    for (const line of [bad, good, scripted]) {
      assert.equal(line.nativeValidated, false);
    }
  });

  it("dynamicLine refuses an empty/null Hokkien instead of fabricating a line", () => {
    const mk = (hokkienText: string | null): DynamicInterpretRaw => ({
      hokkienText,
      sourceText: bengEmptyCup,
      englishSubtitle: bengEmptyCup,
      pendingValidation: true,
    });
    assert.throws(() => dynamicLine("kopiboy", mk(null)), /refusing to fabricate a line/);
    assert.throws(() => dynamicLine("kopiboy", mk("")), /refusing to fabricate a line/);
  });

  it("a provider rewriting sourceText is a hard error, not a silent rewrite", async () => {
    const tampering = {
      name: "tampering",
      async interpret(req: { speaker: string; englishText: string }): Promise<DynamicInterpretRaw> {
        return {
          hokkienText: "fake",
          sourceText: `${req.englishText} (edited)`,
          englishSubtitle: req.englishText,
          pendingValidation: true,
        };
      },
    };
    await assert.rejects(interpretLine(tampering, "kopiboy", bengEmptyCup), (e: unknown) => {
      assert.ok(isInterpretError(e));
      assert.equal((e as InterpretError).code, "interpret_failed");
      assert.match((e as Error).message, /sourceText that is not the exact English input/);
      return true;
    });
  });

  it("results are frozen — a caller cannot flip pendingValidation after the fact", async () => {
    const line = await interpretLine(makeFakeDynamicInterpreter(), "kopiboy", bengEmptyCup);
    assert.ok(Object.isFrozen(line));
    assert.equal(INTERPRET_PENDING_VALIDATION_LABEL, "PENDING VALIDATION");
  });
});

describe("b4 scripted fallback and interpret_failed", () => {
  it("provider failure falls back to the INJECTED backup line with source scripted + SCRIPTED badge", async () => {
    const line = await interpretLine(
      makeFakeDynamicInterpreter({ failure: "provider down" }),
      "ahbeng",
      bengEmptyCup,
      testBackup(),
    );
    assert.equal(line.source, "scripted");
    assert.equal(line.scriptedBadge, "SCRIPTED");
    assert.match(line.hokkienText, /test data/); // synthetic — never a production line
    assert.equal(line.englishSubtitle, line.sourceText);
    assert.equal(line.sourceText, bengEmptyCup);
    assert.equal(line.speaker, "kopiboy"); // interpreter persona from the entry
    assert.equal(line.interprets, "ahbeng"); // original speaking NPC preserved
    assert.equal(line.unverified, true);
    assert.match(line.dynamicFailure ?? "", /provider down/);
  });

  it("PRODUCTION fallback is interpret_failed for every approved line: all backups are null", async () => {
    const cases: Array<[string, "jolly" | "ahbeng" | "ahlian" | "kopiboy"]> = [
      [bengEmptyCup, "ahbeng"],
      [lianInvisible, "ahlian"],
      [jollyOrder, "jolly"],
    ];
    for (const [english, speaker] of cases) {
      await assert.rejects(
        interpretLine(makeFakeDynamicInterpreter({ failure: "down" }), speaker, english),
        (e: unknown) => {
          assert.ok(isInterpretError(e));
          assert.equal((e as InterpretError).code, "interpret_failed");
          assert.match((e as Error).message, /hokkienText:null/);
          return true;
        },
        `no whole-sentence Hokkien exists for "${english}" — refuse, never invent`,
      );
    }
  });

  it("an unknown English line with no backup reports the B0 envelope code interpret_failed", async () => {
    const unknown = "Some line nobody ever wrote a backup for.";
    await assert.rejects(
      interpretLine(makeFakeDynamicInterpreter({ failure: "down" }), "kopiboy", unknown),
      (e: unknown) => {
        assert.ok(e instanceof InterpretError);
        assert.ok(e instanceof StubFailure);
        assert.equal(e.code, INTERPRET_ERROR_CODE);
        assert.equal(e.code, "interpret_failed");
        assert.match(e.message, /^interpret_failed: /);
        return true;
      },
    );
  });

  it("every production backup entry is null with unverified:true — a null backup can never be served", async () => {
    for (const english of [jollyOrder, kopiboyAside, bengEmptyCup, lianInvisible]) {
      const backup = lookupBackupLine(english);
      assert.ok(backup, `a backup entry exists for the approved line "${english}"`);
      assert.equal(backup.hokkienText, null, "no whole-sentence Hokkien rendering exists — the entry stays null");
      assert.equal(backup.unverified, true);
      assert.equal(backup.pendingValidation, true);
      assert.equal(backup.nativeValidated, false);
      assert.equal(backup.citation, "none");
    }
    // The aside is the kopi boy's OWN line: querying it under any NPC speaker
    // is a rejected lookup, and its own entry is unservable (hokkienText null).
    assert.equal(productionBackupLookup(kopiboyAside, "ahbeng"), null);
    assert.equal(productionBackupLookup(kopiboyAside, "ahlian"), null);
    assert.equal(productionBackupLookup(kopiboyAside, "kopiboy")?.hokkienText, null);
    // An injected null entry is likewise unservable.
    await assert.rejects(
      interpretLine(makeFakeDynamicInterpreter({ failure: "down" }), "ahbeng", bengEmptyCup, testBackup({ hokkienText: null })),
      (e: unknown) => {
        assert.ok(isInterpretError(e));
        assert.equal((e as InterpretError).code, "interpret_failed");
        assert.match((e as Error).message, /hokkienText:null/);
        return true;
      },
    );
  });

  it("seed words are seedOnly data and never appear as a backup hokkienText", () => {
    assert.equal(HOKKIEN_SEEDS.jinGong.value, "jin gong");
    assert.equal(HOKKIEN_SEEDS.hosehliao.value, "Hosehliao");
    for (const seed of Object.values(HOKKIEN_SEEDS)) {
      assert.equal(seed.seedOnly, true);
      assert.equal(seed.unverified, true);
      assert.equal(seed.pendingValidation, true);
      // Cited verbatim at their only existing source lines.
      const cited = { "app/src/api/mock.ts:14": 14, "app/src/api/mock.ts:16": 16 }[seed.citation];
      assert.ok(cited, "each seed cites its file:line");
      const appMock = fs.readFileSync(path.join(ROOT_DIR, "..", "app", "src", "api", "mock.ts"), "utf8").split("\n");
      assert.ok(appMock[cited - 1].includes(seed.value), `seed "${seed.value}" verbatim at its cited line`);
      // And NEVER as a backup line, in production or via a test table.
      for (const english of [jollyOrder, kopiboyAside, bengEmptyCup, lianInvisible]) {
        assert.notEqual(lookupBackupLine(english)?.hokkienText, seed.value);
      }
      assert.throws(
        () => buildBackupTable([
          {
            english: bengEmptyCup,
            speaker: "ahbeng",
            interprets: "kopiboy",
            hokkienText: seed.value,
            unverified: true,
            pendingValidation: true,
            nativeValidated: false,
            citation: "test-only",
          },
        ]),
        /may never be a backup line/,
      );
    }
    assert.equal(lookupBackupLine("reworded, not the approved line"), null);
    assert.doesNotThrow(() => assertBackupIntegrity());
  });

  it("backup lookup is bound to the original speaking NPC and the exact English line", async () => {
    // The table entry belongs to Ah Beng; querying it as Ah Lian's line is a
    // rejected lookup -> interpret_failed. Never a fuzzy or cross-NPC match.
    await assert.rejects(
      interpretLine(makeFakeDynamicInterpreter({ failure: "down" }), "ahlian", bengEmptyCup, testBackup()),
      (e: unknown) => {
        assert.ok(isInterpretError(e));
        assert.equal((e as InterpretError).code, "interpret_failed");
        assert.match((e as Error).message, /bound to speaker "ahlian"/);
        return true;
      },
    );
    // Production table behaves the same for its bound entries.
    assert.equal(productionBackupLookup(bengEmptyCup, "ahbeng")?.hokkienText, null);
    assert.equal(productionBackupLookup(bengEmptyCup, "ahlian"), null);
    assert.equal(productionBackupLookup(bengEmptyCup, "jolly"), null);
    // Whitespace/case variants are different lines: exact match only.
    assert.equal(lookupBackupLine(`${bengEmptyCup} `), null);
  });

  it("the live interpreter refuses with live_refused even with LIVE_ENABLED, a key and a cap", async () => {
    const live = new UnreachableLiveDynamicInterpreter({ liveEnabled: true, hasApiKey: true, spendCapUsd: 10 });
    await assert.rejects(live.interpret({ speaker: "kopiboy", englishText: bengEmptyCup }), (e: unknown) => {
      assert.ok(e instanceof StubFailure);
      assert.equal(e.code, "live_refused");
      return true;
    });
    // Refusing the live path with the PRODUCTION table (all-null backups) ends
    // in interpret_failed — never a seed word passed off as a line.
    await assert.rejects(interpretLine(live, "ahlian", lianInvisible), (e: unknown) => {
      assert.ok(isInterpretError(e));
      assert.equal((e as InterpretError).code, "interpret_failed");
      assert.match((e as Error).message, /hokkienText:null/);
      return true;
    });
    // With an injected non-null table the same refusal yields the honest
    // scripted fallback + SCRIPTED badge.
    const line = await interpretLine(live, "ahlian", lianInvisible, testBackup({ english: lianInvisible, speaker: "ahlian" }));
    assert.equal(line.source, "scripted");
    assert.equal(line.scriptedBadge, "SCRIPTED");
  });
});

describe("b4 hokkien tts flow", () => {
  const hokKey = (text: string): string => cacheAudioKey(text, HOKKIEN_VOICE_ID, HOKKIEN_TTS_MODEL);

  it("first call synthesizes and caches labelled stub bytes; audioUrl stays null", async () => {
    const cache = new InMemoryAudioCache();
    const provider = makeFakeHokkienSynth();
    const r = await synthesizeHokkienAudio({ text: "jin gong", namespace: "stub", cache, provider });
    assert.equal(r.status, "done");
    assert.equal(r.cacheHit, false);
    assert.equal(r.audioUrl, null);
    assert.equal(r.stub, true);
    assert.equal(provider.calls.length, 1);
    const stored = await cache.get(hokKey("jin gong"), "stub");
    assert.ok(stored);
    assert.match(new TextDecoder().decode(stored), /stub:true/);
    assert.match(new TextDecoder().decode(stored), /PENDING VALIDATION/);
  });

  it("repeat request is a cache hit with zero provider work", async () => {
    const cache = new InMemoryAudioCache();
    const provider = makeFakeHokkienSynth();
    await synthesizeHokkienAudio({ text: "Hosehliao", namespace: "stub", cache, provider });
    const before = cache.reads.stub;
    const second = await synthesizeHokkienAudio({ text: "Hosehliao", namespace: "stub", cache, provider });
    assert.equal(second.cacheHit, true);
    assert.equal(second.status, "done");
    assert.equal(provider.calls.length, 1, "cache hit costs no provider work");
    assert.equal(cache.hits.stub, 1);
    assert.equal(cache.reads.stub, before + 1);
  });

  it("hokkien keys are separate from english and per-speaker keys; stub/live namespaces stay isolated", async () => {
    const text = "same text";
    const hokkien = hokKey(text);
    assert.notEqual(hokkien, cacheAudioKey(text, englishVoiceFor("ahbeng"), ENGLISH_TTS_MODEL));
    assert.notEqual(hokkien, cacheAudioKey(text, englishVoiceFor("ahlian"), ENGLISH_TTS_MODEL));
    assert.notEqual(hokkien, cacheAudioKey(text, englishVoiceFor("ahbeng"), "stub-tts"));
    assert.notEqual(hokkien, cacheAudioKey(text, HOKKIEN_VOICE_ID, ENGLISH_TTS_MODEL));
    assert.equal(hokkien, hokKey(text), "deterministic");

    const cache = new InMemoryAudioCache();
    const liveBytes = new TextEncoder().encode("live-hokkien-bytes");
    const liveProvider = makeFakeHokkienSynth({ bytes: () => liveBytes });
    const r1 = await synthesizeHokkienAudio({ text: "jin gong", namespace: "stub", cache, provider: makeFakeHokkienSynth() });
    assert.equal(r1.cacheHit, false);
    // Stub bytes can NEVER answer a live read of the same key: the live read
    // is a miss (proven by cache.misses, not by an overwrite artifact) and
    // the live namespace then stores its own bytes.
    const r2 = await synthesizeHokkienAudio({ text: "jin gong", namespace: "live", cache, provider: liveProvider });
    assert.equal(r2.cacheHit, false, "cross-namespace read is a miss");
    assert.equal(cache.misses.live, 1, "the live read queried and refused the stub entry");
    assert.deepEqual(r2.bytes, liveBytes);
    // A second live read now hits its own namespace entry with zero work.
    const r3 = await synthesizeHokkienAudio({ text: "jin gong", namespace: "live", cache, provider: liveProvider });
    assert.equal(r3.cacheHit, true);
    assert.equal(liveProvider.calls.length, 1, "cache hit costs no provider work");
    assert.deepEqual(r3.bytes, liveBytes);
    // Stub reads of a key never written by the live side return stub-labelled
    // bytes (separate text keeps both entries resident in the single-slot
    // cache; cross-namespace reads above proved they cannot be served).
    const r4 = await synthesizeHokkienAudio({ text: "Hosehliao", namespace: "stub", cache, provider: makeFakeHokkienSynth() });
    assert.equal(new TextDecoder().decode(r4.bytes ?? new Uint8Array()).includes("stub:true"), true);
  });

  it("provider failure yields partial with missingAudio hokkien, never done, nothing cached", async () => {
    const cache = new InMemoryAudioCache();
    const r = await synthesizeHokkienAudio({
      text: "jin gong",
      namespace: "stub",
      cache,
      provider: makeFakeHokkienSynth({ fail: "synth exploded" }),
    });
    assert.equal(r.status, "partial");
    assert.deepEqual(r.missingAudio, ["hokkien"]);
    assert.equal(r.audioUrl, null);
    assert.equal(r.bytes, null);
    assert.match(r.failureReason ?? "", /synth exploded/);
    assert.equal(cache.puts.stub, 0, "failed audio is never cached");
    assert.equal(await cache.get(hokKey("jin gong"), "stub"), null);
    // Empty text refuses to synthesize at all — no silent audio.
    await assert.rejects(
      synthesizeHokkienAudio({ text: "", namespace: "stub", cache, provider: makeFakeHokkienSynth() }),
      (e: unknown) => e instanceof HokkienTtsFailure && e.code === "tts_unavailable",
    );
  });

  it("a provider claiming an audioUrl is refused — B4 serves no hosted audio", async () => {
    const cache = new InMemoryAudioCache();
    const r = await synthesizeHokkienAudio({
      text: "jin gong",
      namespace: "stub",
      cache,
      provider: makeFakeHokkienSynth({ audioUrl: "audio/claim.m4a" }),
    });
    assert.equal(r.status, "partial");
    assert.match(r.failureReason ?? "", /refusing the claim/);
    assert.equal(cache.puts.stub, 0);
  });

  it("cache failures are fail-closed, never a silent skip", async () => {
    const broken: import("../src/audioCache").AudioCache = {
      async get() {
        throw new Error("cache dir gone");
      },
      async put() {
        throw new Error("disk full");
      },
    };
    await assert.rejects(
      synthesizeHokkienAudio({ text: "x", namespace: "stub", cache: broken, provider: makeFakeHokkienSynth() }),
      /cache read failed \(fail closed/,
    );
    const noWrite: import("../src/audioCache").AudioCache = {
      async get() {
        return null;
      },
      async put() {
        throw new Error("disk full");
      },
    };
    await assert.rejects(
      synthesizeHokkienAudio({ text: "x", namespace: "stub", cache: noWrite, provider: makeFakeHokkienSynth() }),
      /cache write failed \(fail closed/,
    );
  });

  it("the live synth is unreachable and refuses even with LIVE_ENABLED, a key and a cap", async () => {
    const live = new UnreachableLiveHokkienSynth({ liveEnabled: true, hasApiKey: true, spendCapUsd: 50 });
    await assert.rejects(live.synth("jin gong"), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /pre-dispatch: live_refused/);
      return true;
    });
  });

  it("live path through the real spend gate: cap set => refused pre-dispatch and released, spent stays 0", async () => {
    const cache = new InMemoryAudioCache();
    const spend = new InMemoryFakeSpend(10);
    const r = await synthesizeHokkienAudio({
      text: "jin gong",
      namespace: "live",
      cache,
      provider: new UnreachableLiveHokkienSynth({ liveEnabled: true, hasApiKey: true, spendCapUsd: 10 }),
      spend: { store: spend, estimatedCostUsd: 0.5, label: "b4-hokkien-tts" },
    });
    assert.equal(r.status, "partial");
    assert.deepEqual(r.missingAudio, ["hokkien"]);
    assert.match(r.failureReason ?? "", /live_refused/);
    assert.deepEqual(spend.totals(), { spentUsd: 0, reservedUsd: 0 }, "pre-dispatch failure releases — never bills");
    assert.equal(cache.puts.live, 0);
  });

  it("live path with the cap unset: the gate refuses before reserving, spent and reserved stay 0", async () => {
    const cache = new InMemoryAudioCache();
    const spend = new InMemoryFakeSpend(); // cap unset by design
    const r = await synthesizeHokkienAudio({
      text: "jin gong",
      namespace: "live",
      cache,
      provider: new UnreachableLiveHokkienSynth(),
      spend: { store: spend, estimatedCostUsd: 0.5, label: "b4-hokkien-tts" },
    });
    assert.equal(r.status, "partial");
    assert.match(r.failureReason ?? "", /live_refused: spend gate refused/);
    assert.deepEqual(spend.totals(), { spentUsd: 0, reservedUsd: 0 });
  });

  it("stub bytes stay labelled stub:true through the flow (provenance retained)", async () => {
    const cache = new InMemoryAudioCache();
    const r = await synthesizeHokkienAudio({ text: lianInvisible, namespace: "stub", cache, provider: makeFakeHokkienSynth() });
    assert.equal(r.stub, true);
    assert.deepEqual(r.bytes, stubAudioBytes(HOKKIEN_VOICE_ID, lianInvisible));
  });
});

describe("b4 source hygiene (new files, offline)", () => {
  const NEW_FILES = [
    path.join(ROOT_DIR, "src", "interpret", "interpreter.ts"),
    path.join(ROOT_DIR, "src", "interpret", "backupLines.ts"),
    path.join(ROOT_DIR, "src", "hokkienTtsFlow.ts"),
  ];

  // Built by concatenation so this test file itself never contains the
  // literals it hunts for (same spirit as test/hygiene.test.ts).
  const BANNED = [
    ["in", "world.ai"].join(""),
    ["api.", "inworld"].join(""),
    ["nos", "ana"].join(""),
    ["mera", "lion"].join(""),
    ["plaud", ".ai"].join(""),
    ["dash", "scope"].join(""),
    ["child", "_process"].join(""),
    ["Web", "Socket"].join(""),
    ["node:", "net"].join(""),
    ["node:", "tls"].join(""),
    ["node:", "dns"].join(""),
    ["fetch", "("].join(""),
    ["http", ".request"].join(""),
    ["ws://", ""].join(""),
    ["open", "ai"].join(""),
    ["ax", "ios"].join(""),
    ["und", "ici"].join(""),
    ["ip", "fs"].join(""),
    ["sol", "ana"].join(""),
    ["char", "_process"].join(""),
  ];

  it("new B4 files contain no provider hosts, SDKs or network primitives outside comments", () => {
    for (const file of NEW_FILES) {
      const raw = fs.readFileSync(file, "utf8").split("\n");
      raw.forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, "").toLowerCase();
        for (const needle of BANNED) {
          assert.ok(!code.includes(needle.toLowerCase()), `${file}:${i + 1} contains banned "${needle}"`);
        }
      });
    }
  });

  it("new B4 files import only local modules and node built-ins (no SDK, no network)", () => {
    const allowedExternal = new Set(["node:crypto", "node:fs", "node:path"]);
    for (const file of NEW_FILES) {
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/from\s+"([^"]+)"/g)) {
        const spec = m[1];
        if (spec.startsWith(".")) continue;
        assert.ok(allowedExternal.has(spec), `${file} has a disallowed import "${spec}"`);
      }
      assert.ok(!text.includes("require("), `${file} must not use require of any module`);
      assert.ok(!/\bimport\s*\(/.test(text), `${file} must not use dynamic import`);
    }
  });

  it("no CJK and no invented Hokkien: src stays romanized-label only", () => {
    for (const file of NEW_FILES) {
      const text = fs.readFileSync(file, "utf8");
      assert.ok(!/[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(text), `${file} contains CJK text`);
    }
  });
});
