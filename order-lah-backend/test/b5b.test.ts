// OFFLINE proof of B5b: the plumbing B5 left open.
//
//  A  signed, short-lived audio delivery (src/audioRoute.ts)
//  B  the GPU attempt built from config behind BOTH gates and consumed by the
//     REAL pipeline (src/server.ts + src/pipeline.ts + src/liveTurn.ts)
//  C  the real HTTP adapters (src/nosana/http.ts) driven by a FAKE invoker
//  D  the durable GPU job ledger (src/nosana/lifecycle.ts)
//  E  the removed double casts in src/hokkienTtsFlow.ts, behavior unchanged
//
// NOTHING here reaches the network: every GPU request goes through an
// injected fake invoker, and the only HTTP the audio-route tests perform is to
// an ephemeral 127.0.0.1 port serving this app — the same sanctioned pattern
// as test/http.test.ts. No production server is started, no key is read, no
// live call is made, so Nosana behaviour, real Hokkien audio and latency all
// stay UNVERIFIED. worker/server.py is never run.

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import { cacheAudioKey, InMemoryAudioCache } from "../src/audioCache";
import {
  AUDIO_URL_SECRET_ENV,
  AUDIO_URL_TTL_SECONDS,
  audioSignature,
  audioUrlSecretFrom,
  checkAudioUrl,
  clipAudioId,
  makeAudioUrlSigner,
  makeCacheAudioSource,
  makeClipAudioSource,
  makeCompositeAudioSource,
  sniffAudioContentType,
  type AudioBytesSource,
  type AudioUrlSigner,
} from "../src/audioRoute";
import { loadConfig, type Config } from "../src/config";
import { APPROVED_STUB_LINES, HOKKIEN_PLACEHOLDER, type RecordedEnglishClip } from "../src/fixtures";
import {
  HOKKIEN_TTS_MODEL,
  HOKKIEN_VOICE_ID,
  UnreachableLiveHokkienSynth,
  makeFakeHokkienSynth,
  synthesizeHokkienAudio,
} from "../src/hokkienTtsFlow";
import { makeLiveNpcProviders, type LiveGpuVoiceAttempt, type LiveGpuVoiceResult } from "../src/liveTurn";
import { runTurn, type PipelineDeps } from "../src/pipeline";
import { makeStubProviders, type NpcTextProvider } from "../src/providers";
import { createApp, resolveGpuAttempt, type AppDeps } from "../src/server";
import { InMemoryFakeSpend, PreDispatchError } from "../src/spend";
import { FileSpendStore } from "../src/fileSpend";
import { MemoryStore } from "../src/store";
import type { Line, LineLanguage, NpcReply, TurnPollResponse, TurnResult } from "../src/types";
import type { CreateDeploymentBody, DeploymentSummary, FindQuery, NosanaApi } from "../src/nosana/api";
import { GpuVoiceFailure, acceptGpuAudio, serveGpuAudio, validateWav, type WorkerTransport } from "../src/nosana/client";
import { loadNosanaGate, type NosanaGate } from "../src/nosana/config";
import {
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_NOSANA_API_BASE,
  GpuCallTimeout,
  createNosanaApi,
  createWorkerTransport,
  makeFetchInvoker,
  mapDeploymentStatus,
  type HttpRequestOptions,
  type HttpResponseLike,
  type HttpInvoker,
} from "../src/nosana/http";
import {
  initializeGpuLedger,
  makeGpuLifecycle,
  readGpuStateFile,
  startupGpuState,
  writeGpuStateFile,
  type GpuRunState,
} from "../src/nosana/lifecycle";

// ---------------------------------------------------------------- fixtures --

const API_KEY = "sk-nosana-test-9f2c41";
const WORKER_TOKEN = "wTok-test-7b3c88";
const SECRET = "audio-url-secret-for-tests";
const TOKEN = "test-app-token";
const APPROVED_HOKKIEN = "Kopi O kosong, satu tiau.";
const GPU_BASE = "https://127.0.0.1:8443";
const WORKER_ENDPOINT = "http://127.0.0.1:8000";
// Schemes assembled from parts so this file never holds a remote URL literal.
const INSECURE_SCHEME = "http" + "://";
const SECURE_SCHEME = "https" + "://";
const NOW = 1_700_000_000_000;
const CLIP_FOR_LIVE = "live-clip.wav";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "orderlah-b5b-"));
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const EMPTY_ENV: NodeJS.ProcessEnv = {};

function testConfig(over: Partial<Config> = {}): Config {
  return { ...loadConfig(EMPTY_ENV), appToken: TOKEN, stubStepMs: 0, ...over };
}

/** JSON bodies read without a type assertion: shape-checked, then narrowed. */
function jsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    assert.fail(`expected a JSON object body, got ${typeof value}`);
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) out[key] = entry;
  return out;
}

function strField(rec: Record<string, unknown>, key: string): string {
  const found = rec[key];
  if (typeof found !== "string") assert.fail(`${key} is not a string in the response body`);
  return found;
}

function wav(samples: number[], sampleRate = 24_000): Uint8Array {
  const data = new Uint8Array(samples.length * 2);
  const dv = new DataView(data.buffer);
  for (let i = 0; i < samples.length; i += 1) dv.setInt16(i * 2, Math.round(samples[i]), true);
  const head = new Uint8Array(44);
  const hv = new DataView(head.buffer);
  const put = (s: string, off: number) => {
    for (let i = 0; i < s.length; i += 1) head[off + i] = s.charCodeAt(i);
  };
  put("RIFF", 0);
  hv.setUint32(4, 36 + data.length, true);
  put("WAVE", 8);
  put("fmt ", 12);
  hv.setUint32(16, 16, true);
  hv.setUint16(20, 1, true);
  hv.setUint16(22, 1, true);
  hv.setUint32(24, sampleRate, true);
  hv.setUint32(28, sampleRate * 2, true);
  hv.setUint16(32, 2, true);
  hv.setUint16(34, 16, true);
  put("data", 36);
  hv.setUint32(40, data.length, true);
  const out = new Uint8Array(head.length + data.length);
  out.set(head, 0);
  out.set(data, head.length);
  return out;
}

const SPEECH = Array.from({ length: 4_800 }, (_, i) => 9_000 * Math.sin(i / 7));
const SPEECH_BYTES = wav(SPEECH);

function expectCode(code: string, fn: () => unknown): GpuVoiceFailure {
  try {
    fn();
  } catch (e) {
    if (!(e instanceof GpuVoiceFailure)) assert.fail(`expected GpuVoiceFailure, got ${String(e)}`);
    assert.equal(e.code, code);
    return e;
  }
  assert.fail(`expected failure ${code} — none was raised`);
}

async function expectCodeAsync(code: string, fn: () => Promise<unknown>): Promise<GpuVoiceFailure> {
  try {
    await fn();
  } catch (e) {
    if (!(e instanceof GpuVoiceFailure)) assert.fail(`expected GpuVoiceFailure, got ${String(e)}`);
    assert.equal(e.code, code);
    return e;
  }
  assert.fail(`expected failure ${code} — none was raised`);
}

function captureLogs<T>(fn: () => Promise<T>): Promise<{ out: T; lines: string[] }> {
  const lines: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  const sink = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  console.log = sink;
  console.error = sink;
  const restore = () => {
    console.log = origLog;
    console.error = origError;
  };
  return fn().then(
    (out) => {
      restore();
      return { out, lines };
    },
    (e: unknown) => {
      restore();
      throw e;
    },
  );
}

function pollOf(store: MemoryStore, turnId: string): TurnPollResponse {
  const found = store.turns.get(turnId);
  if (found === undefined) assert.fail("the turn record is gone from the store");
  return found.poll;
}

function resultOf(poll: TurnPollResponse): TurnResult {
  const found = poll.result;
  if (found === undefined) assert.fail("the terminal poll carries no result");
  return found;
}

function firstLine(poll: TurnPollResponse, language: LineLanguage): Line {
  const found = resultOf(poll).lines.find((l) => l.language === language);
  if (found === undefined) assert.fail(`no ${language} line in the result`);
  return found;
}

// ---- fake invoker (the only HTTP the GPU path sees in this file) ---------

interface FakeHttp {
  invoke: HttpInvoker;
  calls: Array<{ url: string; options: HttpRequestOptions }>;
}

function copyBytes(src: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(src.byteLength);
  const view = new Uint8Array(out);
  for (let i = 0; i < src.byteLength; i += 1) view[i] = src[i];
  return out;
}

function httpRes(status: number, body?: unknown, raw?: Uint8Array): HttpResponseLike {
  const payload = raw ?? new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body ?? {}));
  const text = () => new TextDecoder().decode(payload);
  return {
    status,
    json: async () => JSON.parse(text()),
    text: async () => text(),
    arrayBuffer: async () => copyBytes(payload),
  };
}

function makeInvoker(handle: (url: string, options: HttpRequestOptions) => HttpResponseLike | Promise<HttpResponseLike>): FakeHttp {
  const calls: Array<{ url: string; options: HttpRequestOptions }> = [];
  const invoke: HttpInvoker = async (url, options) => {
    calls.push({ url, options });
    return handle(url, options);
  };
  return { invoke, calls };
}

function unscripted(url: string, options: HttpRequestOptions): HttpResponseLike {
  return httpRes(500, { error: `unscripted request ${options.method} ${url}` });
}

/** A healthy, complete GPU run: control plane under /api, worker on its own
 * endpoint, real WAV bytes back. */
function healthyHttp(): FakeHttp {
  return makeInvoker((url, options) => {
    if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
    if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-http-1" });
    if (url.startsWith(`${GPU_BASE}/api/deployments?`)) return httpRes(200, { deployments: [], pagination: { page: 1 } });
    if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "2026-11-27T00:00:00.000Z" });
    if (url.startsWith(`${GPU_BASE}/api/deployments/`)) return httpRes(200, { id: "dep-http-1", status: "RUNNING", url: WORKER_ENDPOINT });
    if (url.endsWith("/api/credits/balance")) return httpRes(200, { assignedCredits: 10, reservedCredits: 0, settledCredits: 1 });
    if (url === `${WORKER_ENDPOINT}/ready`) return httpRes(200, { ok: true });
    if (url === `${WORKER_ENDPOINT}/tts`) return httpRes(200, undefined, SPEECH_BYTES);
    return unscripted(url, options);
  });
}

// Every GPU construction gets its own ledger + state file, so no test can be
// blocked by another one's pending reservation (order-independent suite).
let fileSeq = 0;
function uniqueFile(name: string): string {
  fileSeq += 1;
  return path.join(TMP, `${name}-${String(fileSeq)}.json`);
}

function gpuEnv(over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const merged: Record<string, string | undefined> = {
    NOSANA_PAID_CALLS: "YES",
    NOSANA_API_KEY: API_KEY,
    NOSANA_API_BASE: GPU_BASE,
    NOSANA_MARKET: "test-market",
    NOSANA_JOB_NAME: "orderlah-hokkien-test",
    NOSANA_WORKER_TOKEN: WORKER_TOKEN,
    NOSANA_RATE_PER_HOUR_USD: "0.073",
    NOSANA_HOLD_USD: "0.05",
    NOSANA_FEE_USD: "0.01",
    NOSANA_MAX_RUN_MINUTES: "3",
    NOSANA_SPEND_CAP_USD: "5",
    NOSANA_SPEND_LEDGER_FILE: uniqueFile("gpu-ledger"),
    NOSANA_JOB_STATE_FILE: uniqueFile("gpu-state"),
    AUDIO_URL_SECRET: SECRET,
    ...over,
  };
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) delete merged[key];
  }
  return merged;
}

function signerOf(env: NodeJS.ProcessEnv, base = ""): AudioUrlSigner {
  return makeAudioUrlSigner(audioUrlSecretFrom(env), base);
}

function buildAttempt(env: NodeJS.ProcessEnv, http: FakeHttp, cache = new InMemoryAudioCache()) {
  return resolveGpuAttempt(env, {
    npcLiveOpen: true,
    audioCache: cache,
    audioSigner: signerOf(env),
    invoke: http.invoke,
  });
}

// The listing is an OPTIONAL capability on the interface; proving the real
// adapter exposes it is part of B5b C, so a missing one fails the test.
function listingOf(api: NosanaApi): (query: FindQuery) => Promise<DeploymentSummary[]> {
  const finder = api.findDeployments;
  if (finder === undefined) assert.fail("the real adapter must expose the idempotency-key listing");
  return finder;
}

function openGate(): NosanaGate {  const gate = loadNosanaGate(gpuEnv());
  if (!gate.open || gate.params === null) throw new Error(`the GPU gate must be open for this test: ${gate.refusals.join("; ")}`);
  return gate;
}

function createBody(): CreateDeploymentBody {
  return {
    idempotency_key: "orderlah-b5-test-key",
    name: "orderlah-hokkien-test",
    market: "test-market",
    replicas: 1,
    timeout: 60,
    strategy: "SIMPLE",
    autostart: true,
    job_definition: {
      version: "0.1",
      type: "container",
      meta: { trigger: "api" },
      ops: [
        {
          id: "app",
          type: "container/run",
          args: { image: "docker.io/pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime", gpu: true, expose: 8000, env: { TTS_TOKEN: WORKER_TOKEN, HF_HOME: "/tmp/hf" }, cmd: ["bash", "-c", "echo only a test body"] },
        },
      ],
    },
  };
}

/** An NPC provider that always answers with one approved English line. */
function npcAnswering(english: string, speaker: "ahbeng" = "ahbeng"): NpcTextProvider {
  const reply: NpcReply = { speaker, english, emotion: "angry" };
  return { async reply() { return reply; } };
}

// ==========================================================================
describe("b5b A: signed link issuance (pure)", () => {
  const ID = "a".repeat(64);

  it("the TTL is ten minutes and only the env var NAME is exported", () => {
    assert.equal(AUDIO_URL_TTL_SECONDS, 600);
    assert.equal(AUDIO_URL_SECRET_ENV, "AUDIO_URL_SECRET");
  });

  it("sign issues /audio/<64hex>?expires=<now+600>&sig=<hmac>", () => {
    const url = makeAudioUrlSigner(SECRET, "", { now: () => NOW }).sign(ID);
    if (url === null) assert.fail("a configured signer must issue a link");
    assert.match(url, new RegExp(`^/audio/${ID}\\?expires=\\d+&sig=[0-9a-f]{64}$`));
    const expires = Number(url.slice(url.indexOf("expires=") + 8, url.indexOf("&sig=")));
    assert.equal(expires, Math.floor(NOW / 1000) + AUDIO_URL_TTL_SECONDS);
    assert.equal(url.slice(url.indexOf("&sig=") + 5), audioSignature(ID, expires, SECRET));
  });

  it("a public base is prefixed without doubling the slash", () => {
    const url = makeAudioUrlSigner(SECRET, "http://127.0.0.1:8081/", { now: () => NOW }).sign(ID);
    if (url === null) assert.fail("a configured signer must issue a link");
    assert.ok(url.startsWith(`${INSECURE_SCHEME}127.0.0.1:8081/audio/`));
    assert.ok(!url.includes("//audio"));
  });

  it("no secret, or an id that is not a cache key, issues nothing", () => {
    assert.equal(makeAudioUrlSigner("", "", { now: () => NOW }).sign(ID), null);
    const signer = makeAudioUrlSigner(SECRET, "", { now: () => NOW });
    for (const bad of ["", "short", `${"a".repeat(63)}z`, `${"a".repeat(64)}/../x`, "B".repeat(64)]) {
      assert.equal(signer.sign(bad), null, `must refuse id ${bad}`);
    }
  });

  it("checkAudioUrl accepts its own signature and rejects a tampered one", () => {
    const expires = Math.floor(NOW / 1000) + AUDIO_URL_TTL_SECONDS;
    const sig = audioSignature(ID, expires, SECRET);
    assert.equal(checkAudioUrl(ID, String(expires), sig, SECRET, NOW), "ok");
    assert.equal(checkAudioUrl(ID, String(expires), audioSignature(ID, expires, "other-key"), SECRET, NOW), "bad_signature");
    assert.equal(checkAudioUrl("b".repeat(64), String(expires), sig, SECRET, NOW), "bad_signature", "the id is inside the signed payload");
    assert.equal(checkAudioUrl(ID, String(expires + 1), sig, SECRET, NOW), "bad_signature", "the expiry is inside the signed payload");
  });

  it("expired links are reported as expired, not merely invalid", () => {
    const expires = Math.floor(NOW / 1000) + AUDIO_URL_TTL_SECONDS;
    const sig = audioSignature(ID, expires, SECRET);
    assert.equal(checkAudioUrl(ID, String(expires), sig, SECRET, NOW + (AUDIO_URL_TTL_SECONDS + 1) * 1000), "expired");
    assert.equal(checkAudioUrl(ID, String(expires), sig, SECRET, NOW), "ok", "the same link is valid before its expiry");
  });

  it("malformed parameters and a missing secret never reach the comparison", () => {
    const expires = String(Math.floor(NOW / 1000) + 600);
    const sig = audioSignature(ID, Number(expires), SECRET);
    assert.equal(checkAudioUrl(ID, null, sig, SECRET, NOW), "malformed");
    assert.equal(checkAudioUrl(ID, expires, null, SECRET, NOW), "malformed");
    assert.equal(checkAudioUrl(ID, expires, "zz".repeat(32), SECRET, NOW), "malformed", "the sig must be hex");
    assert.equal(checkAudioUrl(ID, "-5", sig, SECRET, NOW), "malformed", "the expiry must be a positive integer");
    assert.equal(checkAudioUrl(ID, "1e9", sig, SECRET, NOW), "malformed");
    assert.equal(checkAudioUrl(ID, expires, sig, "", NOW), "malformed", "with no secret nothing validates");
    assert.equal(checkAudioUrl("not-an-id", expires, sig, SECRET, NOW), "malformed");
  });

  it("the clip id is a content-free digest: 64 hex, stable, never the file name", () => {
    const id = clipAudioId("beng-empty-cup.m4a");
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.equal(id, clipAudioId("beng-empty-cup.m4a"));
    assert.notEqual(id, clipAudioId("other.m4a"));
    assert.ok(!id.includes("beng"));
  });

  it("content type comes from the payload's own magic bytes", () => {
    assert.equal(sniffAudioContentType(SPEECH_BYTES), "audio/wav");
    const letters = (s: string): number[] => Array.from(s).map((c) => c.charCodeAt(0));
    assert.equal(sniffAudioContentType(new Uint8Array([...letters("OggS"), 0, 0, 0, 0])), "audio/ogg");
    assert.equal(sniffAudioContentType(new Uint8Array([0, 0, 0, 28, ...letters("ftyp"), 0, 0, 0, 0, 0, 0])), "audio/mp4");
    assert.equal(sniffAudioContentType(new Uint8Array([...letters("ID3"), 4, 0, 0])), "audio/mpeg");
    assert.equal(sniffAudioContentType(new Uint8Array([0xff, 0xfb, 0x90, 0x00])), "audio/mpeg");
    assert.equal(sniffAudioContentType(new Uint8Array([1, 2, 3, 4])), null, "unrecognized bytes get no audio type");
  });

  it("the cache source reads the LIVE namespace only — stub fixture bytes stay unreachable", async () => {
    const cache = new InMemoryAudioCache();
    const key = cacheAudioKey("some text", "voice", "model");
    await cache.put(key, SPEECH_BYTES, "stub");
    const source = makeCacheAudioSource(cache);
    assert.equal(await source.lookup(key), null, "stub-labelled bytes must never be served as live audio");
    await cache.put(key, SPEECH_BYTES, "live");
    const blob = await source.lookup(key);
    if (blob === null) assert.fail("live-namespace bytes must be readable");
    assert.equal(blob.contentType, "audio/wav");
    assert.equal(blob.bytes.byteLength, 44 + SPEECH.length * 2);
    assert.equal(cache.reads.stub, 0, "the live audio route never queries the stub namespace at all");
    assert.ok(cache.reads.live >= 2, "every lookup asks the live namespace");
    assert.equal(await source.lookup("f".repeat(63) + "z"), null, "an id that is not a cache key is refused");
  });

  it("the clip source reads only names that stay inside the served dir", async () => {
    fs.writeFileSync(path.join(TMP, "clip-a.wav"), SPEECH_BYTES);
    const clips: RecordedEnglishClip[] = [
      { speaker: "ahbeng", english: "x", fileName: "clip-a.wav", audioUrl: "/audio/clip-a.wav" },
      { speaker: "ahbeng", english: "y", fileName: "../outside.wav", audioUrl: "/audio/outside.wav" },
      { speaker: "ahbeng", english: "z", fileName: "missing.wav", audioUrl: "/audio/missing.wav" },
    ];
    const source = makeClipAudioSource(clips, TMP);
    const found = await source.lookup(clipAudioId("clip-a.wav"));
    if (found === null) assert.fail("the mapped clip file must be readable");
    assert.equal(found.contentType, "audio/wav");
    assert.equal(await source.lookup(clipAudioId("../outside.wav")), null, "a name that could escape the dir is refused");
    assert.equal(await source.lookup(clipAudioId("missing.wav")), null, "a mapped clip whose file is gone yields nothing");
    assert.equal(await source.lookup("e".repeat(64)), null, "an unmapped id yields nothing");
  });

  it("the composite source asks each backing in order and stops at the first hit", async () => {
    const asked: string[] = [];
    const spy = (name: string, inner: AudioBytesSource): AudioBytesSource => ({
      async lookup(id) {
        asked.push(name);
        return inner.lookup(id);
      },
    });
    const cache = new InMemoryAudioCache();
    const key = cacheAudioKey("t", "v", "m");
    await cache.put(key, SPEECH_BYTES, "live");
    const real = makeCacheAudioSource(cache);
    const empty: AudioBytesSource = { async lookup() { return null; } };
    assert.notEqual(await makeCompositeAudioSource([spy("first", empty), spy("second", real)]).lookup(key), null);
    assert.deepEqual(asked, ["first", "second"]);
    asked.length = 0;
    assert.notEqual(await makeCompositeAudioSource([spy("first", real), spy("second", real)]).lookup(key), null);
    assert.deepEqual(asked, ["first"], "a hit must not query the later sources");
  });
});

// ==========================================================================
describe("b5b A: GET /audio/:id over the wire", () => {
  let server: Server | undefined;

  async function against<T>(deps: AppDeps, fn: (base: string) => Promise<T>): Promise<T> {
    const app = createApp(deps);
    const srv = app.listen(0, "127.0.0.1");
    server = srv;
    await new Promise((r) => srv.once("listening", r));
    const addr = srv.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    try {
      return await fn(`${INSECURE_SCHEME}127.0.0.1:${String(port)}`);
    } finally {
      srv.close();
      server = undefined;
    }
  }

  after(() => {
    if (server) server.close();
  });

  // The route validates expiry against the REAL clock, so the links below are
  // built from the current time, not from the fixed NOW the pure tests use.
  const NOW = Date.now();
  const HK_KEY = cacheAudioKey("hokkien line", HOKKIEN_VOICE_ID, HOKKIEN_TTS_MODEL);
  const CLIP_FILE = "approved-clip.wav";
  const clips: RecordedEnglishClip[] = [
    { speaker: "ahbeng", english: APPROVED_STUB_LINES.bengEmptyCup, fileName: CLIP_FILE, audioUrl: `/audio/${CLIP_FILE}` },
  ];

  function servedDeps(over: Partial<AppDeps> = {}): AppDeps {
    const cache = new InMemoryAudioCache();
    void cache.put(HK_KEY, SPEECH_BYTES, "live");
    fs.writeFileSync(path.join(TMP, CLIP_FILE), SPEECH_BYTES);
    return {
      config: testConfig(),
      store: new MemoryStore(),
      providers: makeStubProviders(),
      recordedClips: clips,
      audioUrlSecret: SECRET,
      audioCache: cache,
      audioSource: makeCompositeAudioSource([makeClipAudioSource(clips, TMP), makeCacheAudioSource(cache)]),
      ...over,
    };
  }

  function linkFor(id: string, opts: { expires?: number; sig?: string } = {}): string {
    const expires = opts.expires ?? Math.floor(NOW / 1000) + AUDIO_URL_TTL_SECONDS;
    const sig = opts.sig ?? audioSignature(id, expires, SECRET);
    return `/audio/${id}?expires=${String(expires)}&sig=${sig}`;
  }

  it("a valid signed link serves the bytes to a plain GET — no header, no token", async () => {
    await against(servedDeps(), async (base) => {
      // Deliberately no Authorization header: any player can fetch the link.
      const res = await fetch(`${base}${linkFor(HK_KEY)}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "audio/wav");
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.headers.get("content-length"), String(44 + SPEECH.length * 2));
      const body = new Uint8Array(await res.arrayBuffer());
      assert.equal(validateWav(body).dataBytes, SPEECH.length * 2);
    });
  });

  it("an approved recorded clip is served the same way, by its own signed id", async () => {
    const id = clipAudioId(CLIP_FILE);
    await against(servedDeps(), async (base) => {
      const res = await fetch(`${base}${linkFor(id)}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "audio/wav");
    });
  });

  it("a tampered signature is 403 and the body never names a secret", async () => {
    await against(servedDeps(), async (base) => {
      const res = await fetch(`${base}${linkFor(HK_KEY, { sig: "0".repeat(64) })}`);
      assert.equal(res.status, 403);
      const text = await res.text();
      assert.match(text, /audio_url_invalid/);
      assert.ok(!text.includes(SECRET));
      assert.ok(!text.includes(API_KEY));
      assert.ok(!text.includes("Bearer"));
    });
  });

  it("a signature made for a different id is refused before any bytes are read", async () => {
    const other = "c".repeat(64);
    await against(servedDeps(), async (base) => {
      const res = await fetch(`${base}${linkFor(other, { sig: audioSignature(HK_KEY, Math.floor(NOW / 1000) + 600, SECRET) })}`);
      assert.equal(res.status, 403);
    });
  });

  it("an expired but correctly signed link is 403 audio_url_expired", async () => {
    await against(servedDeps(), async (base) => {
      const res = await fetch(`${base}${linkFor(HK_KEY, { expires: Math.floor(NOW / 1000) - 10 })}`);
      assert.equal(res.status, 403);
      assert.match(await res.text(), /audio_url_expired/);
    });
  });

  it("a correctly signed link for an unknown id is 404, never a 200 with nothing", async () => {
    await against(servedDeps(), async (base) => {
      const res = await fetch(`${base}${linkFor("f".repeat(64))}`);
      assert.equal(res.status, 404);
      assert.match(await res.text(), /not_found/);
    });
  });

  it("without AUDIO_URL_SECRET the route refuses and the signer issues nothing", async () => {
    await against(servedDeps({ audioUrlSecret: "" }), async (base) => {
      const res = await fetch(`${base}${linkFor(HK_KEY)}`);
      assert.equal(res.status, 403, "a signed-looking link without the key is refused, not served");
      const text = await res.text();
      assert.match(text, /audio_url_unavailable/);
      assert.match(text, new RegExp(AUDIO_URL_SECRET_ENV), "the refusal names the variable, never a value");
      assert.ok(!text.includes(SECRET));
    });
    assert.equal(makeAudioUrlSigner("", "", { now: () => NOW }).sign(HK_KEY), null);
  });

  it("non-cache-key ids keep their pre-B5b static/mock behavior untouched", async () => {
    await against(servedDeps(), async (base) => {
      const res = await fetch(`${base}/audio/nonexistent-clip.wav`);
      assert.equal(res.status, 404, "the static route still answers these");
      assert.ok(!(await res.text()).includes("audio_url"), "the signed route never claims them");
    });
  });

  it("stub-namespace bytes cannot be fetched even with a perfect signature", async () => {
    const cache = new InMemoryAudioCache();
    const key = cacheAudioKey("fixture line", "voice", "model");
    await cache.put(key, SPEECH_BYTES, "stub");
    await against(servedDeps({ audioSource: makeCacheAudioSource(cache) }), async (base) => {
      const res = await fetch(`${base}${linkFor(key)}`);
      assert.equal(res.status, 404, "labelled stub bytes are never served through the live audio route");
    });
  });

  it("with no secret configured, a stub turn's JSON carries no signed link at all", async () => {
    await against(servedDeps({ audioUrlSecret: "" }), async (base) => {
      const created = await fetch(`${base}/sessions`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(created.status, 201);
      const sessionId = strField(jsonRecord(await created.json()), "sessionId");
      const turnRes = await fetch(`${base}/sessions/${sessionId}/turns`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ source: "plaud" }),
      });
      assert.equal(turnRes.status, 202);
      const turnId = strField(jsonRecord(await turnRes.json()), "turnId");
      let terminal = "";
      for (let i = 0; i < 200; i += 1) {
        const pollRes = await fetch(`${base}/sessions/${sessionId}/turns/${turnId}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        const body = jsonRecord(await pollRes.json());
        terminal = strField(body, "status");
        if (terminal === "done" || terminal === "partial" || terminal === "error") break;
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(terminal, "done", "the stub pipeline is unaffected by the audio route's secret state");
      const last = await fetch(`${base}/sessions/${sessionId}/turns/${turnId}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      const text = await last.text();
      assert.ok(!text.includes("&sig="), "no credential-bearing link appears when no secret is configured");
      assert.ok(!text.includes("/audio/"), "stub lines claim no served audio whatsoever");
      assert.match(text, /"source":"stub"/);
    });
  });
});

// ==========================================================================
describe("b5b B: the GPU attempt is built from config behind BOTH gates", () => {
  it("the NPC gate alone never constructs a GPU attempt", () => {
    const env = gpuEnv();
    const out = resolveGpuAttempt(env, { npcLiveOpen: false, audioCache: new InMemoryAudioCache(), audioSigner: signerOf(env) });
    assert.equal(out.hokkienVoice, null);
    assert.match(out.refusals.join(" | "), /NPC live gate is closed/);
    assert.match(out.refusals.join(" | "), /LIVE_PAID_CALLS/);
  });

  it("NOSANA_PAID_CALLS must be exactly YES", () => {
    const signer = signerOf(gpuEnv());
    for (const v of [undefined, "", "yes", "True", "1", "YES "]) {
      const out = resolveGpuAttempt(gpuEnv({ NOSANA_PAID_CALLS: v }), {
        npcLiveOpen: true,
        audioCache: new InMemoryAudioCache(),
        audioSigner: signer,
      });
      assert.equal(out.hokkienVoice, null, `${JSON.stringify(v)} must not open the GPU path`);
      assert.match(out.refusals.join(" | "), /NOSANA_PAID_CALLS is not exactly "YES"/);
    }
  });

  it("every required element is named, by NAME, when it is missing", () => {
    const signer = signerOf(gpuEnv());
    for (const key of [
      "NOSANA_API_KEY",
      "NOSANA_MARKET",
      "NOSANA_JOB_NAME",
      "NOSANA_WORKER_TOKEN",
      "NOSANA_RATE_PER_HOUR_USD",
      "NOSANA_HOLD_USD",
      "NOSANA_FEE_USD",
      "NOSANA_MAX_RUN_MINUTES",
      "NOSANA_SPEND_CAP_USD",
      "NOSANA_SPEND_LEDGER_FILE",
      "NOSANA_JOB_STATE_FILE",
      AUDIO_URL_SECRET_ENV,
    ]) {
      const out = resolveGpuAttempt(gpuEnv({ [key]: undefined }), {
        npcLiveOpen: true,
        audioCache: new InMemoryAudioCache(),
        audioSigner: signer,
      });
      assert.equal(out.hokkienVoice, null, `${key} missing must construct nothing`);
      assert.match(out.refusals.join(" | "), new RegExp(key), `${key} must appear in the refusal`);
    }
  });

  it("a closed GPU config never opens the NPC gate and a refusal carries no secret value", () => {
    const out = resolveGpuAttempt(gpuEnv({ NOSANA_JOB_NAME: undefined }), {
      npcLiveOpen: true,
      audioCache: new InMemoryAudioCache(),
      audioSigner: signerOf(gpuEnv()),
    });
    const joined = out.refusals.join(" | ");
    assert.ok(!joined.includes(API_KEY) && !joined.includes(WORKER_TOKEN) && !joined.includes(SECRET));
    assert.equal(out.hokkienVoice, null);
    // And symmetrically: the GPU opt-in says nothing about the NPC providers.
    const stubs = makeStubProviders();
    assert.equal(makeLiveNpcProviders(stubs, npcAnswering("x")) === undefined, false, "the live provider helper is exercised by liveTurn, not here");
  });

  it("a missing audio secret closes the GPU path: no paid run could ever be served", () => {
    const out = resolveGpuAttempt(gpuEnv({ AUDIO_URL_SECRET: undefined }), {
      npcLiveOpen: true,
      audioCache: new InMemoryAudioCache(),
      audioSigner: makeAudioUrlSigner("", ""),
    });
    assert.equal(out.hokkienVoice, null);
    assert.match(out.refusals.join(" | "), new RegExp(AUDIO_URL_SECRET_ENV));
  });

  it("a missing job-state file closes the GPU path: memory-only state is not restart-safe", () => {
    const out = resolveGpuAttempt(gpuEnv({ NOSANA_JOB_STATE_FILE: undefined }), {
      npcLiveOpen: true,
      audioCache: new InMemoryAudioCache(),
      audioSigner: signerOf(gpuEnv()),
    });
    assert.equal(out.hokkienVoice, null);
    assert.match(out.refusals.join(" | "), /NOSANA_JOB_STATE_FILE/);
  });

  it("with both gates open the attempt is built, on the verified default host", () => {
    const stateFile = path.join(TMP, "default-host-state.json");
    const env = gpuEnv({ NOSANA_API_BASE: undefined, NOSANA_JOB_STATE_FILE: stateFile });
    // B5c: an established ledger, not merely a configured path, is what makes
    // a paid start possible.
    initializeGpuLedger(stateFile);
    const gate = loadNosanaGate({ ...env, NOSANA_API_BASE: env.NOSANA_API_BASE ?? DEFAULT_NOSANA_API_BASE });
    assert.equal(gate.open, true, "the verified default API base satisfies the host check");
    assert.equal(gate.params?.apiBase, DEFAULT_NOSANA_API_BASE);
    assert.equal(DEFAULT_NOSANA_API_BASE, `${SECURE_SCHEME}api.nosana.com`);
    const out = buildAttempt(env, healthyHttp());
    assert.notEqual(out.hokkienVoice, null, "a complete config builds the attempt");
    assert.deepEqual(out.refusals, []);
    assert.equal(out.startupBlocker, null);
  });

  it("construction itself dispatches nothing and writes nothing", () => {
    const stateFile = path.join(TMP, "construct-only-state.json");
    const http = healthyHttp();
    const out = buildAttempt(gpuEnv({ NOSANA_JOB_STATE_FILE: stateFile }), http);
    assert.notEqual(out.hokkienVoice, null);
    assert.equal(http.calls.length, 0, "no GPU request may leave construction");
    assert.equal(fs.existsSync(stateFile), false, "no job ledger is written until a job moves");
  });

  it("the REAL pipeline with a closed GPU gate: zero provider calls, zero spend, partial", async () => {
    const stubs = makeStubProviders();
    const store = new MemoryStore();
    const session = store.createSession();
    session.scene = 3; // English live NPC scene; Jolly scenes fail closed
    const turn = store.createTurn(session);
    const deps: PipelineDeps = {
      config: testConfig({ liveEnabled: true }),
      store,
      providers: makeLiveNpcProviders(stubs, npcAnswering(APPROVED_STUB_LINES.bengEmptyCup)),
      recordedClips: [],
      livePaidCalls: true,
    };
    const { lines } = await captureLogs(() => runTurn(deps, session, turn));
    const poll = pollOf(store, turn.turnId);
    assert.equal(poll.status, "partial");
    assert.deepEqual(poll.missingAudio, ["english", "hokkien"]);
    assert.equal(stubs.calls.npc, 0, "the live branch runs the injected live NPC, never stub NPC");
    assert.equal(stubs.calls.englishTts, 0, "the live branch never runs stub English TTS");
    assert.equal(stubs.calls.hokkienTts, 0, "the live branch never runs stub Hokkien TTS and never fakes hokkien audio");
    assert.match(lines.join("\n"), /reason=gpu_gate_closed/);
    assert.equal(firstLine(poll, "hokkien").audioUrl, null, "a closed gate may not claim any hokkien audio");
    assert.equal(firstLine(poll, "hokkien").source, "stub");
    assert.equal(firstLine(poll, "hokkien").text, HOKKIEN_PLACEHOLDER);
  });

  it("the REAL pipeline with an attempt built from config still dispatches nothing", async () => {
    const stateFile = path.join(TMP, "pipeline-state.json");
    const http = healthyHttp();
    const built = buildAttempt(gpuEnv({ NOSANA_JOB_STATE_FILE: stateFile }), http);
    const attempt = built.hokkienVoice;
    if (attempt === null) assert.fail(`the attempt must be built: ${built.refusals.join("; ")}`);
    const store = new MemoryStore();
    const session = store.createSession();
    session.scene = 3; // English live NPC scene; Jolly scenes fail closed
    const turn = store.createTurn(session);
    const { lines } = await captureLogs(() =>
      runTurn(
        {
          config: testConfig({ liveEnabled: true }),
          store,
          providers: makeLiveNpcProviders(makeStubProviders(), npcAnswering(APPROVED_STUB_LINES.bengEmptyCup)),
          recordedClips: [],
          livePaidCalls: true,
          hokkienVoice: attempt,
        },
        session,
        turn,
      ),
    );
    const poll = pollOf(store, turn.turnId);
    assert.equal(poll.status, "partial");
    assert.deepEqual(poll.missingAudio, ["english", "hokkien"]);
    assert.equal(http.calls.length, 0, "the Hokkien line is still the labelled placeholder, so no GPU request may leave");
    assert.match(lines.join("\n"), /reason=hokkien_text_unvalidated/);
    assert.equal(fs.existsSync(stateFile), false, "a refused run writes no job ledger");
  });

  it("liveTurn consumes servability honestly: no issued link means missing audio", async () => {
    const clips2: RecordedEnglishClip[] = [
      { speaker: "ahbeng", english: APPROVED_STUB_LINES.bengEmptyCup, fileName: CLIP_FOR_LIVE, audioUrl: `/audio/${CLIP_FOR_LIVE}` },
    ];
    const facts = validateWav(SPEECH_BYTES);
    const unservable: LiveGpuVoiceResult = { audioUrl: null, servable: false, facts };
    const servedUrl = `/audio/${"a".repeat(64)}?expires=1&sig=${"b".repeat(64)}`;
    const servable: LiveGpuVoiceResult = { audioUrl: servedUrl, servable: true, facts };

    async function run(
      result: LiveGpuVoiceResult | null,
      withClip: boolean,
    ): Promise<{ poll: TurnPollResponse; calls: number }> {
      const store = new MemoryStore();
      const session = store.createSession();
      session.scene = 3; // English live NPC scene; Jolly scenes fail closed
      const turn = store.createTurn(session);
      let calls = 0;
      const attempt: LiveGpuVoiceAttempt | undefined =
        result === null
          ? undefined
          : {
              async synthesizeHokkien() {
                calls += 1;
                return result;
              },
            };
      await captureLogs(() =>
        runTurn(
          {
            config: testConfig({ liveEnabled: true }),
            store,
            providers: makeLiveNpcProviders(makeStubProviders(), npcAnswering(APPROVED_STUB_LINES.bengEmptyCup)),
            recordedClips: withClip ? clips2 : [],
            livePaidCalls: true,
            hokkienVoice: attempt,
            audioSigner: makeAudioUrlSigner(SECRET, "", { now: () => NOW }),
          },
          session,
          turn,
        ),
      );
      return { poll: pollOf(store, turn.turnId), calls };
    }

    // An approved clip is present, so English has a real signed link: the ONLY
    // thing missing is the Hokkien audio the run failed to serve.
    const a = await run(unservable, true);
    assert.equal(a.calls, 1);
    assert.equal(a.poll.status, "partial");
    assert.deepEqual(a.poll.missingAudio, ["hokkien"], "validated bytes with no issued link keep hokkien missing, never relabelled");
    assert.equal(firstLine(a.poll, "hokkien").source, "stub");
    assert.equal(firstLine(a.poll, "hokkien").audioUrl, null);

    const b = await run(servable, true);
    assert.equal(b.poll.status, "done", "nothing missing => done, exactly as the pipeline contract states");
    assert.deepEqual(b.poll.missingAudio, []);
    assert.equal(firstLine(b.poll, "hokkien").audioUrl, servedUrl);
    assert.equal(firstLine(b.poll, "hokkien").source, "live", "only a served link makes the line live");
    const english = resultOf(b.poll).lines.find((l) => l.language === "english" && l.audioUrl !== null);
    if (english === undefined) assert.fail("the approved recorded clip must be handed out as a signed link");
    assert.match(english.audioUrl ?? "", /^\/audio\/[0-9a-f]{64}\?expires=\d+&sig=[0-9a-f]{64}$/);

    const c = await run(null, false);
    assert.equal(c.poll.status, "partial");
    assert.deepEqual(c.poll.missingAudio, ["english", "hokkien"], "a closed GPU gate with no clip keeps both languages missing");
    assert.equal(resultOf(c.poll).lines.filter((l) => l.language === "hokkien").every((l) => l.source === "stub"), true);
  });

  it("the stub pipeline ignores the GPU attempt and the signer entirely", async () => {
    const env = gpuEnv();
    async function once(inject: boolean): Promise<TurnPollResponse> {
      const store = new MemoryStore();
      const session = store.createSession();
      session.scene = 1;
      const turn = store.createTurn(session);
      let gpuCalls = 0;
      const attempt: LiveGpuVoiceAttempt = {
        async synthesizeHokkien() {
          gpuCalls += 1;
          throw new Error("must never be reached");
        },
      };
      await runTurn(
        {
          config: testConfig({ liveEnabled: false }),
          store,
          providers: makeStubProviders(),
          hokkienVoice: inject ? attempt : undefined,
          audioSigner: inject ? signerOf(env) : undefined,
        },
        session,
        turn,
      );
      assert.equal(gpuCalls, 0, "LIVE_ENABLED off never consults the GPU attempt");
      return pollOf(store, turn.turnId);
    }
    const before = await once(false);
    const afterInject = await once(true);
    assert.deepEqual(afterInject.result, before.result, "the stub turn shape is unchanged by the plumbing");
    assert.equal(afterInject.status, "done");
    assert.equal(resultOf(afterInject).lines.every((l) => l.source === "stub"), true);
    assert.equal(resultOf(afterInject).lines.every((l) => l.audioUrl === null), true, "stub audioUrl stays null, never a signed link");
  });

  it("a platform failure that echoes the secrets leaks nothing into logs or the ledger", async () => {
    const stateFile = path.join(TMP, "leak-state.json");
    initializeGpuLedger(stateFile);
    const http = makeInvoker(() => httpRes(500, { error: `create failed, key ${API_KEY} token ${WORKER_TOKEN}` }));
    const built = buildAttempt(gpuEnv({ NOSANA_JOB_STATE_FILE: stateFile }), http);
    const attempt = built.hokkienVoice;
    if (attempt === null) assert.fail(`the attempt must be built: ${built.refusals.join("; ")}`);
    const { lines } = await captureLogs(async () => {
      try {
        // Approved (non-placeholder) text, so the refusal comes from the
        // platform answer rather than from text validation.
        await attempt.synthesizeHokkien("leak-seed", APPROVED_HOKKIEN);
      } catch {
        // the failure text is what is being inspected below
      }
    });
    const all = `${lines.join("\n")}|${fs.readFileSync(stateFile, "utf8")}`;
    assert.ok(!all.includes(API_KEY), "the API key reaches no log line and no ledger record");
    assert.ok(!all.includes(WORKER_TOKEN), "the worker token reaches no log line and no ledger record");
    assert.match(all, /\[redacted\]/);
  });
});

// ==========================================================================
describe("b5b C: the Nosana control-plane adapter", () => {
  function api(invoke: HttpInvoker, over: { apiBase?: string; timeoutMs?: number } = {}): NosanaApi {
    const opts = { apiKey: API_KEY, apiBase: over.apiBase ?? GPU_BASE, invoke };
    return over.timeoutMs === undefined ? createNosanaApi(opts) : createNosanaApi({ ...opts, timeoutMs: over.timeoutMs });
  }

  it("requests use the verified /api paths with a Bearer key and an abort signal", async () => {
    const http = healthyHttp();
    const a = api(http.invoke);
    await a.creditBalance();
    await a.getDeployment("dep-1");
    assert.equal(http.calls[0].url, `${GPU_BASE}/api/credits/balance`);
    assert.equal(http.calls[1].url, `${GPU_BASE}/api/deployments/dep-1`);
    for (const call of http.calls) {
      assert.equal(call.options.headers.Authorization, `Bearer ${API_KEY}`);
      assert.equal(call.options.method, "GET");
      assert.notEqual(call.options.signal, undefined);
    }
  });

  it("the default base is the verified host and a trailing slash is normalized", async () => {
    assert.equal(DEFAULT_NOSANA_API_BASE, `${SECURE_SCHEME}api.nosana.com`);
    const http = healthyHttp();
    await createNosanaApi({ apiKey: API_KEY, apiBase: `${GPU_BASE}/`, invoke: http.invoke }).creditBalance();
    assert.equal(http.calls[0].url, `${GPU_BASE}/api/credits/balance`);
    const defaulted = makeInvoker(() => httpRes(200, { assignedCredits: 1, reservedCredits: 0, settledCredits: 0 }));
    await createNosanaApi({ apiKey: API_KEY, invoke: defaulted.invoke }).creditBalance();
    assert.equal(defaulted.calls[0].url, `${DEFAULT_NOSANA_API_BASE}/api/credits/balance`);
  });

  it("a non-https or credential-bearing base is refused before any request", async () => {
    for (const bad of [`${INSECURE_SCHEME}api-refused.invalid`, `${INSECURE_SCHEME}attacker@api-refused.invalid`, "ftp://api-refused.invalid"]) {
      const http = healthyHttp();
      // The host is checked when the adapter is constructed, so no request can
      // ever be built with an unsafe base.
      assert.throws(
        () => createNosanaApi({ apiKey: API_KEY, apiBase: bad, invoke: http.invoke }),
        PreDispatchError,
        `must refuse base ${bad}`,
      );
      assert.equal(http.calls.length, 0, `no request may leave for base ${bad}`);
    }
  });

  it("create: 200 with an id is the only unambiguous success", async () => {
    const http = healthyHttp();
    const created = await api(http.invoke).createDeployment(createBody());
    assert.deepEqual(created, { ok: true, id: "dep-http-1" });
    assert.equal(http.calls.length, 1);
    assert.equal(http.calls[0].url, `${GPU_BASE}/api/deployments/create`);
    assert.equal(http.calls[0].options.method, "POST");
    assert.equal(http.calls[0].options.headers["content-type"], "application/json");
  });

  it("create: 400 proves no job; 409, 5xx and auth failures stay ambiguous and are never retried", async () => {
    const cases: ReadonlyArray<readonly [number, boolean]> = [
      [400, false],
      [409, true],
      [500, true],
      [401, true],
      [404, true],
    ];
    for (const [status, ambiguous] of cases) {
      const http = makeInvoker(() => httpRes(status, { error: "platform said so" }));
      const out = await api(http.invoke).createDeployment(createBody());
      assert.equal(out.ok, false);
      if (out.ok === false) {
        assert.equal(out.ambiguous, ambiguous, `HTTP ${String(status)} => ambiguous ${String(ambiguous)}`);
        assert.match(out.reason, new RegExp(`HTTP ${String(status)}`));
      }
      assert.equal(http.calls.length, 1, `a ${String(status)} create is NEVER retried by the adapter`);
    }
  });

  it("create: a 200 with no id, or an unreadable body, is ambiguous", async () => {
    const noId = await api(makeInvoker(() => httpRes(200, { status: "ok" })).invoke).createDeployment(createBody());
    assert.equal(noId.ok, false);
    if (noId.ok === false) assert.equal(noId.ambiguous, true);
    const junk = await api(makeInvoker(() => httpRes(200, "<html>not json</html>")).invoke).createDeployment(createBody());
    assert.equal(junk.ok, false);
    if (junk.ok === false) assert.equal(junk.ambiguous, true);
  });

  it("an id that is not a safe path segment is refused before the read", async () => {
    const http = makeInvoker(() => httpRes(200, { id: "dep-ok-1" }));
    const a = api(http.invoke);
    assert.equal((await a.createDeployment(createBody())).ok, true);
    await assert.rejects(() => a.getDeployment("../../etc/passwd"), PreDispatchError, "no path injection through an id");
    assert.equal(http.calls.length, 1, "only the create was ever sent");
  });

  it("get maps only the verified statuses and reads an endpoint only while running", async () => {
    assert.equal(mapDeploymentStatus("STARTING"), "starting");
    assert.equal(mapDeploymentStatus("STOPPING"), "unknown", "STOPPING has no confirmed JobStatus mapping — stays unknown");
    assert.equal(mapDeploymentStatus("STOPPED"), "stopped");
    assert.equal(mapDeploymentStatus("RUNNING"), "running");
    assert.equal(mapDeploymentStatus("SOMETHING_NEW"), "unknown");
    assert.equal(mapDeploymentStatus(null), "unknown");

    const running = await api(makeInvoker(() => httpRes(200, { id: "d", status: "RUNNING", endpoint_url: WORKER_ENDPOINT })).invoke).getDeployment("d");
    assert.equal(running.status, "running");
    assert.equal(running.endpointUrl, WORKER_ENDPOINT);
    const stopped = await api(makeInvoker(() => httpRes(200, { id: "d", status: "STOPPED", url: WORKER_ENDPOINT })).invoke).getDeployment("d");
    assert.equal(stopped.endpointUrl, null, "a non-running job exposes no endpoint");
    const none = await api(makeInvoker(() => httpRes(200, { id: "d", status: "RUNNING" })).invoke).getDeployment("d");
    assert.equal(none.endpointUrl, null, "a running job with no endpoint field is an explicit null, never a guessed URL");
    await assert.rejects(() => api(makeInvoker(() => httpRes(404, { error: "gone" })).invoke).getDeployment("d"), /HTTP 404/);
  });

  it("stop: 200 must carry the verified {status, updated_at} shape", async () => {
    const good = makeInvoker(() => httpRes(200, { status: "STOPPED", updated_at: "2026-11-27T00:00:00.000Z" }));
    assert.deepEqual(await api(good.invoke).stopDeployment("d-1"), { ok: true });
    assert.equal(good.calls[0].url, `${GPU_BASE}/api/deployments/d-1/stop`);
    assert.equal(good.calls[0].options.method, "POST");
    const shapeless = await api(makeInvoker(() => httpRes(200, { ok: true })).invoke).stopDeployment("d-1");
    assert.equal(shapeless.ok, false, "a 200 without the status field is NOT a clean shutdown");
    if (shapeless.ok === false) assert.match(shapeless.reason, /without the verified/);
    const failed = await api(makeInvoker(() => httpRes(500, { error: "stop refused" })).invoke).stopDeployment("d-1");
    assert.equal(failed.ok, false);
  });

  it("credits: three verified numbers or a refusal", async () => {
    const good = makeInvoker(() => httpRes(200, { assignedCredits: 10, reservedCredits: 1.5, settledCredits: 2 }));
    assert.deepEqual(await api(good.invoke).creditBalance(), { assignedCredits: 10, reservedCredits: 1.5, settledCredits: 2 });
    await assert.rejects(
      () => api(makeInvoker(() => httpRes(200, { assignedCredits: 10 })).invoke).creditBalance(),
      /missing one of the verified fields/,
    );
    await assert.rejects(() => api(makeInvoker(() => httpRes(500, { error: "x" })).invoke).creditBalance(), /HTTP 500/);
  });

  it("the idempotency-key listing is a read-only recovery surface", async () => {
    const listed = makeInvoker((url) => {
      assert.equal(new URL(url).pathname, "/api/deployments");
      return httpRes(200, {
        deployments: [
          { id: "dep-a", state: "RUNNING", idempotency_key: "key 1", name: "orderlah job" },
          { status: "STOPPED" },
        ],
        pagination: { page: 1, total: 1 },
      });
    });
    const found = await listingOf(api(listed.invoke))({ idempotencyKey: "key 1", name: "orderlah job" });
    assert.deepEqual(found, [{ id: "dep-a", status: "running", idempotencyKey: "key 1", name: "orderlah job" }], "an entry without an id is dropped");
    const query = new URL(listed.calls[0].url).searchParams;
    assert.equal(query.get("idempotency_key"), "key 1", "spaces are percent-encoded");
    assert.equal(query.get("name"), "orderlah job");
    assert.equal(listed.calls[0].options.method, "GET", "recovery must never POST");
    await assert.rejects(
      () => listingOf(api(makeInvoker(() => httpRes(500, { error: "x" })).invoke))({ idempotencyKey: "k", name: "n" }),
      /HTTP 500/,
    );
  });

  it("a per-call budget aborts a hung request instead of holding a reservation open", async () => {
    const hanging = makeInvoker(
      () =>
        new Promise<HttpResponseLike>(() => {
          // answers never: the client budget must fire
        }),
    );
    await assert.rejects(
      () => api(hanging.invoke, { timeoutMs: 5 }).creditBalance(),
      (e: unknown) => e instanceof GpuCallTimeout && /GPU call budget exceeded \(5ms\)/.test(e.message),
    );
    assert.equal(hanging.calls[0].options.signal?.aborted, true, "the abandoned request is aborted");
    assert.equal(hanging.calls.length, 1, "a timed-out call is not retried");
    assert.equal(DEFAULT_CALL_TIMEOUT_MS, 30_000);
  });

  it("a throwing transport never echoes the key back in the reason", async () => {
    const boom = makeInvoker(() => {
      throw new Error(`connection reset while sending Authorization: Bearer ${API_KEY}`);
    });
    await assert.rejects(
      () => api(boom.invoke).creditBalance(),
      (e: unknown) => e instanceof Error && !e.message.includes(API_KEY) && /\[redacted\]/.test(e.message),
    );
  });

  it("a platform error body containing the key is redacted in the refusal", async () => {
    const leaky = makeInvoker(() => httpRes(500, { error: `bad key ${API_KEY}` }));
    const out = await api(leaky.invoke).createDeployment(createBody());
    assert.equal(out.ok, false);
    if (out.ok === false) {
      assert.ok(!out.reason.includes(API_KEY), "the reason must not carry the key");
      assert.match(out.reason, /\[redacted\]/);
    }
  });
});

// ==========================================================================
describe("b5b C: the worker data-plane adapter", () => {
  function transport(invoke: HttpInvoker, secrets: string[] = []): WorkerTransport {
    return createWorkerTransport({ invoke, secrets });
  }

  it("GET /ready carries no credential and reports the raw status", async () => {
    const http = makeInvoker(() => httpRes(503, { status: "model loading" }));
    assert.deepEqual(await transport(http.invoke).ready(WORKER_ENDPOINT), { httpStatus: 503 });
    assert.equal(http.calls[0].url, `${WORKER_ENDPOINT}/ready`);
    assert.equal(http.calls[0].options.headers.Authorization, undefined);
  });

  it("POST /tts sends the worker token and the text, and returns the bytes", async () => {
    const http = makeInvoker(() => httpRes(200, undefined, SPEECH_BYTES));
    const res = await transport(http.invoke).synth(WORKER_ENDPOINT, APPROVED_HOKKIEN, WORKER_TOKEN);
    assert.equal(http.calls[0].url, `${WORKER_ENDPOINT}/tts`);
    assert.equal(http.calls[0].options.method, "POST");
    assert.equal(http.calls[0].options.headers.Authorization, `Bearer ${WORKER_TOKEN}`);
    const sent = http.calls[0].options.body;
    if (typeof sent !== "string") assert.fail("the worker request body must be JSON text");
    assert.deepEqual(jsonRecord(JSON.parse(sent)), { text: APPROVED_HOKKIEN });
    assert.deepEqual(Array.from(res.audio), Array.from(SPEECH_BYTES));
  });

  it("a non-200 /tts is a failure naming the status, with no retry", async () => {
    const http = makeInvoker(() => httpRes(500, { error: "model crashed" }));
    await assert.rejects(() => transport(http.invoke).synth(WORKER_ENDPOINT, APPROVED_HOKKIEN, WORKER_TOKEN), /HTTP 500/);
    assert.equal(http.calls.length, 1, "one /tts per synthesis, never a retry");
  });

  it("an endpoint that is not plain http(s), or carries credentials, is refused before the call", async () => {
    for (const bad of [`${INSECURE_SCHEME}tok@127.0.0.1:8000`, "ftp://127.0.0.1:8000", "", `${INSECURE_SCHEME}127.0.0.1:8000/x y`]) {
      const http = makeInvoker(() => httpRes(200, {}));
      await assert.rejects(() => transport(http.invoke).ready(bad), PreDispatchError, `must refuse endpoint ${bad}`);
      assert.equal(http.calls.length, 0);
    }
  });

  it("the worker token is scrubbed from every failure the transport raises", async () => {
    const http = makeInvoker(() => {
      throw new Error(`socket reset after Authorization: Bearer ${WORKER_TOKEN}`);
    });
    await assert.rejects(
      () => transport(http.invoke, [API_KEY]).synth(WORKER_ENDPOINT, APPROVED_HOKKIEN, WORKER_TOKEN),
      (e: unknown) => e instanceof Error && !e.message.includes(WORKER_TOKEN) && /\[redacted\]/.test(e.message),
    );
  });

  it("the production invoker wraps the runtime request function", () => {
    assert.equal(typeof makeFetchInvoker(), "function");
  });
});

// ==========================================================================
describe("b5b B/C/D: a full GPU run through the real adapters", () => {
  it("validate -> create -> poll -> /ready -> one /tts -> stop, with a signed link out", async () => {
    const stateFile = path.join(TMP, "full-run-state.json");
    initializeGpuLedger(stateFile);
    const cache = new InMemoryAudioCache();
    const http = healthyHttp();
    const built = buildAttempt(gpuEnv({ NOSANA_JOB_STATE_FILE: stateFile }), http, cache);
    const attempt = built.hokkienVoice;
    if (attempt === null) assert.fail(`the attempt must be built: ${built.refusals.join("; ")}`);
    const res = await attempt.synthesizeHokkien("sess:turn", APPROVED_HOKKIEN);
    assert.equal(res.servable, true);
    if (res.audioUrl === null) assert.fail("a served run must carry the issued link");
    assert.match(res.audioUrl, /^\/audio\/[0-9a-f]{64}\?expires=\d+&sig=[0-9a-f]{64}$/);
    assert.equal(res.deploymentId, "dep-http-1");
    assert.ok(res.settledUsd > 0, "a completed run settles the full estimate");

    const sequence = http.calls.map((c) => `${c.options.method} ${c.url.replace(GPU_BASE, "").replace(WORKER_ENDPOINT, "")}`);
    assert.deepEqual(sequence, [
      "POST /api/deployments/validate",
      "POST /api/deployments/create",
      "GET /api/deployments/dep-http-1",
      "GET /ready",
      "POST /tts",
      "POST /api/deployments/dep-http-1/stop",
    ]);

    // The bytes really are in the cache, in the LIVE namespace, under the key
    // the URL points at.
    const id = res.audioUrl.slice("/audio/".length, res.audioUrl.indexOf("?"));
    assert.equal(id, cacheAudioKey(APPROVED_HOKKIEN, HOKKIEN_VOICE_ID, HOKKIEN_TTS_MODEL), "the Hokkien namespace key backs the link");
    const stored = await cache.get(id, "live");
    if (stored === null) assert.fail("the served bytes must be in the live cache");
    assert.equal(validateWav(stored).dataBytes, SPEECH.length * 2);
    assert.equal(await cache.get(id, "stub"), null, "provenance stays live, never stub-labelled");

    // D: the ledger ends idle, so the next start is allowed.
    const loaded = readGpuStateFile(stateFile);
    assert.equal(loaded.kind, "loaded");
    if (loaded.kind === "loaded") {
      assert.equal(loaded.state.phase, "IDLE");
      assert.equal(loaded.state.deploymentId, null);
      assert.ok(!loaded.state.note.includes(API_KEY) && !loaded.state.note.includes(WORKER_TOKEN));
    }
    assert.equal(fs.readdirSync(TMP).filter((n) => n.includes(".tmp-")).length, 0, "no temp file left behind");
    const again = buildAttempt(gpuEnv({ NOSANA_JOB_STATE_FILE: stateFile }), healthyHttp(), cache);
    assert.equal(again.startupBlocker, null, "an idle ledger blocks nothing");
    assert.notEqual(again.hokkienVoice, null);
  });

  it("an ambiguous create is recovered by the listing and never re-created", async () => {
    const stateFile = path.join(TMP, "ambiguous-state.json");
    const ledgerFile = path.join(TMP, "ambiguous-ledger.json");
    initializeGpuLedger(stateFile);
    const envOver = { NOSANA_JOB_STATE_FILE: stateFile, NOSANA_SPEND_LEDGER_FILE: ledgerFile };
    const calls: Array<{ method: string; url: string }> = [];
    const http = makeInvoker((url, options) => {
      calls.push({ method: options.method, url });
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(409, { error: "idempotency key already has a deployment" });
      if (new URL(url).pathname === "/api/deployments") {
        return httpRes(200, {
          deployments: [{ id: "dep-found-9", status: "RUNNING", idempotency_key: "whatever", name: "orderlah-hokkien-test" }],
          pagination: {},
        });
      }
      return unscripted(url, options);
    });
    const built = buildAttempt(gpuEnv(envOver), http);
    const attempt = built.hokkienVoice;
    if (attempt === null) assert.fail(`the attempt must be built: ${built.refusals.join("; ")}`);
    const e = await expectCodeAsync("gpu_ambiguous_dispatch", () => attempt.synthesizeHokkien("seed-amb", APPROVED_HOKKIEN));
    assert.match(e.message, /HTTP 409/);
    assert.equal(calls.filter((c) => c.url.endsWith("/api/deployments/create")).length, 1, "a 409 must NEVER be answered by a second create");
    const listings = calls.filter((c) => new URL(c.url).pathname === "/api/deployments");
    assert.equal(listings.length, 1, "recovery is exactly one listing read");
    assert.match(listings[0].url, /idempotency_key=/);
    assert.equal(listings.every((c) => c.method === "GET"), true, "recovery performs no write");

    // The reservation stays pending in the durable ledger; the recovered job id
    // is tracked for a human.
    assert.ok(FileSpendStore.open(ledgerFile, 5).totals().reservedUsd > 0, "an ambiguous dispatch keeps its hold pending across a restart");
    const loaded = readGpuStateFile(stateFile);
    assert.equal(loaded.kind, "loaded");
    if (loaded.kind === "loaded") {
      assert.equal(loaded.state.phase, "AMBIGUOUS_DISPATCH");
      assert.equal(loaded.state.alert, true);
      assert.equal(loaded.state.deploymentId, "dep-found-9");
    }

    // A restart sees the same verdict: blocked, with nothing dispatched.
    const http2 = healthyHttp();
    const restarted = buildAttempt(gpuEnv(envOver), http2);
    assert.notEqual(restarted.hokkienVoice, null);
    assert.match(restarted.startupBlocker ?? "", /AMBIGUOUS_DISPATCH/);
    assert.match(restarted.startupBlocker ?? "", /dep-found-9/);
    const restartedVoice = restarted.hokkienVoice;
    if (restartedVoice === null) assert.fail(`the restarted attempt must exist: ${restarted.refusals.join("; ")}`);
    await expectCodeAsync("gpu_ambiguous_dispatch", () => restartedVoice.synthesizeHokkien("seed-2", APPROVED_HOKKIEN));
    assert.equal(http2.calls.length, 0, "a remembered ambiguous job dispatches nothing new");
    assert.ok(FileSpendStore.open(ledgerFile, 5).totals().reservedUsd > 0, "the hold is still unreconciled");
  });

  it("a 400 create is provably pre-dispatch: the hold is released, nothing billed, no job remembered", async () => {
    const ledgerFile = path.join(TMP, "pre400-ledger.json");
    const stateFile = path.join(TMP, "pre400-state.json");
    initializeGpuLedger(stateFile);
    const envOver = { NOSANA_JOB_STATE_FILE: stateFile, NOSANA_SPEND_LEDGER_FILE: ledgerFile };
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(400, { error: "malformed job definition" });
      return unscripted(url, options);
    });
    const built = buildAttempt(gpuEnv(envOver), http);
    const attempt = built.hokkienVoice;
    if (attempt === null) assert.fail(`the attempt must be built: ${built.refusals.join("; ")}`);
    await expectCodeAsync("gpu_create_failed", () => attempt.synthesizeHokkien("seed-400", APPROVED_HOKKIEN));
    const totals = FileSpendStore.open(ledgerFile, 5).totals();
    assert.equal(totals.reservedUsd, 0, "a refused-before-any-job create releases the hold");
    assert.equal(totals.spentUsd, 0, "and bills nothing");
    const loaded = readGpuStateFile(stateFile);
    if (loaded.kind !== "loaded") assert.fail(`the ledger should hold a trusted record, got ${loaded.kind}`);
    assert.equal(loaded.state.phase, "IDLE", "nothing exists, so nothing may block later starts");
    assert.equal(loaded.state.deploymentId, null);

    // The next run is therefore allowed.
    const http2 = healthyHttp();
    const next = buildAttempt(gpuEnv(envOver), http2);
    assert.notEqual(next.hokkienVoice, null);
    assert.equal(next.startupBlocker, null);
    assert.equal(http2.calls.length, 0, "constructing the next attempt still dispatches nothing");
  });

  it("a wall-clock overrun stops the job and bills the full estimate, never zero", async () => {
    const stateFile = path.join(TMP, "wallclock-state.json");
    const ledgerFile = path.join(TMP, "wallclock-ledger.json");
    initializeGpuLedger(stateFile);
    let clockMs = NOW;
    const calls: string[] = [];
    const http = makeInvoker((url, options) => {
      calls.push(`${options.method} ${url.replace(GPU_BASE, "").replace(WORKER_ENDPOINT, "")}`);
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-slow-1" });
      if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "x" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-slow-1`)) return httpRes(200, { status: "STARTING" });
      return unscripted(url, options);
    });
    const lifecycle = makeGpuLifecycle({
      api: createNosanaApi({ apiKey: API_KEY, apiBase: GPU_BASE, invoke: http.invoke }),
      transport: createWorkerTransport({ invoke: http.invoke, secrets: [API_KEY, WORKER_TOKEN] }),
      spend: FileSpendStore.open(ledgerFile, 5),
      gate: openGate(),
      workerToken: WORKER_TOKEN,
      serverSource: "# worker",
      stateFile,
      secrets: [API_KEY],
      now: () => clockMs,
      sleep: async () => {
        clockMs += 60_000;
      },
      deployPollMs: 1,
      readyPollMs: 1,
    });
    const e = await expectCodeAsync("gpu_wall_clock_exceeded", () => lifecycle.synthesizeHokkien("slow", APPROVED_HOKKIEN));
    assert.match(e.message, /wall clock/);
    assert.equal(calls.includes("POST /api/deployments/dep-slow-1/stop"), true, "a timed-out run is still stopped");
    assert.equal(calls.filter((c) => c.startsWith("POST /tts")).length, 0, "nothing was synthesized");
    const totals = FileSpendStore.open(ledgerFile, 5).totals();
    assert.ok(totals.spentUsd > 0, "a dispatched run settles the full estimate, never zero");
    assert.equal(totals.reservedUsd, 0);
  });
});

// ==========================================================================
describe("b5b D: the durable GPU job ledger", () => {
  const stateAt = (name: string): string => path.join(TMP, `${name}.json`);

  function ledgerRecord(over: Partial<GpuRunState> = {}): GpuRunState {
    return {
      phase: "RUNNING",
      deploymentId: "dep-777",
      reservationId: "res-777",
      alert: false,
      note: "created deployment dep-777",
      updatedAt: "2026-11-27T00:00:00.000Z",
      ...over,
    };
  }

  function lifecycleWithLedger(file: string, http: FakeHttp, spend = new InMemoryFakeSpend(5)) {
    return makeGpuLifecycle({
      api: createNosanaApi({ apiKey: API_KEY, apiBase: GPU_BASE, invoke: http.invoke }),
      transport: createWorkerTransport({ invoke: http.invoke, secrets: [API_KEY, WORKER_TOKEN] }),
      spend,
      gate: openGate(),
      workerToken: WORKER_TOKEN,
      serverSource: "# worker source",
      stateFile: file,
      secrets: [API_KEY],
    });
  }

  it("a written record reloads field for field", () => {
    const file = stateAt("roundtrip");
    const state = ledgerRecord();
    writeGpuStateFile(file, state, []);
    const loaded = readGpuStateFile(file);
    assert.equal(loaded.kind, "loaded");
    if (loaded.kind === "loaded") assert.deepEqual(loaded.state, state);
    assert.equal(fs.readdirSync(TMP).filter((n) => n.startsWith("roundtrip.json.tmp-")).length, 0);
  });

  it("a second transition replaces the published record instead of failing", () => {
    const file = stateAt("overwrite");
    writeGpuStateFile(file, ledgerRecord({ phase: "DISPATCHED" }), []);
    writeGpuStateFile(file, ledgerRecord({ phase: "RUNNING", note: "worker answered" }), []);
    writeGpuStateFile(file, ledgerRecord({ phase: "IDLE", deploymentId: null, reservationId: null, note: "stopped" }), []);
    const loaded = readGpuStateFile(file);
    assert.equal(loaded.kind, "loaded", "a later write never dies on an existing record");
    if (loaded.kind === "loaded") {
      assert.equal(loaded.state.phase, "IDLE", "the newest record is what a restart reads");
      assert.equal(loaded.state.deploymentId, null);
    }
    assert.equal(fs.readdirSync(TMP).filter((n) => n.startsWith("overwrite.json.tmp-")).length, 0, "no temp left behind");
  });

  it("the note is scrubbed of secrets before it reaches the disk", () => {
    const file = stateAt("scrub");
    writeGpuStateFile(file, ledgerRecord({ note: `worker failed with key ${API_KEY} token ${WORKER_TOKEN}` }), [API_KEY, WORKER_TOKEN]);
    const onDisk = fs.readFileSync(file, "utf8");
    assert.equal(onDisk.includes(API_KEY), false, "the ledger holds no API key");
    assert.equal(onDisk.includes(WORKER_TOKEN), false, "the ledger holds no worker token");
    assert.match(onDisk, /\[redacted\]/);
  });

  it("absent, corrupt, array, unknown-phase and field-less files all fail closed", () => {
    assert.equal(readGpuStateFile(stateAt("never-existed")).kind, "absent");
    const corrupt = stateAt("corrupt");
    fs.writeFileSync(corrupt, "{ not json");
    assert.equal(readGpuStateFile(corrupt).kind, "unreadable");
    const arr = stateAt("array");
    fs.writeFileSync(arr, "[1,2,3]");
    assert.equal(readGpuStateFile(arr).kind, "unreadable");
    const bogus = stateAt("bogus-phase");
    fs.writeFileSync(bogus, JSON.stringify({ ...ledgerRecord(), phase: "HALF_RUNNING" }));
    assert.equal(readGpuStateFile(bogus).kind, "unreadable", "an unknown phase cannot be trusted");
    const noAlert = stateAt("no-alert");
    fs.writeFileSync(noAlert, JSON.stringify({ phase: "IDLE", note: "x" }));
    assert.equal(readGpuStateFile(noAlert).kind, "unreadable", "a record without the alert field cannot be trusted");
    const badId = stateAt("bad-id-type");
    fs.writeFileSync(badId, JSON.stringify({ ...ledgerRecord(), deploymentId: 42 }));
    const badLoad = readGpuStateFile(badId);
    assert.equal(badLoad.kind, "loaded", "an unusable id field degrades to null, never to a guess");
    if (badLoad.kind === "loaded") assert.equal(badLoad.state.deploymentId, null);
  });

  it("startup: a ledger that was never established blocks starts, not an idle machine", () => {
    // B5c point 4: "no file" is not evidence that "no job of ours is running".
    const file = stateAt("absent-boot");
    const boot = startupGpuState(file, []);
    assert.equal(boot.state.phase, "IDLE", "the in-memory state is still idle — nothing is claimed known");
    assert.match(boot.blocker ?? "", /does not exist|absent/i);
    assert.match(boot.blocker ?? "", /initialize the ledger/i, "the blocker names the only way through");
    assert.equal(fs.existsSync(file), false, "startup never establishes a ledger of its own");
    // Once established, the same path blocks nothing.
    initializeGpuLedger(file);
    const after = startupGpuState(file, []);
    assert.equal(after.blocker, null);
    assert.equal(after.state.phase, "IDLE");
    // No state file configured at all: an in-memory-only lifecycle, the
    // restart-unsafe mode this build does not use for paid starts.
    assert.equal(startupGpuState(undefined, []).state.phase, "IDLE");
    assert.equal(startupGpuState(undefined, []).blocker, null);
  });

  it("initializeGpuLedger: deliberate, and it will not overwrite a journal", () => {
    const file = stateAt("init-once");
    const idle = initializeGpuLedger(file);
    assert.equal(idle.phase, "IDLE");
    assert.match(idle.note, /established by hand/);
    assert.throws(() => initializeGpuLedger(file), /already exists/);
    // A record of an outstanding job survives the attempt to re-initialize.
    writeGpuStateFile(file, ledgerRecord({ phase: "RUNNING" }), []);
    assert.throws(() => initializeGpuLedger(file), /already exists/);
    const loaded = readGpuStateFile(file);
    if (loaded.kind !== "loaded") assert.fail(`the journal must stay readable, got ${loaded.kind}`);
    assert.equal(loaded.state.phase, "RUNNING", "re-initializing cannot erase the record of a live job");
  });

  it("startup: an unstopped job blocks starts and is reported by phase and id", () => {
    const file = stateAt("stuck");
    writeGpuStateFile(file, ledgerRecord({ phase: "RUNNING" }), []);
    const boot = startupGpuState(file, []);
    assert.match(boot.blocker ?? "", /RUNNING/);
    assert.match(boot.blocker ?? "", /dep-777/);
    assert.equal(boot.state.deploymentId, "dep-777");
    writeGpuStateFile(file, ledgerRecord({ phase: "STOP_FAILED" }), []);
    assert.match(startupGpuState(file, []).blocker ?? "", /STOP_FAILED/);
    writeGpuStateFile(file, ledgerRecord({ phase: "IDLE", deploymentId: null, reservationId: null }), []);
    assert.equal(startupGpuState(file, []).blocker, null, "an idle record blocks nothing");
  });

  it("startup: an unreadable ledger is recorded as ambiguous and rewritten so the verdict persists", () => {
    const file = stateAt("unreadable-boot");
    fs.writeFileSync(file, "garbage");
    const boot = startupGpuState(file, [API_KEY]);
    assert.equal(boot.state.phase, "AMBIGUOUS_DISPATCH");
    assert.equal(boot.state.alert, true);
    assert.match(boot.blocker ?? "", /unreadable/);
    const after = readGpuStateFile(file);
    assert.equal(after.kind, "loaded", "the corrupt file is replaced by a trusted blocked record");
    if (after.kind === "loaded") assert.equal(after.state.phase, "AMBIGUOUS_DISPATCH");
  });

  it("a restart with a remembered job dispatches nothing and reserves nothing", async () => {
    const file = stateAt("restart-block");
    writeGpuStateFile(file, ledgerRecord({ phase: "RUNNING" }), []);
    const http = healthyHttp();
    const spend = new InMemoryFakeSpend(5);
    const lifecycle = lifecycleWithLedger(file, http, spend);
    const e = await expectCodeAsync("gpu_blocked_by_outstanding_run", () => lifecycle.synthesizeHokkien("s", APPROVED_HOKKIEN));
    assert.match(e.message, /dep-777/);
    assert.equal(http.calls.length, 0);
    assert.equal(spend.totals().reservedUsd, 0, "a blocked start reserves nothing");
    assert.equal(lifecycle.blockers().filter((b) => b.includes("gpu_state_ledger")).length, 1, "the ledger verdict is reported by name");
    assert.match(lifecycle.blockers().join(" | "), /dep-777/);
  });

  it("every transition is durable: the file tracks the phase the process is in", async () => {
    const file = stateAt("transitions");
    initializeGpuLedger(file);
    const phases: string[] = [];
    const http = healthyHttp();
    const lifecycle = makeGpuLifecycle({
      api: createNosanaApi({ apiKey: API_KEY, apiBase: GPU_BASE, invoke: http.invoke }),
      transport: createWorkerTransport({ invoke: http.invoke, secrets: [API_KEY, WORKER_TOKEN] }),
      spend: new InMemoryFakeSpend(5),
      gate: openGate(),
      workerToken: WORKER_TOKEN,
      serverSource: "# worker",
      stateFile: file,
      secrets: [API_KEY],
      persist: (s) => {
        phases.push(s.phase);
      },
    });
    const res = await lifecycle.synthesizeHokkien("s", APPROVED_HOKKIEN);
    assert.equal(res.servable, false, "no sink wired in this lifecycle => validated bytes stay unservable");
    assert.deepEqual(phases.filter((p, i, all) => p !== all[i - 1]), ["DISPATCHED", "RUNNING", "IDLE"]);
    const loaded = readGpuStateFile(file);
    assert.equal(loaded.kind, "loaded");
    if (loaded.kind === "loaded") assert.equal(loaded.state.phase, "IDLE");
  });

  it("a stop failure stays recorded, alerted and blocking after a restart", async () => {
    const file = stateAt("stop-fail");
    initializeGpuLedger(file);
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-stuck-1" });
      if (url.endsWith("/stop")) return httpRes(500, { error: "stop refused" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-stuck-1`)) return httpRes(200, { status: "RUNNING", url: WORKER_ENDPOINT });
      if (url === `${WORKER_ENDPOINT}/ready`) return httpRes(200, { ok: true });
      if (url === `${WORKER_ENDPOINT}/tts`) return httpRes(200, undefined, SPEECH_BYTES);
      return unscripted(url, options);
    });
    await lifecycleWithLedger(file, http).synthesizeHokkien("s", APPROVED_HOKKIEN);
    const loaded = readGpuStateFile(file);
    assert.equal(loaded.kind, "loaded");
    if (loaded.kind === "loaded") {
      assert.equal(loaded.state.phase, "STOP_FAILED");
      assert.equal(loaded.state.alert, true);
      assert.equal(loaded.state.deploymentId, "dep-stuck-1", "the uncleaned job stays tracked");
      assert.match(loaded.state.note, /STOP_FAILED/);
    }
    await expectCodeAsync("gpu_stop_failed", () => lifecycleWithLedger(file, healthyHttp()).synthesizeHokkien("s2", APPROVED_HOKKIEN));
  });

  it("manual stopTracked of a recovered ambiguous job keeps the alert and the block", async () => {
    const file = stateAt("recovered-stop");
    writeGpuStateFile(file, ledgerRecord({ phase: "AMBIGUOUS_DISPATCH", reservationId: null, alert: true }), []);
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "x" });
      return unscripted(url, options);
    });
    const lifecycle = lifecycleWithLedger(file, http);
    assert.deepEqual(await lifecycle.stopTracked(), { ok: true });
    const after = readGpuStateFile(file);
    assert.equal(after.kind, "loaded");
    if (after.kind === "loaded") {
      assert.equal(after.state.phase, "AMBIGUOUS_DISPATCH", "a stop does not prove the reservation reconciled");
      assert.equal(after.state.alert, true, "the alert stands");
      assert.equal(after.state.deploymentId, null, "the job itself is gone");
      assert.match(after.state.note, /reconciliation is manual/);
    }
    await expectCodeAsync("gpu_ambiguous_dispatch", () => lifecycle.synthesizeHokkien("s", APPROVED_HOKKIEN));
  });

  it("the serve sink decides servability: a link-less or throwing sink never claims served audio", async () => {
    assert.equal(acceptGpuAudio(SPEECH_BYTES).servable, false, "validation alone never claims served audio");
    const linkless = await serveGpuAudio(SPEECH_BYTES, async () => null);
    assert.equal(linkless.servable, false);
    assert.equal(linkless.audioUrl, null);
    const withLink = await serveGpuAudio(SPEECH_BYTES, async () => `/audio/${"a".repeat(64)}?expires=1&sig=${"b".repeat(64)}`);
    assert.equal(withLink.servable, true);
    assert.ok(withLink.facts.durationMs > 0);
    await assert.rejects(
      () => serveGpuAudio(SPEECH_BYTES, async () => {
        throw new Error("cache write failed");
      }),
      /cache write failed/,
    );
    expectCode("gpu_audio_invalid_wav", () => acceptGpuAudio(new Uint8Array(4)));
  });

  it("a lifecycle with no state file keeps memory-only state and says so by blocker", async () => {
    const http = healthyHttp();
    const lifecycle = makeGpuLifecycle({
      api: createNosanaApi({ apiKey: API_KEY, apiBase: GPU_BASE, invoke: http.invoke }),
      transport: createWorkerTransport({ invoke: http.invoke, secrets: [API_KEY, WORKER_TOKEN] }),
      spend: new InMemoryFakeSpend(5),
      gate: openGate(),
      workerToken: WORKER_TOKEN,
      serverSource: "# worker",
      secrets: [API_KEY],
    });
    assert.equal(lifecycle.startupBlocker(), null, "no ledger configured => nothing remembered");
    const res = await lifecycle.synthesizeHokkien("s", APPROVED_HOKKIEN);
    assert.equal(res.servable, false, "and no sink wired => honestly unservable");
    assert.equal(lifecycle.state().phase, "IDLE");
  });
});

// ==========================================================================
describe("b5b E: hokkienTtsFlow needs no casts and behaves as before", () => {
  const codeOnly = (text: string): string =>
    text
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, ""))
      .join("\n");

  it("src/hokkienTtsFlow.ts contains no type assertion at all", () => {
    const text = codeOnly(fs.readFileSync(path.join(__dirname, "..", "src", "hokkienTtsFlow.ts"), "utf8"));
    assert.equal(text.includes("as unknown as"), false, "the double cast is gone");
    const assertions = text.match(/\bas\s+[A-Za-z_$][\w$]*/g) ?? [];
    assert.deepEqual(assertions, [], `no assertion remains: ${assertions.join(", ")}`);
    assert.match(text, /interface HokkienSynthResult/);
    assert.match(text, /await opts\.provider\.synth\(opts\.text\)/);
  });

  it("the stub namespace still stores labelled fixture bytes", async () => {
    const cache = new InMemoryAudioCache();
    const provider = makeFakeHokkienSynth();
    const out = await synthesizeHokkienAudio({ text: "say this", namespace: "stub", cache, provider });
    assert.equal(out.status, "done");
    assert.equal(out.stub, true);
    assert.equal(out.cacheHit, false);
    assert.equal(out.audioUrl, null);
    assert.equal(provider.calls.length, 1);
    const hit = await synthesizeHokkienAudio({ text: "say this", namespace: "stub", cache, provider });
    assert.equal(hit.cacheHit, true, "a cache hit costs zero provider work");
    assert.equal(provider.calls.length, 1);
    assert.notEqual(hit.bytes, null);
  });

  it("a provider failure is partial with hokkien missing and nothing cached", async () => {
    const cache = new InMemoryAudioCache();
    const out = await synthesizeHokkienAudio({
      text: "failing line",
      namespace: "stub",
      cache,
      provider: makeFakeHokkienSynth({ fail: "provider exploded" }),
    });
    assert.equal(out.status, "partial");
    assert.deepEqual(out.missingAudio, ["hokkien"]);
    assert.equal(out.bytes, null);
    assert.match(out.failureReason ?? "", /provider exploded/);
    assert.equal(cache.puts.live, 0);
    assert.equal(cache.puts.stub, 0, "a failed synthesis caches nothing");
  });

  it("an empty text, a hosted-URL claim or a byte-less live run are all refused", async () => {
    const cache = new InMemoryAudioCache();
    await assert.rejects(
      () => synthesizeHokkienAudio({ text: "", namespace: "stub", cache, provider: makeFakeHokkienSynth() }),
      /refusing to synthesize silent or placeholder audio/,
    );
    const urlClaim = await synthesizeHokkienAudio({
      text: "claims a url",
      namespace: "stub",
      cache,
      provider: makeFakeHokkienSynth({ audioUrl: `${WORKER_ENDPOINT}/clip.wav` }),
    });
    assert.equal(urlClaim.status, "partial");
    assert.match(urlClaim.failureReason ?? "", /serves no hosted audio/);
    const noBytes = await synthesizeHokkienAudio({ text: "live no bytes", namespace: "live", cache, provider: makeFakeHokkienSynth() });
    assert.equal(noBytes.status, "partial");
    assert.match(noBytes.failureReason ?? "", /refusing to fabricate audio/);
    assert.equal(noBytes.stub, false);
  });

  it("a cache read or write failure fails closed instead of skipping", async () => {
    const broken = new InMemoryAudioCache();
    Object.defineProperty(broken, "get", {
      value: async () => {
        throw new Error("cache unreadable");
      },
    });
    await assert.rejects(
      () => synthesizeHokkienAudio({ text: "x", namespace: "live", cache: broken, provider: makeFakeHokkienSynth({ bytes: () => SPEECH_BYTES }) }),
      /cache read failed \(fail closed, no silent skip\)/,
    );
    const halfBroken = new InMemoryAudioCache();
    Object.defineProperty(halfBroken, "put", {
      value: async () => {
        throw new Error("cache unwritable");
      },
    });
    await assert.rejects(
      () => synthesizeHokkienAudio({ text: "y", namespace: "live", cache: halfBroken, provider: makeFakeHokkienSynth({ bytes: () => SPEECH_BYTES }) }),
      /cache write failed \(fail closed, nothing half-cached\)/,
    );
  });

  it("the live namespace keeps real bytes and stub:false provenance, reachable by the audio route", async () => {
    const cache = new InMemoryAudioCache();
    const out = await synthesizeHokkienAudio({
      text: "live hokkien",
      namespace: "live",
      cache,
      provider: makeFakeHokkienSynth({ bytes: () => SPEECH_BYTES }),
    });
    assert.equal(out.status, "done");
    assert.equal(out.stub, false);
    assert.equal(out.namespace, "live");
    assert.deepEqual(Array.from(out.bytes ?? new Uint8Array()), Array.from(SPEECH_BYTES));
    assert.equal(cache.puts.live, 1);
    const blob = await makeCacheAudioSource(cache).lookup(out.cacheKey);
    if (blob === null) assert.fail("bytes cached under the live namespace must be reachable by the audio route");
    assert.equal(blob.contentType, "audio/wav");
  });

  it("Hokkien keys never collide with English stub-TTS keys", () => {
    const hk = cacheAudioKey("same words", HOKKIEN_VOICE_ID, HOKKIEN_TTS_MODEL);
    const en = cacheAudioKey("same words", "mortimer", "inworld-tts-flash");
    assert.match(hk, /^[0-9a-f]{64}$/);
    assert.notEqual(hk, en);
    assert.notEqual(hk, cacheAudioKey("same words ", HOKKIEN_VOICE_ID, HOKKIEN_TTS_MODEL));
  });

  it("the unreachable live synth still refuses pre-dispatch, so the gate releases", async () => {
    const spend = new InMemoryFakeSpend(5);
    const out = await synthesizeHokkienAudio({
      text: "live attempt",
      namespace: "live",
      cache: new InMemoryAudioCache(),
      provider: new UnreachableLiveHokkienSynth(),
      spend: { store: spend, estimatedCostUsd: 0.5, label: "b5e-refusal" },
    });
    assert.equal(out.status, "partial");
    assert.deepEqual(out.missingAudio, ["hokkien"]);
    assert.match(out.failureReason ?? "", /live_refused/);
    assert.equal(spend.totals().spentUsd, 0, "a provably pre-dispatch refusal is never billed");
    assert.equal(spend.totals().reservedUsd, 0, "and its hold is released");
  });
});
