// B7 offline proof of the gated live NPC chain. NOTHING here reaches a
// network: global fetch is replaced by a thrower for the whole file, every
// transport/source/converter is an injected fake, and the spend store is a
// temp-file ledger. Covers: the full turn (pinned-id capture -> hosted ASR ->
// live text -> live English voice), the stacked gate refusals (LIVE_ENABLED /
// LIVE_NPC / LIVE_PAID_CALLS, each named), per-leg config refusals naming the
// missing key NAMES, pinned-recording behavior (by id only, no listing, no
// substitution, expired URL), the non-WAV (SHA-mismatch analogue) refusal,
// the cap exhausting the shared ledger, and /health liveNpcReady.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { InMemoryAudioCache } from "../src/audioCache";
import { makeAudioUrlSigner } from "../src/audioRoute";
import { loadConfig, type Config } from "../src/config";
import {
  buildWav16kMonoPcm,
  isWav16kMono,
  makeMeralionAsrProvider,
  type AsrHttpRequest,
  type AsrHttpResponse,
  type AsrTransport,
} from "../src/asr/meralion";
import { handleLiveTurn, makeLiveNpcProviders } from "../src/liveTurn";
import { makePlaudByIdCaptureProvider, type AudioConverter, type PlaudFile, type PlaudSource } from "../src/plaud/client";
import { runTurn, type PipelineDeps } from "../src/pipeline";
import { makeStubProviders, StubFailure, type EnglishTtsProvider, type NpcTextProvider, type Providers } from "../src/providers";
import { createApp, resolveLiveNpc } from "../src/server";
import { MemoryStore } from "../src/store";
import type { NpcReply } from "../src/types";

// Any real network use in this file is a test failure, loudly.
const realFetch = globalThis.fetch;
const offlineThrower = () => {
  throw new Error("OFFLINE TEST VIOLATION: a network call was attempted");
};
before(() => {
  (globalThis as { fetch: unknown }).fetch = offlineThrower;
});
after(() => {
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "b7-live-test-"));
const PINNED_ID = "rec-pinned-0001";
const TRANSCRIPT = "AI AI, simi?";

function config(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({} as NodeJS.ProcessEnv),
    appToken: "test-app-token",
    stubStepMs: 0,
    ...over,
  };
}

function freshUrl(): string {
  return new Date(Date.now() + 3_600_000).toISOString();
}

// A fake Plaud Cloud source. listFiles LOUDLY fails: the pinned-by-id path
// must never consult the list, so any listing attempt is itself the failure.
function fakePlaudSource(files: Record<string, PlaudFile | null>) {
  const state = { getCalls: [] as string[] };
  const source: PlaudSource = {
    async listFiles() {
      throw new Error("OFFLINE TEST VIOLATION: the pinned path must never list recordings");
    },
    async get(id) {
      state.getCalls.push(id);
      return files[id] ?? null;
    },
  };
  return { source, state };
}

function pinnedFile(over: Partial<PlaudFile> = {}): PlaudFile {
  return {
    id: PINNED_ID,
    name: "ai-ai-simi",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    durationMs: 1500,
    presignedUrl: "https://127.0.0.1/clip/never-fetched",
    validUntil: freshUrl(),
    ...over,
  };
}

const fakeConverter = (wav: Uint8Array): AudioConverter => ({
  async toWav16kMono() {
    return wav;
  },
});

const GOOD_WAV = buildWav16kMonoPcm(new Uint8Array(64).fill(3));

// A fake hosted-ASR transport: returns the fixed transcript, counts calls and
// keeps the last request for shape assertions. Never performs a real request.
function fakeAsrTransport(reply: AsrHttpResponse | (() => never)) {
  const state = { calls: 0, last: null as AsrHttpRequest | null };
  const transport: AsrTransport = async (req) => {
    state.calls += 1;
    state.last = req;
    if (typeof reply === "function") return reply();
    return reply;
  };
  return { transport, state };
}

const BENG_REPLY: NpcReply = {
  speaker: "ahbeng",
  english: "[LIVE-FAKE] coming right up, kopi O!",
  emotion: "pleased",
};

function fakeNpc(reply: NpcReply) {
  const state = { calls: 0, args: [] as Array<{ scene: number; playerText: string }> };
  const provider: NpcTextProvider = {
    async reply(scene, playerText) {
      state.calls += 1;
      state.args.push({ scene, playerText });
      return reply;
    },
  };
  return { provider, state };
}

function fakeTts(result: { audioUrl: string | null } | (() => never)): EnglishTtsProvider {
  return {
    async synth() {
      if (typeof result === "function") return result();
      return result;
    },
  };
}

// Env with the FULL LIVE_PAID_CALLS opt-in open (fake values only). B8: the
// priced NPC model replaces LIVE_CALL_EST_USD — the table sets the bounds.
function paidEnv(over: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    LIVE_PAID_CALLS: "YES",
    INWORLD_API_KEY: "test-credential",
    INWORLD_MODEL: "inworld/models/gemma-4-26b-a4b-it",
    ...over,
  };
}

function liveConfig(over: Partial<Config> = {}): Config {
  return config({
    liveEnabled: true,
    liveNpcEnabled: true,
    spendCapUsd: 10,
    spendLedgerFile: path.join(TMP, `ledger-${Math.random().toString(36).slice(2)}.json`),
    plaudRecordingId: PINNED_ID,
    meralionApiKey: "test-asr-key",
    inworldTtsVoiceId: "test-voice",
    ...over,
  });
}

function npcDeps(over: Partial<Parameters<typeof resolveLiveNpc>[3]> = {}) {
  return {
    audioCache: new InMemoryAudioCache(),
    audioSigner: makeAudioUrlSigner("test-signing-secret", "http://127.0.0.1:8787"),
    secretConfigured: true,
    plaud: null as { source: PlaudSource; converter: AudioConverter } | null,
    ...over,
  };
}

describe("b7 live chain: full turn, offline fakes only", () => {
  it("pinned capture -> hosted ASR -> live text -> live English voice ends partial on the pending Hokkien only", async () => {
    const { source, state: plaudState } = fakePlaudSource({ [PINNED_ID]: pinnedFile() });
    const capture = makePlaudByIdCaptureProvider({ recordingId: PINNED_ID, source, converter: fakeConverter(GOOD_WAV) });
    const { transport, state: asrState } = fakeAsrTransport({ ok: true, status: 200, json: { choices: [{ message: { content: TRANSCRIPT } }] } });
    const asr = makeMeralionAsrProvider({ apiKey: "test-asr-key", transport });
    const { provider, state: npcState } = fakeNpc(BENG_REPLY);
    const tts = fakeTts({ audioUrl: "http://127.0.0.1:8787/audio/deadbeef?expires=1&sig=x" });

    const store = new MemoryStore();
    const deps: PipelineDeps = {
      config: config({ liveEnabled: true }),
      store,
      providers: makeLiveNpcProviders(makeStubProviders(), provider),
      recordedClips: [],
      livePaidCalls: true,
      liveCapture: capture,
      liveAsr: asr,
      liveEnglishTts: tts,
    };
    const session = store.createSession();
    session.scene = 3;
    const turn = store.createTurn(session);
    await runTurn(deps, session, turn);

    const poll = store.turns.get(turn.turnId)!.poll;
    // The REAL transcript, not the fixed approved stand-in, drove the NPC.
    assert.equal(npcState.calls, 1);
    assert.equal(npcState.args[0].playerText, TRANSCRIPT);
    assert.equal(asrState.calls, 1);
    assert.equal(plaudState.getCalls.length, 1);
    assert.equal(plaudState.getCalls[0], PINNED_ID, "fetched by the pinned id");
    assert.equal(poll.status, "partial", "Hokkien audio is pending, never faked => partial");
    assert.deepEqual(poll.missingAudio, ["hokkien"]);
    assert.equal(poll.result?.playerText, TRANSCRIPT);
    const english = poll.result?.lines.find((l) => l.language === "english");
    assert.equal(english?.source, "live");
    assert.equal(english?.audioUrl, "http://127.0.0.1:8787/audio/deadbeef?expires=1&sig=x");
    const hokkien = poll.result?.lines.find((l) => l.language === "hokkien");
    assert.equal(hokkien?.audioUrl, null);
    assert.equal(hokkien?.source, "stub", "an unvoiced placeholder is never labelled live");
  });

  it("handleLiveTurn directly: the capture+ASR legs are all-or-nothing (no capture => fixed approved text)", async () => {
    const { provider, state: npcState } = fakeNpc(BENG_REPLY);
    const store = new MemoryStore();
    const session = store.createSession();
    session.scene = 3;
    const turn = store.createTurn(session);
    await handleLiveTurn(
      { store, providers: makeLiveNpcProviders(makeStubProviders(), provider), recordedClips: [], paidCallsEnabled: true, liveAsr: makeMeralionAsrProvider({ apiKey: "k", transport: fakeAsrTransport({ ok: true, status: 200, json: {} }).transport }) },
      session,
      turn,
    );
    // ASR without capture is inert by design: the approved text stays.
    assert.notEqual(npcState.args[0].playerText, TRANSCRIPT);
    assert.equal(store.turns.get(turn.turnId)!.poll.status, "partial");
  });
});

describe("b7 live chain: stacked gates refuse by NAME, constructing nothing", () => {
  const stubs: Providers = makeStubProviders();

  it("LIVE_ENABLED=false keeps every leg closed", () => {
    const r = resolveLiveNpc(config({ liveEnabled: false, liveNpcEnabled: true }), stubs, paidEnv(), npcDeps());
    assert.equal(r.liveNpcReady, false);
    assert.equal(r.livePaidCalls, false);
    assert.match(r.refusals.join(" | "), /LIVE_ENABLED is false/);
  });

  it("LIVE_NPC default-off refuses naming LIVE_NPC even with the paid gate open", () => {
    const r = resolveLiveNpc(config({ liveEnabled: true, liveNpcEnabled: false }), stubs, paidEnv(), npcDeps());
    assert.equal(r.liveNpcReady, false);
    assert.equal(r.livePaidCalls, false);
    assert.equal(r.providers, stubs);
    assert.match(r.refusals.join(" | "), /LIVE_NPC is not exactly "YES"/);
  });

  it("LIVE_NPC=YES but LIVE_PAID_CALLS missing stays default-closed", () => {
    const r = resolveLiveNpc(liveConfig(), stubs, {}, npcDeps());
    assert.equal(r.liveNpcReady, false);
    assert.match(r.refusals.join(" | "), /LIVE_PAID_CALLS is not exactly "YES"/);
  });

  it("open gates with an unwired Plaud transport NEVER reports ready", () => {
    // This is the shipping production state of this build: plaud:null.
    const r = resolveLiveNpc(liveConfig(), stubs, paidEnv(), npcDeps());
    assert.equal(r.liveNpcReady, false);
    assert.match(r.refusals.join(" | "), /no Plaud Cloud transport is wired in this build/);
    assert.match(r.refusals.join(" | "), /never substituted by a local or newest fallback/);
    assert.equal(r.liveCapture, undefined, "a missing transport yields no capture provider");
    assert.equal(r.livePaidCalls, true, "the NPC text leg itself is built and remains spend-gated");
  });

  it("every missing config element is refused by NAME only (no values)", () => {
    const r = resolveLiveNpc(
      liveConfig({ plaudRecordingId: "", meralionApiKey: "", inworldTtsVoiceId: "" }),
      stubs,
      paidEnv(),
      npcDeps({ secretConfigured: false }),
    );
    const joined = r.refusals.join(" | ");
    assert.match(joined, /PLAUD_RECORDING_ID is not set/);
    assert.match(joined, /MERALION_API_KEY is not set/);
    assert.match(joined, /AUDIO_URL_SECRET is not set/);
    assert.equal(r.liveNpcReady, false);
    assert.equal(r.liveAsr, undefined);
    // STEP 1 (voices): the verified map (jolly->Jason, ahbeng->Mortimer,
    // ahlian->Sarah) now backs the English voice leg, so an EMPTY
    // INWORLD_TTS_VOICE_ID override is no longer a refusal — the leg builds.
    assert.ok(r.liveEnglishTts, "the voice leg builds on the verified map alone");
  });

  it("fully injected legs => liveNpcReady true, with ZERO calls at construction", () => {
    const { source, state: plaudState } = fakePlaudSource({ [PINNED_ID]: pinnedFile() });
    const { transport, state: asrState } = fakeAsrTransport({ ok: true, status: 200, json: {} });
    const r = resolveLiveNpc(liveConfig(), stubs, paidEnv(), {
      ...npcDeps(),
      plaud: { source, converter: fakeConverter(GOOD_WAV) },
      asrTransport: transport,
    });
    assert.equal(r.liveNpcReady, true, r.refusals.join(" | "));
    assert.deepEqual(r.refusals, []);
    assert.ok(r.liveCapture && r.liveAsr && r.liveEnglishTts);
    assert.equal(asrState.calls, 0, "construction performs no call");
    assert.deepEqual(plaudState.getCalls, [], "construction performs no call");
  });
});

describe("b7 pinned Plaud recording behavior", () => {
  it("no PLAUD_RECORDING_ID => refusal naming it", async () => {
    const { source } = fakePlaudSource({});
    const capture = makePlaudByIdCaptureProvider({ recordingId: "", source, converter: fakeConverter(GOOD_WAV) });
    await assert.rejects(
      () => capture.fetchNewest(),
      (e: unknown) => e instanceof StubFailure && e.code === "plaud_unavailable" && /PLAUD_RECORDING_ID is not set/.test(e.message),
    );
  });

  it("pinned id absent in the cloud => no substitution", async () => {
    const { source } = fakePlaudSource({ [PINNED_ID]: null });
    const capture = makePlaudByIdCaptureProvider({ recordingId: PINNED_ID, source, converter: fakeConverter(GOOD_WAV) });
    await assert.rejects(
      () => capture.fetchNewest(),
      (e: unknown) => e instanceof StubFailure && /does not exist \(no substitution/.test(e.message),
    );
  });

  it("expired presigned URL => nothing fetched, nothing substituted", async () => {
    const { source } = fakePlaudSource({ [PINNED_ID]: pinnedFile({ validUntil: new Date(Date.now() - 1000).toISOString() }) });
    const capture = makePlaudByIdCaptureProvider({ recordingId: PINNED_ID, source, converter: fakeConverter(GOOD_WAV) });
    await assert.rejects(
      () => capture.fetchNewest(),
      (e: unknown) => e instanceof StubFailure && e.code === "plaud_unavailable" && /absent or expired/.test(e.message),
    );
  });

  it("the pinned clip arrives as a REAL 16 kHz mono WAV ref", async () => {
    const { source } = fakePlaudSource({ [PINNED_ID]: pinnedFile() });
    const capture = makePlaudByIdCaptureProvider({ recordingId: PINNED_ID, source, converter: fakeConverter(GOOD_WAV) });
    const clip = await capture.fetchNewest();
    assert.ok(clip.clipRef.startsWith("wav:base64:"));
    const bytes = new Uint8Array(Buffer.from(clip.clipRef.slice("wav:base64:".length), "base64"));
    assert.ok(isWav16kMono(bytes));
  });
});

describe("b7 ASR honesty: non-WAV bytes and the spend cap", () => {
  it("converter producing non-WAV bytes (SHA-mismatch analogue): ASR refuses before any transport call", async () => {
    const { transport, state } = fakeAsrTransport({ ok: true, status: 200, json: {} });
    const asr = makeMeralionAsrProvider({ apiKey: "k", transport });
    const fakeWav = new TextEncoder().encode("these are mp3-ish bytes, not a 16 kHz mono WAV");
    const clipRef = `wav:base64:${Buffer.from(fakeWav).toString("base64")}`;
    await assert.rejects(
      () => asr.transcribe(clipRef),
      (e: unknown) => e instanceof StubFailure && e.code === "asr_failed",
    );
    assert.equal(state.calls, 0, "raw bytes are never relabelled and never sent");
  });

  it("B8: the ASR leg is 0-USD — LOCAL free-tier counters stop it, never the money ledger", async () => {
    const { transport, state } = fakeAsrTransport({ ok: true, status: 200, json: { choices: [{ message: { content: TRANSCRIPT } }], usage: { total_tokens: 10 } } });
    const r = resolveLiveNpc(
      liveConfig({ spendCapUsd: 0.01, spendLedgerFile: path.join(TMP, "ledger-asr-free.json") }),
      stubsProbe(),
      paidEnv(),
      npcDeps({ asrTransport: transport }),
    );
    assert.equal(r.livePaidCalls, true);
    const asr = r.liveAsr!;
    const clipRef = `wav:base64:${Buffer.from(GOOD_WAV).toString("base64")}`;
    // 5 calls pass (requestsPerMinute=5); the 6th is refused BEFORE the
    // transport — the counter never retries.
    for (let i = 0; i < 5; i += 1) {
      assert.equal(await asr.transcribe(clipRef), TRANSCRIPT);
    }
    assert.equal(state.calls, 5);
    await assert.rejects(
      () => asr.transcribe(clipRef),
      (e: unknown) => e instanceof StubFailure && e.code === "asr_failed" && /5 req\/min — stopped, no retry/.test(e.message),
    );
    assert.equal(state.calls, 5, "the refused call never reached the transport");
    // Money untouched: ASR is the 0-USD leg, the cap file stayed empty.
    const ledger = JSON.parse(fs.readFileSync(path.join(TMP, "ledger-asr-free.json"), "utf8")) as { spentUsd?: number; entries?: unknown[] };
    const touched = (ledger.spentUsd ?? 0) + (ledger.entries?.length ?? 0);
    assert.equal(touched, 0, "zero ASR spend is booked to the money ledger");
    assert.ok(fs.existsSync(path.join(TMP, "ledger-asr-free.json")), "the ledger is the durable shared file");
  });

  it("B8: a 429 from ASR stops the leg permanently (next call refused pre-transport)", async () => {
    let asrCalls = 0;
    const transport: AsrTransport = async () => {
      asrCalls += 1;
      return asrCalls === 1
        ? { ok: false, status: 429, json: {} }
        : { ok: true, status: 200, json: { choices: [{ message: { content: TRANSCRIPT } }] } };
    };
    const r = resolveLiveNpc(
      liveConfig({ spendLedgerFile: path.join(TMP, "ledger-429.json") }),
      stubsProbe(),
      paidEnv(),
      npcDeps({ asrTransport: transport }),
    );
    const asr = r.liveAsr!;
    const clipRef = `wav:base64:${Buffer.from(GOOD_WAV).toString("base64")}`;
    await assert.rejects(
      () => asr.transcribe(clipRef),
      (e: unknown) => e instanceof StubFailure && e.code === "asr_failed" && /429.*stopped, no retry/.test(e.message),
    );
    // The stop is remembered: even a would-be-OK second call is refused.
    await assert.rejects(
      () => asr.transcribe(clipRef),
      (e: unknown) => e instanceof StubFailure && /meralion stopped/.test(e.message),
    );
    assert.equal(asrCalls, 1, "the stopped leg never reached the transport again");
  });

  it("transport failure surfaces as asr_failed and ends the turn as an error", async () => {
    const capture = makePlaudByIdCaptureProvider({
      recordingId: PINNED_ID,
      source: fakePlaudSource({ [PINNED_ID]: pinnedFile() }).source,
      converter: fakeConverter(GOOD_WAV),
    });
    const failing = fakeAsrTransport(() => {
      throw new Error("connection reset");
    });
    const asr = makeMeralionAsrProvider({ apiKey: "k", transport: failing.transport });
    const { provider, state: npcState } = fakeNpc(BENG_REPLY);
    const store = new MemoryStore();
    const session = store.createSession();
    session.scene = 3;
    const turn = store.createTurn(session);
    await handleLiveTurn(
      { store, providers: makeLiveNpcProviders(makeStubProviders(), provider), recordedClips: [], paidCallsEnabled: true, liveCapture: capture, liveAsr: asr },
      session,
      turn,
    );
    const poll = store.turns.get(turn.turnId)!.poll;
    assert.equal(poll.status, "error");
    assert.equal(poll.error?.code, "asr_failed");
    assert.equal(npcState.calls, 0, "a failed transcript never reaches the paid NPC call");
  });
});

function stubsProbe(): Providers {
  return makeStubProviders();
}

describe("b7 /health liveNpcReady", () => {
  // The file-wide offline thrower would block a localhost probe, so restore
  // the real fetch strictly inside these two tests.
  async function healthBody(liveNpcReady: boolean | undefined): Promise<Record<string, unknown>> {
    (globalThis as { fetch: unknown }).fetch = realFetch;
    try {
      const app = createApp({ config: config(), liveNpcReady });
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const res = await realFetch(`http://127.0.0.1:${port}/health`);
      const body = (await res.json()) as Record<string, unknown>;
      server.close();
      return body;
    } finally {
      (globalThis as { fetch: unknown }).fetch = offlineThrower;
    }
  }

  it("reports liveNpcReady false by default (gate closed or partial)", async () => {
    const body = await healthBody(undefined);
    assert.equal(body.ok, true);
    assert.equal(body.liveNpcReady, false);
    assert.equal(body.plaudReady, false, "the B0 statement stands: the cloud Plaud route is unwired");
  });

  it("reports liveNpcReady true only when the resolved live set says so", async () => {
    const body = await healthBody(true);
    assert.equal(body.liveNpcReady, true);
    assert.equal(body.plaudReady, true, "a fully gated, transport-backed chain is the ONLY path to true");
  });
});
