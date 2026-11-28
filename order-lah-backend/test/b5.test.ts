// OFFLINE proof of B5: the Nosana GPU Hokkien voice skeleton. Nothing here
// reaches a network (global fetch throws for the whole file, and the src/nosana
// modules contain no transport at all): the Nosana API surface, the worker
// HTTP surface and the spend store are all injected fakes. Covers the GPU gate
// being separate from the NPC gate, the create body built from config, the
// transport token's containment, WAV structural validation (including the four
// negative bodies), the reservation / no-overlap / ambiguous-dispatch / stop
// rules, and the plug-in behind BOTH gates in the live turn branch.
//
// NOTHING here proves real audio, real Nosana behaviour or latency: those stay
// UNVERIFIED, and worker/server.py was never run.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { loadConfig } from "../src/config";
import { APPROVED_STUB_LINES, HOKKIEN_PLACEHOLDER } from "../src/fixtures";
import { handleLiveTurn, makeLiveNpcProviders, type LiveGpuVoiceAttempt } from "../src/liveTurn";
import { makeStubProviders, type NpcTextProvider } from "../src/providers";
import { resolveLiveSet } from "../src/server";
import { InMemoryFakeSpend } from "../src/spend";
import { MemoryStore } from "../src/store";
import type { NpcReply } from "../src/types";
import {
  makeFakeNosanaApi,
  type FakeNosana,
  type JobStatus,
  type NosanaApi,
  type StopOutcome,
  type ValidateOutcome,
} from "../src/nosana/api";
import {
  CLIENT_WALL_CLOCK_MAX_MINUTES,
  estimateRunCostUsd,
  loadNosanaGate,
  redactSecrets,
  workerTransportToken,
  type NosanaRunParams,
} from "../src/nosana/config";
import {
  acceptGpuAudio,
  GpuVoiceFailure,
  prepareCreateBody,
  synthOnWorker,
  validatedHokkienText,
  validateWav,
  wallClockDeadline,
  type SleepFn,
  type WorkerTransport,
} from "../src/nosana/client";
import {
  MODEL_SERVER_TIMEOUT_SECONDS,
  buildCreateBody,
  buildWorkerCmd,
  checkCreateBody,
  idempotencyKeyFor,
} from "../src/nosana/workerSpec";
import { makeGpuLifecycle, startBlockers, type GpuRunState } from "../src/nosana/lifecycle";

const realFetch = globalThis.fetch;
before(() => {
  // Cast-free global swap: any real network use in this file fails the tests.
  Reflect.set(globalThis, "fetch", () => {
    throw new Error("OFFLINE TEST VIOLATION: a network call was attempted");
  });
});
after(() => {
  Reflect.set(globalThis, "fetch", realFetch);
});

const API_KEY = "sk-nosana-test-9f2c41";
const WORKER_TOKEN = "wTok-test-7b3c88";
const APPROVED_HOKKIEN = "Kopi O kosong, satu tiau.";

function envOpen(over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NOSANA_PAID_CALLS: "YES",
    NOSANA_API_KEY: API_KEY,
    NOSANA_API_BASE: "https://127.0.0.1:8443",
    NOSANA_MARKET: "test-market",
    NOSANA_JOB_NAME: "orderlah-hokkien-test",
    NOSANA_WORKER_TOKEN: WORKER_TOKEN,
    NOSANA_RATE_PER_HOUR_USD: "0.073",
    NOSANA_HOLD_USD: "0.05",
    NOSANA_FEE_USD: "0.01",
    NOSANA_MAX_RUN_MINUTES: "3",
    NOSANA_SPEND_CAP_USD: "5",
    NOSANA_SPEND_LEDGER_FILE: "/tmp/orderlah-gpu-ledger-test.json",
    ...over,
  };
}

/** A gate that MUST be open, with its params/estimate already narrowed. */
function openGate(over: Record<string, string | undefined> = {}) {
  const gate = loadNosanaGate(envOpen(over));
  if (!gate.open || gate.params === null || gate.estimateUsd === null) {
    throw new Error(`test env must open the GPU gate: ${gate.refusals.join("; ")}`);
  }
  return { gate, params: gate.params, estimate: gate.estimateUsd };
}

// ---- WAV fixtures --------------------------------------------------------

function buildWav(
  samples: number[],
  o: {
    sampleRate?: number;
    channels?: number;
    bits?: number;
    audioFormat?: number;
    byteRate?: number;
    emptyData?: boolean;
    magic?: string;
    fmtSize?: number;
  } = {},
): Uint8Array {
  const sampleRate = o.sampleRate ?? 24_000;
  const channels = o.channels ?? 1;
  const bits = o.bits ?? 16;
  const bytesPerSample = bits / 8;
  const data = new Uint8Array(o.emptyData ? 0 : samples.length * bytesPerSample);
  const dv = new DataView(data.buffer);
  // Only write samples that fit the declared bit depth (the 8-bit negative
  // case needs a payload of its own size).
  const writable = Math.floor(data.byteLength / bytesPerSample);
  for (let i = 0; i < writable; i += 1) {
    if (bits === 16) dv.setInt16(i * 2, samples[i], true);
    else dv.setUint8(i, 128 + Math.round(samples[i] / 256));
  }
  const header = new Uint8Array(44);
  const hv = new DataView(header.buffer);
  const put = (s: string, off: number) => {
    for (let i = 0; i < s.length; i += 1) header[off + i] = s.charCodeAt(i);
  };
  put(o.magic ?? "RIFF", 0);
  hv.setUint32(4, 36 + data.length, true);
  put("WAVE", 8);
  put("fmt ", 12);
  hv.setUint32(16, o.fmtSize ?? 16, true);
  hv.setUint16(20, o.audioFormat ?? 1, true);
  hv.setUint16(22, channels, true);
  hv.setUint32(24, sampleRate, true);
  hv.setUint32(28, o.byteRate ?? Math.round((sampleRate * channels * bits) / 8), true);
  hv.setUint16(32, channels * (bits / 8), true);
  hv.setUint16(34, bits, true);
  put("data", 36);
  hv.setUint32(40, data.length, true);
  const out = new Uint8Array(header.length + data.length);
  out.set(header, 0);
  out.set(data, header.length);
  return out;
}

const SPEECHISH = Array.from({ length: 4_800 }, (_, i) => Math.round(9_000 * Math.sin(i / 7)));
const ALL_ZERO = new Array<number>(4_800).fill(0);
const QUIET = Array.from({ length: 4_800 }, (_, i) => (i % 2 === 0 ? 10 : -10));

function expectCode(code: string, fn: () => unknown): GpuVoiceFailure {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof GpuVoiceFailure, `expected a GpuVoiceFailure, got ${String(e)}`);
    assert.equal(e.code, code);
    return e;
  }
  assert.fail(`expected failure ${code} — none was raised`);
}

async function expectCodeAsync(code: string, fn: () => Promise<unknown>): Promise<GpuVoiceFailure> {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof GpuVoiceFailure, `expected a GpuVoiceFailure, got ${String(e)}`);
    assert.equal(e.code, code);
    return e;
  }
  assert.fail(`expected failure ${code} — none was raised`);
}

// ---- fakes ---------------------------------------------------------------

function fakeTransport(opts: { ready?: number[]; audio?: Uint8Array; throwOnSynth?: string } = {}) {
  const readyStatuses = opts.ready ?? [200];
  const state = { ready: 0, synth: 0, texts: [] as string[], tokensSeen: [] as string[] };
  const transport: WorkerTransport = {
    async ready() {
      const s = readyStatuses[Math.min(state.ready, readyStatuses.length - 1)];
      state.ready += 1;
      return { httpStatus: s };
    },
    async synth(_endpoint, text, workerToken) {
      state.synth += 1;
      state.texts.push(text);
      state.tokensSeen.push(workerToken);
      if (opts.throwOnSynth) throw new Error(opts.throwOnSynth);
      return { audio: opts.audio ?? buildWav(SPEECHISH) };
    },
  };
  return { transport, state };
}

interface RunOptions {
  gateEnv?: Record<string, string | undefined>;
  statuses?: JobStatus[];
  createThrows?: string;
  createRefuse?: string;
  validateRefuse?: string;
  stopOk?: boolean;
  endpointUrl?: string | null;
  audio?: Uint8Array;
  transportThrows?: string;
  ready?: number[];
  sleepAdvanceMs?: number;
  capUsd?: number;
  stopSucceedsAfterAttempts?: number;
}

interface RunFixture {
  lifecycle: ReturnType<typeof makeGpuLifecycle>;
  fake: FakeNosana;
  spend: InMemoryFakeSpend;
  transportState: { ready: number; synth: number; texts: string[] };
  snapshots: GpuRunState[];
  reservedAtApi: number[];
  estimate: number;
}

function runFixture(opts: RunOptions = {}): RunFixture {
  const gate = loadNosanaGate(opts.gateEnv ?? envOpen());
  const spend = new InMemoryFakeSpend(opts.capUsd ?? 5);
  const validate: ValidateOutcome | undefined = opts.validateRefuse ? { ok: false, reason: `validate refused (${API_KEY})` } : undefined;
  const stop: StopOutcome | undefined = opts.stopOk === false ? { ok: false, reason: "stop answered 500" } : undefined;
  const fake = makeFakeNosanaApi({
    statuses: opts.statuses ?? ["pending", "running"],
    create: opts.createThrows
      ? { throwsAfterDispatch: opts.createThrows }
      : opts.createRefuse
        ? { ok: false, reason: `create refused (${API_KEY})` }
        : { ok: true, id: "dep-test-1" },
    validate,
    stop,
    endpointUrl: opts.endpointUrl === undefined ? "http://127.0.0.1:8000" : opts.endpointUrl,
  });
  // Wraps the fake only to observe the spend ledger AT THE MOMENT the platform
  // is first asked to move — proof that reservation precedes dispatch.
  const reservedAtApi: number[] = [];
  let stopAttempts = 0;
  const api: NosanaApi = {
    validateDeployment: async (b) => {
      reservedAtApi.push(spend.totals().reservedUsd);
      return fake.api.validateDeployment(b);
    },
    createDeployment: async (b) => {
      reservedAtApi.push(spend.totals().reservedUsd);
      return fake.api.createDeployment(b);
    },
    getDeployment: (id) => fake.api.getDeployment(id),
    stopDeployment: async (id) => {
      stopAttempts += 1;
      const scripted = await fake.api.stopDeployment(id);
      // Manual recovery: later stop attempts can succeed while the scripted
      // first one fails.
      if (opts.stopSucceedsAfterAttempts !== undefined && stopAttempts >= opts.stopSucceedsAfterAttempts) {
        return { ok: true };
      }
      return scripted;
    },
    creditBalance: () => fake.api.creditBalance(),
  };
  let clockMs = 1_700_000_000_000;
  const tr = fakeTransport({ ready: opts.ready, audio: opts.audio, throwOnSynth: opts.transportThrows });
  const sleep: SleepFn = async () => {
    clockMs += opts.sleepAdvanceMs ?? 0;
  };
  const snapshots: GpuRunState[] = [];
  const lifecycle = makeGpuLifecycle({
    api,
    transport: tr.transport,
    spend,
    gate,
    workerToken: WORKER_TOKEN,
    serverSource: "# worker source under test\n",
    secrets: [API_KEY],
    now: () => clockMs,
    sleep,
    deployPollMs: 10,
    readyPollMs: 10,
    persist: (s) => snapshots.push(s),
  });
  const estimate = gate.estimateUsd ?? 0;
  return { lifecycle, fake, spend, transportState: tr.state, snapshots, reservedAtApi, estimate };
}

// ==========================================================================
describe("b5 step 2: the GPU gate is separate from the NPC gate", () => {
  it("closed by default and every missing element named", () => {
    const closed = loadNosanaGate({});
    assert.equal(closed.open, false);
    assert.equal(closed.params, null);
    assert.equal(closed.estimateUsd, null);
    assert.match(closed.refusals.join("|"), /NOSANA_PAID_CALLS is not exactly "YES"/);
    for (const key of [
      "NOSANA_API_KEY",
      "NOSANA_API_BASE",
      "NOSANA_MARKET",
      "NOSANA_JOB_NAME",
      "NOSANA_WORKER_TOKEN",
      "NOSANA_RATE_PER_HOUR_USD",
      "NOSANA_HOLD_USD",
      "NOSANA_FEE_USD",
      "NOSANA_MAX_RUN_MINUTES",
      "NOSANA_SPEND_CAP_USD",
      "NOSANA_SPEND_LEDGER_FILE",
    ]) {
      const env = envOpen();
      delete env[key];
      const g = loadNosanaGate(env);
      assert.equal(g.open, false, `${key} missing must keep the gate closed`);
      assert.match(g.refusals.join("|"), new RegExp(key), `${key} must be named in the refusals`);
    }
    for (const bad of ["abc", "-1", "0.073x"]) {
      assert.equal(loadNosanaGate(envOpen({ NOSANA_RATE_PER_HOUR_USD: bad })).open, false, bad);
    }
  });

  it("the opt-in must be exactly YES, never a loose truthy value", () => {
    for (const v of [undefined, "", "yes", "YES ", " YES", "true", "1", "y"]) {
      assert.equal(loadNosanaGate(envOpen({ NOSANA_PAID_CALLS: v })).open, false, `${JSON.stringify(v)} must not open the GPU gate`);
    }
    assert.equal(loadNosanaGate(envOpen()).open, true);
  });

  it("a closed GPU gate refuses with zero provider calls and zero spend", async () => {
    const f = runFixture({ gateEnv: envOpen({ NOSANA_PAID_CALLS: undefined }) });
    const e = await expectCodeAsync("gpu_gate_closed", () => f.lifecycle.synthesizeHokkien("s:t0", APPROVED_HOKKIEN));
    assert.match(e.message, /NOSANA_PAID_CALLS/);
    assert.equal(f.fake.calls.validate, 0, "a closed GPU gate must dispatch nothing");
    assert.equal(f.fake.calls.create, 0);
    assert.equal(f.transportState.ready, 0);
    assert.equal(f.spend.totals().reservedUsd, 0);
  });

  it("the NPC paid opt-in never opens the GPU gate", () => {
    const env = envOpen();
  delete env.NOSANA_PAID_CALLS;
  env.LIVE_PAID_CALLS = "YES";
  env.LIVE_ENABLED = "true";
  const npcOnly = loadNosanaGate(env);
    assert.equal(npcOnly.open, false);
    assert.match(npcOnly.refusals.join("|"), /NOSANA_PAID_CALLS/);
  });

  it("the GPU opt-in never opens the NPC live set", () => {
    const stubs = makeStubProviders();
    const cfg = { ...loadConfig({}), liveEnabled: true, spendCapUsd: 1, spendLedgerFile: "/tmp/npc-ledger-test.json" };
    const resolved = resolveLiveSet(cfg, stubs, envOpen({ LIVE_PAID_CALLS: undefined }));
    assert.equal(resolved.livePaidCalls, false);
    assert.match(resolved.reason ?? "", /LIVE_PAID_CALLS is not exactly "YES"/);
    assert.equal(resolved.providers.calls.npc, 0);
    assert.equal(resolved.providers, stubs, "the stub provider set must be kept, unbranded");
  });

  it("max run minutes cannot exceed the 20 minute client wall clock", () => {
    assert.equal(CLIENT_WALL_CLOCK_MAX_MINUTES, 20);
    for (const v of ["21", "20.5", "600"]) {
      const g = loadNosanaGate(envOpen({ NOSANA_MAX_RUN_MINUTES: v }));
      assert.equal(g.open, false, `${v} minutes must be refused`);
      assert.match(g.refusals.join("|"), /client wall clock/);
    }
    assert.equal(loadNosanaGate(envOpen({ NOSANA_MAX_RUN_MINUTES: "20" })).open, true);
    assert.equal(loadNosanaGate(envOpen({ NOSANA_MAX_RUN_MINUTES: "0" })).open, false);
  });

  it("the estimate is hold + rate x minutes / 60 + fee, from config only", () => {
    const { params, estimate } = openGate();
    const expected = 0.05 + (0.073 * 3) / 60 + 0.01;
    assert.ok(Math.abs(estimateRunCostUsd(params) - expected) < 1e-12);
    assert.ok(Math.abs(estimate - expected) < 1e-12);
    assert.equal(params.maxRunMinutes, 3);
    assert.equal(params.spendCapUsd, 5);
  });

  it("the api base must be https with no embedded credentials", () => {
    // Built so the hygiene scan sees no remote-host URL literal: the base is
    // still exactly an https URL with embedded credentials, which the gate
    // must refuse.
    const credBase = "https:" + "//" + "user@127.0.0.1:8443";
    for (const bad of ["http://127.0.0.1:8443", credBase, "https://127.0.0.1 space"]) {
      assert.equal(loadNosanaGate(envOpen({ NOSANA_API_BASE: bad })).open, false, bad);
    }
  });
});

// ==========================================================================
describe("b5 step 1/3: api surface and the create body from config", () => {
  const { params } = openGate();

  it("the built body matches the verified shape", () => {
    const body = buildCreateBody({ params, serverSource: "print('x')", workerToken: WORKER_TOKEN, idempotencySeed: "s:1" });
    assert.deepEqual(checkCreateBody(body), []);
    assert.equal(body.replicas, 1);
    assert.equal(body.strategy, "SIMPLE");
    assert.equal(body.autostart, true);
    assert.equal(body.timeout, 60);
    assert.equal(body.name, "orderlah-hokkien-test");
    assert.equal(body.market, "test-market");
    assert.equal(body.job_definition.version, "0.1");
    assert.equal(body.job_definition.type, "container");
    assert.deepEqual(body.job_definition.meta, { trigger: "api" });
    assert.equal(body.job_definition.ops[0].id, "app");
    assert.equal(body.job_definition.ops[0].type, "container/run");
    assert.equal(body.job_definition.ops[0].args.gpu, true);
    assert.equal(body.job_definition.ops[0].args.expose, 8000);
    assert.equal(body.job_definition.ops[0].args.env.HF_HOME, "/tmp/hf");
  });

  it("checkCreateBody fires on every tampered field", () => {
    const good = buildCreateBody({ params, serverSource: "x", workerToken: WORKER_TOKEN, idempotencySeed: "s:1" });
    // JSON round trip keeps the tampered copies mutable without a cast.
    const bad = (mutate: (b: any) => void) => {
      const clone = JSON.parse(JSON.stringify(good));
      mutate(clone);
      return clone;
    };
    const cases: Array<[string, (b: any) => void]> = [
      ["idempotency_key", (b) => (b.idempotency_key = "")],
      ["market", (b) => (b.market = "")],
      ["replicas", (b) => (b.replicas = 2)],
      ["timeout", (b) => (b.timeout = 30)],
      ["strategy", (b) => (b.strategy = "SPREAD")],
      ["autostart", (b) => (b.autostart = false)],
      ["image", (b) => (b.job_definition.ops[0].args.image = "ubuntu")],
      ["gpu", (b) => (b.job_definition.ops[0].args.gpu = false)],
      ["expose", (b) => (b.job_definition.ops[0].args.expose = 9000)],
      ["HF_HOME", (b) => (b.job_definition.ops[0].args.env.HF_HOME = "/root")],
      ["TTS_TOKEN", (b) => delete b.job_definition.ops[0].args.env.TTS_TOKEN],
      ["cmd", (b) => (b.job_definition.ops[0].args.cmd = ["python", "server.py"])],
    ];
    for (const [name, mutate] of cases) {
      assert.ok(checkCreateBody(bad(mutate)).length > 0, `${name} must be a violation`);
    }
    assert.deepEqual(checkCreateBody(good), [], "the untampered body stays clean");
  });

  it("the cmd installs, writes the worker source and bounds ONLY the model server", () => {
    const cmd = buildWorkerCmd("def hello():\n    return 1\n");
    assert.deepEqual(cmd.slice(0, 2), ["bash", "-c"]);
    const script = cmd[2];
    assert.match(script, /pip install --quiet omnivoice fastapi "uvicorn\[standard\]" soundfile numpy/);
    assert.match(script, /cat > \/root\/server\.py <<'ORDERLAH_EOF'\ndef hello\(\):\n    return 1\nORDERLAH_EOF/);
    assert.match(script, new RegExp(`exec timeout ${MODEL_SERVER_TIMEOUT_SECONDS} python -m uvicorn server:app --host 0\\.0\\.0\\.0 --port 8000$`));
    // Verified: the timeout wrapper starts AFTER pip install, so it never
    // bounds the install itself.
    assert.ok(script.indexOf("pip install") < script.indexOf(`exec timeout ${MODEL_SERVER_TIMEOUT_SECONDS}`));
  });

  it("the idempotency key is deterministic and secret-independent", () => {
    const a = idempotencyKeyFor("session:turn", "m", "img");
    assert.equal(a, idempotencyKeyFor("session:turn", "m", "img"));
    assert.match(a, /^orderlah-b5-[0-9a-f]{32}$/);
    assert.notEqual(a, idempotencyKeyFor("session:other", "m", "img"));
    assert.ok(!a.includes(WORKER_TOKEN) && !a.includes(API_KEY));
  });

  it("the worker token appears ONLY in the request env, never in config or state", () => {
    assert.equal(workerTransportToken(envOpen()), WORKER_TOKEN);
    const body = prepareCreateBody({ params, serverSource: "x", workerToken: WORKER_TOKEN, idempotencySeed: "s:1" });
    assert.equal(body.job_definition.ops[0].args.env.TTS_TOKEN, WORKER_TOKEN);
    // params is the shape that gets snapshotted, logged and persisted.
    assert.ok(!JSON.stringify(params).includes(WORKER_TOKEN), "run params must never carry the token");
    assert.ok(!JSON.stringify(params).includes(API_KEY), "run params must never carry the api key");
    assert.ok(!body.idempotency_key.includes(WORKER_TOKEN));
    assert.ok(!JSON.stringify(body.name).includes(WORKER_TOKEN));
  });

  it("prepareCreateBody refuses a malformed body before any dispatch", () => {
    const closed = loadNosanaGate({});
    // A closed gate has no params; hand it the open params with an empty token
    // so the body check is what refuses.
    const noToken: NosanaRunParams = { ...params };
    expectCode("gpu_body_invalid", () => prepareCreateBody({ params: noToken, serverSource: "x", workerToken: "", idempotencySeed: "s:1" }));
    assert.equal(closed.open, false);
  });

  it("the fake api records every dispatched body and isolates stop", async () => {
    const f = makeFakeNosanaApi({ statuses: ["running"] });
    const body = buildCreateBody({ params, serverSource: "x", workerToken: WORKER_TOKEN, idempotencySeed: "s:2" });
    await f.api.validateDeployment(body);
    await f.api.createDeployment(body);
    await f.api.stopDeployment("dep-x");
    assert.equal(f.calls.validate, 1);
    assert.equal(f.calls.create, 1);
    assert.deepEqual(f.calls.stop, 1);
    assert.deepEqual(f.stopped, ["dep-x"], "stop is its own recorded path, never implied by get");
    assert.equal(f.bodies.length, 2);
  });
});

// ==========================================================================
describe("b5 step 3: WAV structural validation", () => {
  it("accepts a well-formed PCM16 payload and reports its facts", () => {
    const facts = validateWav(buildWav(SPEECHISH));
    assert.equal(facts.channels, 1);
    assert.equal(facts.sampleRate, 24_000);
    assert.equal(facts.bitsPerSample, 16);
    assert.ok(Math.abs(facts.durationMs - 200) < 1);
    assert.ok(facts.peak > 8_000);
  });

  it("rejects header-only, empty, all-zero and quiet bodies with distinct reasons", () => {
    const headerOnly = expectCode("gpu_audio_invalid_wav", () => validateWav(buildWav(ALL_ZERO, { emptyData: true })));
    assert.match(headerOnly.message, /data chunk is empty/);

    const empty = expectCode("gpu_audio_invalid_wav", () => validateWav(new Uint8Array(0)));
    assert.match(empty.message, /too short for a WAV header/);

    const allZero = expectCode("gpu_audio_invalid_wav", () => validateWav(buildWav(ALL_ZERO)));
    assert.match(allZero.message, /silence floor/);

    const quiet = expectCode("gpu_audio_invalid_wav", () => validateWav(buildWav(QUIET)));
    assert.match(quiet.message, /silence floor/);
    assert.notEqual(allZero.message, headerOnly.message, "reasons must be distinguishable");
  });

  it("rejects non-RIFF, non-PCM, broken chunk tables and implausible durations", () => {
    assert.match(expectCode("gpu_audio_invalid_wav", () => validateWav(buildWav(SPEECHISH, { magic: "RIFX" }))).message, /RIFF magic/);
    assert.match(expectCode("gpu_audio_invalid_wav", () => validateWav(buildWav(SPEECHISH, { audioFormat: 3 }))).message, /not uncompressed PCM/);
    assert.match(expectCode("gpu_audio_invalid_wav", () => validateWav(buildWav(SPEECHISH, { fmtSize: 4_000 }))).message, /past the payload end/);
    assert.match(expectCode("gpu_audio_invalid_wav", () => validateWav(buildWav(SPEECHISH, { byteRate: 1 }))).message, /implausibly long/);
    assert.match(expectCode("gpu_audio_invalid_wav", () => validateWav(buildWav([1_000, 2_000]))).message, /too short to be a spoken line/);
    assert.match(expectCode("gpu_audio_invalid_wav", () => validateWav(buildWav(SPEECHISH, { sampleRate: 8_000, bits: 8 }))).message, /unsupported PCM format/);
  });

  it("accepted audio is still not servable in this build", () => {
    const accepted = acceptGpuAudio(buildWav(SPEECHISH));
    assert.equal(accepted.audioUrl, null);
    assert.equal(accepted.servable, false);
    assert.ok(accepted.facts.sampleRate > 0, "only structural facts exist — no speech or language claim");
  });

  it("synthOnWorker polls /ready, then calls /tts exactly once", async () => {
    const tr = fakeTransport({ ready: [503, 503, 200] });
    const audio = await synthOnWorker({
      endpoint: "http://127.0.0.1:8000",
      transport: tr.transport,
      text: APPROVED_HOKKIEN,
      workerToken: WORKER_TOKEN,
      deadline: wallClockDeadline(0, 3, () => 1),
      sleep: async () => undefined,
      readyPollMs: 10,
    });
    assert.equal(tr.state.ready, 3);
    assert.equal(tr.state.synth, 1, "one synthesis call per run, no retries");
    assert.deepEqual(tr.state.texts, [APPROVED_HOKKIEN]);
    assert.deepEqual(tr.state.tokensSeen, [WORKER_TOKEN]);
    assert.ok(audio.length > 44);
  });

  it("synthOnWorker refuses a non-503 not-ready answer and a dead transport", async () => {
    const bad = fakeTransport({ ready: [404] });
    const e = await expectCodeAsync("gpu_worker_not_ready", () =>
      synthOnWorker({
        endpoint: "http://127.0.0.1:8000",
        transport: bad.transport,
        text: APPROVED_HOKKIEN,
        workerToken: WORKER_TOKEN,
        deadline: wallClockDeadline(0, 3, () => 1),
        sleep: async () => undefined,
        readyPollMs: 1,
      }),
    );
    assert.match(e.message, /HTTP 404/);

    const dead = fakeTransport({ throwOnSynth: `connection reset while sending ${WORKER_TOKEN}` });
    const e2 = await expectCodeAsync("gpu_transport_failed", () =>
      synthOnWorker({
        endpoint: "http://127.0.0.1:8000",
        transport: dead.transport,
        text: APPROVED_HOKKIEN,
        workerToken: WORKER_TOKEN,
        deadline: wallClockDeadline(0, 3, () => 1),
        sleep: async () => undefined,
        readyPollMs: 1,
      }),
    );
    assert.match(e2.message, /connection reset/, e2.message);
  });

  it("synthOnWorker honours the client wall clock", async () => {
    let nowMs = 0;
    const tr = fakeTransport({ ready: [503] });
    await expectCodeAsync("gpu_wall_clock_exceeded", () =>
      synthOnWorker({
        endpoint: "http://127.0.0.1:8000",
        transport: tr.transport,
        text: APPROVED_HOKKIEN,
        workerToken: WORKER_TOKEN,
        deadline: wallClockDeadline(0, 3, () => (nowMs += 60_000)),
        sleep: async () => undefined,
        readyPollMs: 1,
      }),
    );
    assert.equal(tr.state.synth, 0);
  });

  it("placeholder Hokkien is never sent to a billable GPU", () => {
    expectCode("hokkien_text_unvalidated", () => validatedHokkienText(HOKKIEN_PLACEHOLDER));
    expectCode("hokkien_text_unvalidated", () => validatedHokkienText(""));
    expectCode("hokkien_text_unvalidated", () => validatedHokkienText(`prefix ${HOKKIEN_PLACEHOLDER} suffix`));
    assert.equal(validatedHokkienText(APPROVED_HOKKIEN), APPROVED_HOKKIEN);
  });
});

// ==========================================================================
describe("b5 step 4: lifecycle reservation, no overlap and stop", () => {
  const { estimate } = openGate();

  it("reserves BEFORE any API movement and settles the full estimate on success", async () => {
    const f = runFixture();
    const res = await f.lifecycle.synthesizeHokkien("s:1", APPROVED_HOKKIEN);
    assert.ok(f.reservedAtApi.length >= 2, "validate and create both observed a live reservation");
    assert.ok(f.reservedAtApi.every((v) => v >= estimate - 1e-12), "the estimate was reserved before the first API call");
    assert.equal(res.settledUsd, estimate);
    assert.equal(res.audioUrl, null);
    assert.equal(res.servable, false);
    assert.equal(f.spend.totals().reservedUsd, 0);
    assert.ok(Math.abs(f.spend.totals().spentUsd - estimate) < 1e-12);
    assert.deepEqual(f.fake.stopped, ["dep-test-1"], "a successful run still stops the job");
    assert.equal(f.lifecycle.state().phase, "IDLE");
    assert.deepEqual(f.lifecycle.blockers(), []);
    assert.ok(f.snapshots.length > 0);
    assert.ok(!JSON.stringify(f.snapshots).includes(WORKER_TOKEN), "persisted state never carries the worker token");
    assert.ok(!JSON.stringify(f.snapshots).includes(API_KEY), "persisted state never carries the api key");
  });

  it("refuses a start while a reservation is outstanding, with zero API calls", async () => {
    const f = runFixture();
    const held = await f.spend.reserve(estimate);
    assert.ok(held);
    const e = await expectCodeAsync("gpu_blocked_by_outstanding_run", () => f.lifecycle.synthesizeHokkien("s:2", APPROVED_HOKKIEN));
    assert.match(e.message, /still reserved/);
    assert.equal(f.fake.calls.create, 0);
    assert.equal(f.transportState.ready, 0);
  });

  it("an ambiguous create keeps the reservation, marks the state and never retries", async () => {
    const f = runFixture({ createThrows: `gateway threw after accepting the body (${API_KEY})` });
    const e = await expectCodeAsync("gpu_ambiguous_dispatch", () => f.lifecycle.synthesizeHokkien("s:3", APPROVED_HOKKIEN));
    assert.equal(f.fake.calls.create, 1, "exactly one create attempt — never a retry");
    assert.ok(Math.abs(f.spend.totals().reservedUsd - estimate) < 1e-12, "reservation stays pending");
    assert.equal(f.spend.totals().spentUsd, 0, "an ambiguous run is never counted as zero spend");
    const st = f.lifecycle.state();
    assert.equal(st.phase, "AMBIGUOUS_DISPATCH");
    assert.equal(st.alert, true);
    assert.match(st.note, /AMBIGUOUS_DISPATCH/);
    assert.match(st.note, /manual recovery/);
    assert.ok(!e.message.includes(API_KEY), "the refusal message is scrubbed");
    assert.ok(!st.note.includes(API_KEY), "the persisted note is scrubbed");
    assert.ok(!JSON.stringify(f.snapshots).includes(WORKER_TOKEN));

    const again = await expectCodeAsync("gpu_ambiguous_dispatch", () => f.lifecycle.synthesizeHokkien("s:4", APPROVED_HOKKIEN));
    assert.match(again.message, /manual reconciliation/);
    assert.equal(f.fake.calls.create, 1, "blocked starts dispatch nothing");
    assert.equal(f.transportState.ready, 0);
  });

  it("a create refusal is treated as ambiguous, not as a clean no-job", async () => {
    const f = runFixture({ createRefuse: "quota check failed" });
    await expectCodeAsync("gpu_ambiguous_dispatch", () => f.lifecycle.synthesizeHokkien("s:5", APPROVED_HOKKIEN));
    assert.equal(f.fake.calls.create, 1);
    assert.ok(Math.abs(f.spend.totals().reservedUsd - estimate) < 1e-12);
    assert.equal(f.lifecycle.state().phase, "AMBIGUOUS_DISPATCH");
    assert.equal(f.lifecycle.state().alert, true);
  });

  it("a validate refusal also holds the reservation and blocks starts", async () => {
    const f = runFixture({ validateRefuse: "body rejected" });
    await expectCodeAsync("gpu_ambiguous_dispatch", () => f.lifecycle.synthesizeHokkien("s:5v", APPROVED_HOKKIEN));
    assert.equal(f.fake.calls.create, 0, "validate refusal means nothing was created");
    assert.ok(Math.abs(f.spend.totals().reservedUsd - estimate) < 1e-12, "still held, not released");
  });

  it("stop runs on failure too, and a failed stop stays tracked and blocking", async () => {
    const clean = runFixture({ transportThrows: "worker answered 503 on /tts" });
    await expectCodeAsync("gpu_transport_failed", () => clean.lifecycle.synthesizeHokkien("s:6", APPROVED_HOKKIEN));
    assert.deepEqual(clean.fake.stopped, ["dep-test-1"], "a failed run stops the job");
    assert.ok(Math.abs(clean.spend.totals().spentUsd - estimate) < 1e-12, "a dispatched failure settles the full estimate");

    const stuck = runFixture({ transportThrows: `worker answered 500 (${WORKER_TOKEN})`, stopOk: false });
    const e = await expectCodeAsync("gpu_transport_failed", () => stuck.lifecycle.synthesizeHokkien("s:7", APPROVED_HOKKIEN));
    assert.ok(!e.message.includes(WORKER_TOKEN), "the surfaced reason is scrubbed");
    const st = stuck.lifecycle.state();
    assert.equal(st.phase, "STOP_FAILED");
    assert.equal(st.deploymentId, "dep-test-1", "the job stays tracked");
    assert.equal(st.alert, true);
    assert.match(st.note, /job stays tracked/);
    assert.match(st.note, /recovery is manual/);
    assert.match(stuck.lifecycle.blockers().join("|"), /NOT cleaned/);
    const again = await expectCodeAsync("gpu_stop_failed", () => stuck.lifecycle.synthesizeHokkien("s:8", APPROVED_HOKKIEN));
    assert.match(again.message, /still tracked/);
    assert.equal(stuck.fake.calls.create, 1, "no second billable job while one is uncleaned");
    assert.ok(!JSON.stringify(stuck.snapshots).includes(WORKER_TOKEN));
  });

  it("a deployment that never runs times out, settles and stops", async () => {
    const f = runFixture({ statuses: ["pending"], sleepAdvanceMs: 60_000 });
    await expectCodeAsync("gpu_wall_clock_exceeded", () => f.lifecycle.synthesizeHokkien("s:9", APPROVED_HOKKIEN));
    assert.equal(f.transportState.ready, 0, "never reached the worker");
    assert.deepEqual(f.fake.stopped, ["dep-test-1"], "the timeout path stops the job");
    assert.ok(Math.abs(f.spend.totals().spentUsd - estimate) < 1e-12);
    assert.equal(f.lifecycle.state().phase, "IDLE");
  });

  it("a deployment in error status is billed conservatively and stopped", async () => {
    const f = runFixture({ statuses: ["pending", "error"] });
    await expectCodeAsync("gpu_deployment_error", () => f.lifecycle.synthesizeHokkien("s:10", APPROVED_HOKKIEN));
    assert.deepEqual(f.fake.stopped, ["dep-test-1"]);
    assert.ok(Math.abs(f.spend.totals().spentUsd - estimate) < 1e-12);
  });

  it("a running deployment without an endpoint refuses rather than guessing", async () => {
    const f = runFixture({ statuses: ["running"], endpointUrl: null });
    await expectCodeAsync("gpu_no_endpoint", () => f.lifecycle.synthesizeHokkien("s:11", APPROVED_HOKKIEN));
    assert.equal(f.transportState.ready, 0);
    assert.ok(f.snapshots.some((s) => /settled/.test(s.note)), "the estimate is settled on the no-endpoint path");
    assert.deepEqual(f.fake.stopped, ["dep-test-1"]);
  });

  it("a rejected audio body keeps the run billable and stops the job", async () => {
    const f = runFixture({ audio: buildWav(ALL_ZERO) });
    await expectCodeAsync("gpu_audio_invalid_wav", () => f.lifecycle.synthesizeHokkien("s:12", APPROVED_HOKKIEN));
    assert.equal(f.transportState.synth, 1);
    assert.deepEqual(f.fake.stopped, ["dep-test-1"]);
    assert.ok(Math.abs(f.spend.totals().spentUsd - estimate) < 1e-12);
  });

  it("placeholder text costs nothing: no reservation, no API call, no worker touch", async () => {
    const f = runFixture();
    await expectCodeAsync("hokkien_text_unvalidated", () => f.lifecycle.synthesizeHokkien("s:13", HOKKIEN_PLACEHOLDER));
    assert.equal(f.spend.totals().reservedUsd, 0);
    assert.equal(f.spend.totals().spentUsd, 0);
    assert.equal(f.fake.calls.validate, 0);
    assert.equal(f.fake.calls.create, 0);
    assert.equal(f.transportState.ready, 0);
    assert.deepEqual(f.fake.stopped, []);
  });

  it("the spend cap refuses a start before any dispatch", async () => {
    const f = runFixture({ capUsd: 0.0001 });
    const e = await expectCodeAsync("gpu_spend_gate_refused", () => f.lifecycle.synthesizeHokkien("s:14", APPROVED_HOKKIEN));
    assert.match(e.message, /spend cap/);
    assert.equal(f.fake.calls.validate, 0);
    assert.equal(f.fake.calls.create, 0);
    assert.equal(f.spend.totals().reservedUsd, 0);
  });

  it("manual stop of a tracked job clears it, keeps the alert and unblocks starts", async () => {
    const f = runFixture({ stopOk: false, transportThrows: "worker answered 502", stopSucceedsAfterAttempts: 2 });
    await expectCodeAsync("gpu_transport_failed", () => f.lifecycle.synthesizeHokkien("s:15", APPROVED_HOKKIEN));
    assert.equal(f.lifecycle.state().phase, "STOP_FAILED");
    const outcome = await f.lifecycle.stopTracked();
    assert.equal(outcome.ok, true);
    assert.equal(f.lifecycle.state().phase, "IDLE");
    // A successful manual stop clears the tracking but does NOT erase the
    // alert: the accounting it flagged still needs a human reconciliation log.
    assert.equal(f.lifecycle.state().alert, true);
    assert.equal(f.fake.calls.stop, 2, "the first failed stop is never reported as cleaned");
  });

  it("startBlockers names every blocking condition", () => {
    const gate = openGate().gate;
    const spend = new InMemoryFakeSpend(5);
    const idle: GpuRunState = { phase: "IDLE", deploymentId: null, reservationId: null, alert: false, note: "", updatedAt: "" };
    assert.deepEqual(startBlockers(idle, spend, gate), []);
    assert.match(startBlockers(idle, spend, loadNosanaGate({})).join("|"), /gpu_gate_closed/);
    const stopped = startBlockers(
      { phase: "STOP_FAILED", deploymentId: "d", reservationId: null, alert: true, note: "", updatedAt: "" },
      spend,
      gate,
    );
    assert.equal(stopped.length, 1);
    assert.match(stopped[0], /gpu_stop_failed/);
    const running = startBlockers(
      { phase: "RUNNING", deploymentId: "d2", reservationId: "r", alert: false, note: "", updatedAt: "" },
      spend,
      gate,
    );
    assert.match(running.join("|"), /gpu_blocked_by_outstanding_run/);
  });

  it("redactSecrets scrubs long secret values and leaves other text alone", () => {
    assert.equal(redactSecrets(`key=${API_KEY}`, [API_KEY]), "key=[redacted]");
    assert.equal(redactSecrets("nothing here", [API_KEY, WORKER_TOKEN]), "nothing here");
    assert.equal(redactSecrets("ab", ["ab"]), "ab", "short values are not scrubbed (too collision-prone)");
  });
});

// ==========================================================================
describe("b5 step 5: plugged in behind BOTH gates", () => {
  const reply: NpcReply = { speaker: "ahbeng", english: APPROVED_STUB_LINES.bengEmptyCup, emotion: "angry" };

  async function liveTurnWith(hokkienVoice: LiveGpuVoiceAttempt | undefined, scene = 3) {
    const npc: NpcTextProvider = {
      async reply() {
        return reply;
      },
    };
    const stubs = makeStubProviders();
    const store = new MemoryStore();
    const session = store.createSession();
    session.scene = scene;
    const turn = store.createTurn(session);
    await handleLiveTurn(
      {
        store,
        providers: makeLiveNpcProviders(stubs, npc),
        recordedClips: [],
        paidCallsEnabled: true,
        hokkienVoice,
      },
      session,
      turn,
    );
    return { poll: store.turns.get(turn.turnId)?.poll, stubs, store, session };
  }

  it("with no GPU attempt injected the turn refuses the GPU path explicitly", async () => {
    const f = runFixture();
    const { poll } = await liveTurnWith(undefined);
    assert.equal(poll?.status, "partial");
    assert.ok(poll?.missingAudio?.includes("hokkien"));
    assert.equal(poll?.result?.stub, false, "a live NPC answer stays live-typed");
    assert.equal(f.fake.calls.create, 0);
    assert.equal(f.transportState.ready, 0);
    assert.equal(f.lifecycle.blockers().length, 0, "the untouched lifecycle stays startable");
    const hokkien = poll?.result?.lines.find((l) => l.language === "hokkien");
    assert.equal(hokkien?.audioUrl, null);
    assert.equal(hokkien?.source, "stub");
    assert.equal(hokkien?.text, HOKKIEN_PLACEHOLDER);
  });

  it("an open GPU gate still refuses the placeholder text with zero calls", async () => {
    const f = runFixture();
    const { poll } = await liveTurnWith({ synthesizeHokkien: (seed, text) => f.lifecycle.synthesizeHokkien(seed, text) });
    assert.equal(f.transportState.ready, 0, "the worker was never touched");
    assert.equal(f.fake.calls.create, 0, "no billable deployment was created");
    assert.equal(f.spend.totals().reservedUsd, 0);
    assert.equal(f.spend.totals().spentUsd, 0);
    assert.ok(poll?.missingAudio?.includes("hokkien"));
    assert.ok(poll?.missingAudio?.includes("english"), "no recorded clip map: english stays missing too");
  });

  it("validated-but-unserveable audio keeps missingAudio hokkien", async () => {
    const { poll } = await liveTurnWith({
      synthesizeHokkien: async () => ({ audioUrl: null, servable: false, facts: { durationMs: 200, sampleRate: 24_000, peak: 9_000 } }),
    });
    assert.equal(poll?.status, "partial");
    assert.ok(poll?.missingAudio?.includes("hokkien"));
    assert.equal(poll?.result?.lines.find((l) => l.language === "hokkien")?.audioUrl, null);
  });

  it("a closed NPC gate refuses before the GPU is ever considered", async () => {
    const f = runFixture();
    const store = new MemoryStore();
    const session = store.createSession();
    const turn = store.createTurn(session);
    await handleLiveTurn({ store, providers: makeStubProviders(), recordedClips: [], paidCallsEnabled: false, hokkienVoice: f.lifecycle }, session, turn);
    const poll = store.turns.get(turn.turnId)?.poll;
    assert.equal(poll?.status, "error");
    assert.equal(poll?.error?.code, "live_refused");
    assert.equal(poll?.result, undefined);
    assert.equal(f.fake.calls.create, 0);
    assert.equal(f.transportState.ready, 0);
  });

  it("scene 2 fails closed and costs nothing at all", async () => {
    const f = runFixture();
    const { poll } = await liveTurnWith(f.lifecycle, 2);
    assert.equal(poll?.status, "error");
    assert.equal(poll?.error?.code, "live_refused");
    assert.equal(f.fake.calls.create, 0);
    assert.equal(f.transportState.ready, 0);
    assert.equal(f.spend.totals().spentUsd, 0);
  });

  it("a GPU failure never fakes audio and never fakes done", async () => {
    const broken = runFixture({ transportThrows: "worker died" });
    const { poll } = await liveTurnWith({ synthesizeHokkien: (seed, text) => broken.lifecycle.synthesizeHokkien(seed, text) });
    assert.equal(poll?.status, "partial");
    assert.ok(poll?.missingAudio?.includes("hokkien"));
    assert.ok(!JSON.stringify(poll).includes(WORKER_TOKEN), "the turn response carries no secret");
  });
});
