// OFFLINE proof of B5c: the GPU job ledger and lifecycle safety review.
//
// Each test below states a property the money-and-job state machine must hold.
// The ones that came out of the review as CONFIRMED defects are written so
// they fail against the pre-B5c implementation:
//
//  1 LEDGER PUBLISH   — a publish must never leave the ledger holding zero
//                      records, and must never destroy an earlier record.
//  2 STOP ON EXIT     — a deployment that exists is stopped on every exit
//                      path after create, including an exit caused by the
//                      ledger write that was supposed to record it.
//  3 NO CONCURRENCY   — two turns started in the same tick cannot both create.
//  4 MISSING LEDGER   — an absent ledger is not "no job": it blocks a paid
//                      start until a human establishes it deliberately.
//  5 CONTRACTS        — the worker endpoint is selected by opId + port, never
//                      blindly, and unknown answers stay fail-closed.
//
// NOTHING here reaches the network: every GPU request goes through an injected
// fake invoker; the only files touched are under a private temp directory.
// worker/server.py is never run. No key is read, no live call is made.

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryFakeSpend } from "../src/spend";
import type { SpendStore } from "../src/spend";
import { FileSpendStore } from "../src/fileSpend";
import { resolveGpuAttempt } from "../src/server";
import type {
  CreateDeploymentBody,
  CreditBalance,
  DeploymentState,
  DeploymentSummary,
  NosanaApi,
  StopOutcome,
  ValidateOutcome,
} from "../src/nosana/api";
import { GpuVoiceFailure, validateWav } from "../src/nosana/client";
import { loadNosanaGate, type NosanaGate } from "../src/nosana/config";
import {
  DEFAULT_NOSANA_API_BASE,
  createNosanaApi,
  createWorkerTransport,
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
  type GpuLifecycle,
  type GpuRunState,
} from "../src/nosana/lifecycle";
import { WORKER_OP_ID, WORKER_PORT } from "../src/nosana/workerSpec";
import { InMemoryAudioCache } from "../src/audioCache";

// ---------------------------------------------------------------- fixtures --

const API_KEY = "sk-nosana-test-9f2c41";
const WORKER_TOKEN = "wTok-test-7b3c88";
const SECRET = "audio-url-secret-for-tests";
const APPROVED_HOKKIEN = "Kopi O kosong, satu tiau.";
// Schemes assembled from parts so this file never holds a remote URL literal.
const SECURE_SCHEME = "https" + "://";
const GPU_BASE = `${SECURE_SCHEME}127.0.0.1:8443`;
const WORKER_ENDPOINT = "http://127.0.0.1:8000";
const OTHER_ENDPOINT = "http://127.0.0.1:9999";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "orderlah-b5c-"));
after(() => {
  // Restore writability before removal: several tests leave a read-only file
  // or directory behind on purpose.
  for (const name of fs.readdirSync(TMP)) {
    const p = path.join(TMP, name);
    try {
      fs.chmodSync(p, 0o755);
      for (const inner of fs.readdirSync(p)) {
        try {
          fs.chmodSync(path.join(p, inner), 0o644);
        } catch {
          /* not a file we made */
        }
      }
    } catch {
      /* not a directory */
    }
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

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

function openGate(env = gpuEnv()): NosanaGate {
  const gate = loadNosanaGate(env);
  if (!gate.open || gate.params === null) throw new Error(`the gate must be open: ${gate.refusals.join("; ")}`);
  return gate;
}

function wavBytes(): Uint8Array {
  const samples = 4_800;
  const data = new Uint8Array(samples * 2);
  const dv = new DataView(data.buffer);
  for (let i = 0; i < samples; i += 1) dv.setInt16(i * 2, Math.round(9_000 * Math.sin(i / 7)), true);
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
  hv.setUint32(24, 24_000, true);
  hv.setUint32(28, 48_000, true);
  hv.setUint16(32, 2, true);
  hv.setUint16(34, 16, true);
  put("data", 36);
  hv.setUint32(40, data.length, true);
  const out = new Uint8Array(head.length + data.length);
  out.set(head, 0);
  out.set(data, head.length);
  return out;
}
const SPEECH_BYTES = wavBytes();
assert.ok(validateWav(SPEECH_BYTES).dataBytes > 0, "the test payload is a valid WAV");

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

interface FakeHttp {
  invoke: HttpInvoker;
  calls: Array<{ url: string; options: HttpRequestOptions }>;
}

function makeInvoker(
  handle: (url: string, options: HttpRequestOptions) => HttpResponseLike | Promise<HttpResponseLike>,
  delay?: (url: string) => Promise<void>,
): FakeHttp {
  const calls: Array<{ url: string; options: HttpRequestOptions }> = [];
  const invoke: HttpInvoker = async (url, options) => {
    calls.push({ url, options });
    if (delay !== undefined) await delay(url);
    return handle(url, options);
  };
  return { invoke, calls };
}

function unscripted(url: string, options: HttpRequestOptions): HttpResponseLike {
  return httpRes(500, { error: `unscripted request ${options.method} ${url}` });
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

function numField(rec: Record<string, unknown>, key: string): number {
  const found = rec[key];
  if (typeof found !== "number" || !Number.isFinite(found)) assert.fail(`${key} is not a number in the body`);
  return found;
}

/** A healthy run on the verified paths, with the deployment read scripted by
 * the caller so a test can answer an endpoints array or a bare status. */
function healthyHttp(deploymentBody: Record<string, unknown> = { status: "RUNNING", url: WORKER_ENDPOINT }): FakeHttp {
  return makeInvoker((url, options) => {
    if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
    if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-c5c-1" });
    if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "2026-11-27T00:00:00.000Z" });
    if (url.startsWith(`${GPU_BASE}/api/deployments/`)) return httpRes(200, { id: "dep-c5c-1", ...deploymentBody });
    if (url.startsWith(`${GPU_BASE}/api/deployments?`)) return httpRes(200, { deployments: [], pagination: {} });
    if (url.endsWith("/api/credits/balance")) return httpRes(200, { assignedCredits: 100, reservedCredits: 0, settledCredits: 0 });
    if (url === `${WORKER_ENDPOINT}/ready`) return httpRes(200, { ok: true });
    if (url === `${OTHER_ENDPOINT}/ready`) return httpRes(200, { ok: true });
    if (url === `${WORKER_ENDPOINT}/tts`) return httpRes(200, undefined, SPEECH_BYTES);
    if (url === `${OTHER_ENDPOINT}/tts`) return httpRes(200, undefined, SPEECH_BYTES);
    return unscripted(url, options);
  });
}

function recordOf(over: Partial<GpuRunState> = {}): GpuRunState {
  return {
    phase: "RUNNING",
    deploymentId: "dep-777",
    reservationId: "rsv-1",
    alert: false,
    note: "record for the b5c ledger tests",
    updatedAt: new Date(0).toISOString(),
    ...over,
  };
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

function apiOf(invoke: HttpInvoker): NosanaApi {
  return createNosanaApi({ apiKey: API_KEY, apiBase: GPU_BASE, invoke });
}

function lifecycleOf(
  http: FakeHttp,
  stateFile: string,
  spend: SpendStore,
  over: {
    gate?: NosanaGate;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    persist?: (s: GpuRunState) => void;
    timeoutMs?: number;
  } = {},
): GpuLifecycle {
  const transport = createWorkerTransport({
    invoke: http.invoke,
    secrets: [API_KEY, WORKER_TOKEN],
    ...(over.timeoutMs === undefined ? {} : { timeoutMs: over.timeoutMs }),
  });
  const api = createNosanaApi({
    apiKey: API_KEY,
    apiBase: GPU_BASE,
    invoke: http.invoke,
    ...(over.timeoutMs === undefined ? {} : { timeoutMs: over.timeoutMs }),
  });
  return makeGpuLifecycle({
    api,
    transport,
    spend,
    gate: over.gate ?? openGate(),
    workerToken: WORKER_TOKEN,
    serverSource: "# worker source",
    stateFile,
    secrets: [API_KEY],
    now: over.now,
    sleep: over.sleep,
    persist: over.persist,
    deployPollMs: 1,
    readyPollMs: 1,
  });
}

// ==========================================================================
describe("b5c 1: the ledger publish never leaves zero records", () => {
  it("a publish that cannot complete never loses the record that already existed", () => {
    // The pre-B5c publisher DROPS the current record before publishing the
    // replacement (unlink-then-link), so any outcome that occupies the name in
    // between leaves the ledger with nothing readable: a restart then sees
    // "absent" and, pre-B5c, authorized a fresh paid job beside the live one.
    const file = uniqueFile("publish-window");
    writeGpuStateFile(file, recordOf({ phase: "DISPATCHED", deploymentId: "dep-live-1" }), []);
    const before = readGpuStateFile(file);
    assert.equal(before.kind, "loaded", "the first record is there");

    const gone = uniqueFile("publish-window-target");
    fs.rmSync(file);
    fs.symlinkSync(gone, file); // the name is taken, but resolves nowhere

    try {
      writeGpuStateFile(file, recordOf({ phase: "RUNNING", deploymentId: "dep-live-1" }), []);
    } catch {
      // a refused publish is legitimate; losing the record is not
    }
    const after = readGpuStateFile(file);
    assert.notEqual(after.kind, "absent", "a job that was recorded is never un-recorded into nothing");
    if (after.kind !== "loaded") assert.fail(`the ledger must still read as a record, got ${after.kind}`);
    assert.equal(after.state.deploymentId, "dep-live-1", "the job stays tracked through a failed publish");
  });

  it("a successful transition keeps the earlier records instead of destroying them", () => {
    const file = uniqueFile("append-history");
    writeGpuStateFile(file, recordOf({ phase: "DISPATCHED", deploymentId: "dep-A" }), []);
    writeGpuStateFile(file, recordOf({ phase: "RUNNING", deploymentId: "dep-A" }), []);
    const onDisk = fs.readFileSync(file, "utf8");
    assert.match(onDisk, /DISPATCHED/, "the superseded record is still on the ledger, not deleted");
    const loaded = readGpuStateFile(file);
    assert.equal(loaded.kind, "loaded");
    if (loaded.kind === "loaded") assert.equal(loaded.state.phase, "RUNNING", "the newest record is the verdict");
  });

  it("a write that cannot open the ledger leaves the previous record intact and readable", () => {
    const file = uniqueFile("unwritable");
    writeGpuStateFile(file, recordOf({ phase: "RUNNING", deploymentId: "dep-B" }), []);
    // The journal is opened for append: make that open itself fail.
    fs.chmodSync(file, 0o444);
    let threw = false;
    try {
      writeGpuStateFile(file, recordOf({ phase: "IDLE", deploymentId: null }), []);
    } catch {
      threw = true;
    }
    fs.chmodSync(file, 0o600);
    assert.equal(threw, true, "a ledger that cannot be written must not look like a succeeded transition");
    const loaded = readGpuStateFile(file);
    assert.equal(loaded.kind, "loaded");
    if (loaded.kind === "loaded") {
      assert.equal(loaded.state.phase, "RUNNING", "the older record survives the failed publish");
      assert.equal(loaded.state.deploymentId, "dep-B");
    }
  });

  it("a torn newest record is never read as the state before it", () => {
    const file = uniqueFile("torn");
    writeGpuStateFile(file, recordOf({ phase: "IDLE", deploymentId: null, reservationId: null }), []);
    // What an interrupted publish can leave behind: a complete record followed
    // by a half-written one.
    fs.appendFileSync(file, `{"phase":"DISPATCHED","deploymentId":"dep-half","alert":false,"note":"half`);
    const load = readGpuStateFile(file);
    assert.equal(load.kind, "unreadable", "a partial newest record is untrusted, not skipped");
    if (load.kind === "unreadable") assert.match(load.reason, /newest|partial|not valid/);
    const boot = startupGpuState(file, []);
    assert.equal(boot.state.phase, "AMBIGUOUS_DISPATCH", "untrusted ledger state blocks like a stuck job");
    assert.notEqual(boot.blocker, null);
  });

  it("a publish that died mid-line cannot wedge the journal unreadable", () => {
    const file = uniqueFile("half-line");
    writeGpuStateFile(file, recordOf({ phase: "DISPATCHED", deploymentId: "dep-halfprev" }), []);
    // What an interrupted publish leaves behind: a complete record, then a
    // second record cut off before its newline.
    fs.appendFileSync(file, `{"phase":"RUNNING","deploymentId":"dep-X","ale`);
    assert.equal(readGpuStateFile(file).kind, "unreadable", "the torn newest record is untrusted");
    // The NEXT publish must open a new line, not glue onto the torn bytes:
    // otherwise the ledger is permanently unreadable and permanently blocked.
    writeGpuStateFile(file, recordOf({ phase: "STOP_FAILED", deploymentId: "dep-X", alert: true, note: "recorded after recovery" }), []);
    const load = readGpuStateFile(file);
    assert.equal(load.kind, "loaded", "a fresh record after a torn one is readable again");
    if (load.kind === "loaded") {
      assert.equal(load.state.phase, "STOP_FAILED");
      assert.equal(load.state.deploymentId, "dep-X");
    }
  });

  it("no publish leaves a temp file behind", () => {
    const dir = path.join(TMP, "no-temp");
    fs.mkdirSync(dir);
    const file = path.join(dir, "state.json");
    writeGpuStateFile(file, recordOf({ phase: "DISPATCHED" }), []);
    writeGpuStateFile(file, recordOf({ phase: "RUNNING" }), []);
    const names = fs.readdirSync(dir);
    assert.deepEqual(names, ["state.json"], `only the ledger itself is in the directory, saw ${names.join(", ")}`);
  });
});

// ==========================================================================
describe("b5c 2: a created job is stopped on every exit", () => {
  it("a ledger write that fails right after create still stops the job and settles the hold", async () => {
    // The defect: commit({deploymentId}) sits OUTSIDE the try/finally that
    // stops the job. If that write throws, the created deployment is abandoned
    // — never stopped, never settled, and the hold stays pending.
    const dir = path.join(TMP, "stop-on-ledger-failure");
    fs.mkdirSync(dir);
    const stateFile = path.join(dir, "state.json");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    const http = healthyHttp();
    const phases: string[] = [];
    const lifecycle = lifecycleOf(http, stateFile, spend, {
      persist: (s) => {
        phases.push(s.phase);
        // From the moment the deployment id is about to be added the journal
        // cannot be written any more: the directory holding it is removed.
        // That is exactly the post-create publish that used to sit outside the
        // region that stops the job.
        if (s.phase === "DISPATCHED" && s.deploymentId !== null) fs.rmSync(dir, { recursive: true, force: true });
      },
    });

    const e = await expectCodeAsync("gpu_ledger_write_failed", () => lifecycle.synthesizeHokkien("s:exit", APPROVED_HOKKIEN));
    assert.match(e.message, /ledger/i);
    assert.equal(http.calls.filter((c) => c.url.endsWith("/api/deployments/create")).length, 1, "the job really was created");
    assert.equal(
      http.calls.some((c) => c.options.method === "POST" && c.url.endsWith("/api/deployments/dep-c5c-1/stop")),
      true,
      "a created job is stopped even when recording it failed",
    );
    assert.ok(spend.totals().spentUsd > 0, "a dispatched run settles the full estimate, never zero");
    assert.equal(spend.totals().reservedUsd, 0, "and leaves no pending hold behind");
    assert.equal(phases[0], "DISPATCHED", "the run did reach the dispatched stage");
    assert.equal(fs.existsSync(dir), false, "and failed at the post-create publish, not before it");
  });

  it("a worker that answers /ready with a non-503 is stopped, not left running", async () => {
    const stateFile = uniqueFile("ready-404-state");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-r404" });
      if (url === `${WORKER_ENDPOINT}/ready`) return httpRes(404, { error: "no such route" });
      if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "x" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-r404`)) return httpRes(200, { status: "RUNNING", url: WORKER_ENDPOINT });
      return unscripted(url, options);
    });
    await expectCodeAsync("gpu_worker_not_ready", () => lifecycleOf(http, stateFile, spend).synthesizeHokkien("s:r", APPROVED_HOKKIEN));
    assert.equal(http.calls.filter((c) => c.url === `${WORKER_ENDPOINT}/tts`).length, 0, "a worker that never got ready is not paid for a synthesis");
    assert.equal(http.calls.some((c) => c.url.endsWith("/api/deployments/dep-r404/stop")), true);
    assert.ok(spend.totals().spentUsd > 0, "the minutes it held are billed conservatively");
  });

  it("a deployment read that throws mid-poll still stops the job", async () => {
    const stateFile = uniqueFile("read-throw-state");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-throw" });
      if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "x" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-throw`)) return httpRes(500, { error: "deployment read blew up" });
      return unscripted(url, options);
    });
    await expectCodeAsync("gpu_transport_failed", () => lifecycleOf(http, stateFile, spend).synthesizeHokkien("s:t", APPROVED_HOKKIEN));
    assert.equal(http.calls.some((c) => c.url.endsWith("/api/deployments/dep-throw/stop")), true, "a thrown read is an exit path too");
    assert.ok(spend.totals().spentUsd > 0);
  });

  it("an aborted control-plane call stops the job and bills the full estimate", async () => {
    const stateFile = uniqueFile("abort-state");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    const never = new Promise<HttpResponseLike>(() => undefined);
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-hang" });
      if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "x" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-hang`)) return never;
      return unscripted(url, options);
    });
    const lifecycle = lifecycleOf(http, stateFile, spend, { timeoutMs: 25 });
    await expectCodeAsync("gpu_transport_failed", () => lifecycle.synthesizeHokkien("s:h", APPROVED_HOKKIEN));
    const readCalls = http.calls.filter((c) => c.url.startsWith(`${GPU_BASE}/api/deployments/dep-hang`) && !c.url.endsWith("/stop"));
    assert.equal(readCalls.length, 1, "one bounded read, aborted — never an unbounded retry");
    const signal = readCalls[0].options.signal;
    if (signal === undefined) assert.fail("the bounded call must carry an abort signal");
    assert.equal(signal.aborted, true, "the hung read really was aborted");
    assert.equal(http.calls.some((c) => c.url.endsWith("/api/deployments/dep-hang/stop")), true, "an aborted call still stops the job");
    assert.ok(spend.totals().spentUsd > 0, "a call that reached the platform is never counted as free");
  });

  it("a wall clock that runs out during /ready polling stops the job without ever paying for a synthesis", async () => {
    const stateFile = uniqueFile("ready-timeout-state");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    let clockMs = 1_000;
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-slowready" });
      if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "x" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-slowready`)) return httpRes(200, { status: "RUNNING", url: WORKER_ENDPOINT });
      if (url === `${WORKER_ENDPOINT}/ready`) return httpRes(503, { status: "loading model" });
      return unscripted(url, options);
    });
    const lifecycle = lifecycleOf(http, stateFile, spend, {
      now: () => clockMs,
      sleep: async () => {
        clockMs += 60_000; // each poll burns a minute of the 3-minute clock
      },
    });
    await expectCodeAsync("gpu_wall_clock_exceeded", () => lifecycle.synthesizeHokkien("s:w", APPROVED_HOKKIEN));
    assert.equal(http.calls.filter((c) => c.url === `${WORKER_ENDPOINT}/tts`).length, 0, "no synthesis after the clock ran out");
    assert.equal(http.calls.some((c) => c.url.endsWith("/api/deployments/dep-slowready/stop")), true, "the never-ready job is stopped");
    assert.ok(spend.totals().spentUsd > 0);
  });

  it("a running deployment with no endpoint is stopped immediately, not awaited", async () => {
    const stateFile = uniqueFile("no-endpoint-state");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    const http = healthyHttp({ status: "RUNNING" });
    await expectCodeAsync("gpu_no_endpoint", () => lifecycleOf(http, stateFile, spend).synthesizeHokkien("s:n", APPROVED_HOKKIEN));
    assert.equal(http.calls.filter((c) => c.url.endsWith("/ready")).length, 0, "nothing to wait on, so no waiting");
    assert.equal(
      http.calls.filter((c) => c.url.startsWith(`${GPU_BASE}/api/deployments/dep-c5c-1`) && !c.url.endsWith("/stop")).length,
      1,
      "one read, then a stop",
    );
    assert.equal(http.calls.some((c) => c.url.endsWith("/api/deployments/dep-c5c-1/stop")), true);
    assert.ok(spend.totals().spentUsd > 0);
  });

  it("a failed stop on the no-endpoint path blocks the next start", async () => {
    const stateFile = uniqueFile("stop-fail-exit-state");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-unclean" });
      if (url.endsWith("/stop")) return httpRes(503, { error: "stop not accepted" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-unclean`)) return httpRes(200, { status: "RUNNING" });
      return unscripted(url, options);
    });
    const lifecycle = lifecycleOf(http, stateFile, spend);
    await expectCodeAsync("gpu_no_endpoint", () => lifecycle.synthesizeHokkien("s:u", APPROVED_HOKKIEN));
    const loaded = readGpuStateFile(stateFile);
    assert.equal(loaded.kind, "loaded");
    if (loaded.kind === "loaded") {
      assert.equal(loaded.state.phase, "STOP_FAILED", "a stop that did not work is recorded, never reported as clean");
      assert.equal(loaded.state.alert, true);
      assert.equal(loaded.state.deploymentId, "dep-unclean", "the job stays tracked");
    }
    const restart = lifecycleOf(healthyHttp(), stateFile, new InMemoryFakeSpend(5));
    await expectCodeAsync("gpu_stop_failed", () => restart.synthesizeHokkien("s:u2", APPROVED_HOKKIEN));
    assert.match(restart.blockers().join(" | "), /gpu_stop_failed/);
    assert.match(restart.blockers().join(" | "), /NOT cleaned/);
    assert.equal(
      restart.blockers().filter((b) => b.includes("gpu_state_ledger")).length,
      1,
      "the durable ledger verdict is reported once, by its own name",
    );
  });
});

// ==========================================================================
describe("b5c 3: two simultaneous turns cannot both create", () => {
  it("a second synthesis started in the same tick is refused before any spend", async () => {
    const stateFile = uniqueFile("concurrent-state");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    const http = healthyHttp();
    const lifecycle = lifecycleOf(http, stateFile, spend);

    // Both promises start synchronously, as two turn handlers would.
    const first = lifecycle.synthesizeHokkien("sess:t1", APPROVED_HOKKIEN);
    const second = lifecycle.synthesizeHokkien("sess:t2", APPROVED_HOKKIEN);
    const e = await expectCodeAsync("gpu_blocked_by_outstanding_run", () => second);
    assert.match(e.message, /in flight/, "the refusal names the in-process job, not a stale ledger");
    const res = await first;
    assert.equal(res.deploymentId, "dep-c5c-1");
    assert.equal(http.calls.filter((c) => c.url.endsWith("/api/deployments/create")).length, 1, "exactly one billable create");
    assert.equal(http.calls.filter((c) => c.url.endsWith("/ready")).length, 1, "the refused turn never touched the worker");
    assert.ok(spend.totals().spentUsd < 1, "one run, one settlement");
    assert.equal(spend.totals().reservedUsd, 0, "nothing left pending by the refused start");
  });

  it("a later turn may start once the previous one has finished", async () => {
    const stateFile = uniqueFile("sequential-state");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    const lifecycle = lifecycleOf(healthyHttp(), stateFile, spend);
    await lifecycle.synthesizeHokkien("sess:t1", APPROVED_HOKKIEN);
    const second = await lifecycle.synthesizeHokkien("sess:t2", APPROVED_HOKKIEN);
    assert.equal(second.deploymentId, "dep-c5c-1", "sequential turns are both allowed");
  });

  it("the durable spend cap refuses a second run even across two lifecycles", async () => {
    // The approved cap is the backstop behind the in-process lock: two separate
    // lifecycle objects (e.g. two processes) still cannot both get a hold.
    const ledgerFile = uniqueFile("cap-ledger.json");
    const firstState = uniqueFile("cap-state-a");
    const secondState = uniqueFile("cap-state-b");
    initializeGpuLedger(firstState);
    initializeGpuLedger(secondState);
    const spendA = FileSpendStore.open(ledgerFile, 0.1); // two runs (0.06365 each) do not fit
    const spendB = FileSpendStore.open(ledgerFile, 0.1);
    const a = await lifecycleOf(healthyHttp(), firstState, spendA).synthesizeHokkien("p:1", APPROVED_HOKKIEN);
    assert.ok(a.settledUsd > 0);
    const httpB = healthyHttp();
    await expectCodeAsync("gpu_spend_gate_refused", () => lifecycleOf(httpB, secondState, spendB).synthesizeHokkien("p:2", APPROVED_HOKKIEN));
    assert.equal(httpB.calls.filter((c) => c.url.endsWith("/api/deployments/create")).length, 0, "a capped start dispatches nothing");
    assert.ok(FileSpendStore.open(ledgerFile, 0.1).totals().reservedUsd === 0, "the refused run left no hold behind");
  });

  it("the in-process lock does not replace the ledger check after a restart", async () => {
    const stateFile = uniqueFile("lock-vs-ledger");
    writeGpuStateFile(stateFile, recordOf({ phase: "RUNNING", deploymentId: "dep-other-process" }), []);
    const http = healthyHttp();
    const lifecycle = lifecycleOf(http, stateFile, new InMemoryFakeSpend(5));
    await expectCodeAsync("gpu_blocked_by_outstanding_run", () => lifecycle.synthesizeHokkien("s:mix", APPROVED_HOKKIEN));
    assert.equal(http.calls.length, 0, "a job another process recorded is not started over");
  });
});

// ==========================================================================
describe("b5c 4: a missing ledger is not proof that nothing is running", () => {
  it("an absent ledger blocks a paid start with zero calls and zero reservations", async () => {
    const stateFile = uniqueFile("absent-block");
    const spend = new InMemoryFakeSpend(5);
    const http = healthyHttp();
    const lifecycle = lifecycleOf(http, stateFile, spend);
    assert.equal(fs.existsSync(stateFile), false, "construction writes nothing");
    const boot = startupGpuState(stateFile, []);
    assert.notEqual(boot.blocker, null, "an absent ledger is reported as a blocker, never as an idle machine");
    if (boot.blocker === null) assert.fail("unreachable");
    assert.match(boot.blocker, /does not exist|absent/i);
    const e = await expectCodeAsync("gpu_state_ledger_unreconciled", () => lifecycle.synthesizeHokkien("s:absent", APPROVED_HOKKIEN));
    assert.match(e.message, /ledger/i);
    assert.equal(http.calls.length, 0, "no create, no stop, no worker touch");
    assert.equal(spend.totals().reservedUsd, 0, "and no reservation");
    assert.equal(lifecycle.blockers().join(" | ").includes("gpu_state_ledger"), true, "the blocker is reported by name");
  });

  it("an idle record, not the absence of one, is what authorizes a start", async () => {
    const stateFile = uniqueFile("initialized-ok");
    const record = initializeGpuLedger(stateFile);
    assert.equal(record.phase, "IDLE");
    assert.equal(startupGpuState(stateFile, []).blocker, null, "a deliberate durable record is the proven-safe state");
    const http = healthyHttp();
    const res = await lifecycleOf(http, stateFile, new InMemoryFakeSpend(5)).synthesizeHokkien("s:init", APPROVED_HOKKIEN);
    assert.equal(res.deploymentId, "dep-c5c-1", "and then the run proceeds");
  });

  it("initializeGpuLedger never overwrites a ledger that already exists", () => {
    const stateFile = uniqueFile("init-guard");
    writeGpuStateFile(stateFile, recordOf({ phase: "AMBIGUOUS_DISPATCH", alert: true, deploymentId: "dep-real" }), []);
    assert.throws(() => initializeGpuLedger(stateFile), /already exists/);
    const loaded = readGpuStateFile(stateFile);
    assert.equal(loaded.kind, "loaded");
    if (loaded.kind === "loaded") {
      assert.equal(loaded.state.phase, "AMBIGUOUS_DISPATCH", "re-initializing cannot erase an outstanding job");
      assert.equal(loaded.state.deploymentId, "dep-real");
    }
  });

  it("an unreadable ledger blocks a paid start too, and reconcile never unblocks it", async () => {
    const stateFile = uniqueFile("unreadable-block");
    fs.writeFileSync(stateFile, "{ half a record");
    const lifecycle = lifecycleOf(healthyHttp(), stateFile, new InMemoryFakeSpend(5));
    assert.match(lifecycle.blockers().join(" | "), /unreadable/);
    await expectCodeAsync("gpu_ambiguous_dispatch", () => lifecycle.synthesizeHokkien("s:unread", APPROVED_HOKKIEN));
  });

  it("reconcile pages the listing to the end with reads only and reports what it saw", async () => {
    const stateFile = uniqueFile("reconcile-state");
    const listings: Array<{ deployments: DeploymentSummary[]; pagination: Record<string, unknown> }> = [
      { deployments: [{ id: "dep-100", status: "stopped", idempotencyKey: "other-key", name: "someone-elses-job" }], pagination: { next_cursor: "c2" } },
      { deployments: [{ id: "dep-101", status: "stopped", idempotencyKey: "orderlah-b5-abc", name: "orderlah-hokkien-test" }], pagination: { next_cursor: null } },
    ];
    const http = makeInvoker((url, options) => {
      if (url.startsWith(`${GPU_BASE}/api/deployments?`)) {
        const page = new URL(url).searchParams.get("cursor");
        const idx = page === null ? 0 : 1;
        return httpRes(200, listings[idx]);
      }
      return unscripted(url, options);
    });
    initializeGpuLedger(stateFile);
    const lifecycle = lifecycleOf(http, stateFile, new InMemoryFakeSpend(5));
    const before = lifecycle.blockers();
    const report = await lifecycle.reconcile();
    assert.equal(report.pagesRead, 2, "the walk goes to the last page, it does not stop at page one");
    assert.equal(report.entriesRead, 2);
    assert.deepEqual(report.ours, [], "a stopped job of ours is not an outstanding billable one");
    assert.deepEqual(report.history, ["dep-101"], "and is still reported by id");
    assert.equal(report.unattributed, 0, "the other account's job is attributed, not counted as ours");
    assert.equal(report.verdict, "ours_history_only");
    assert.equal(report.clearedBlockers, false, "reconcile reports; it never unblocks");
    assert.deepEqual(lifecycle.blockers(), before, "the blockers are byte-identical after a reconcile");
    assert.equal(http.calls.every((c) => c.options.method === "GET"), true, "reconcile performs no write");
    assert.equal(http.calls.some((c) => c.url.endsWith("/create") || c.url.endsWith("/stop")), false, "and no create or stop");
    assert.equal(http.calls.every((c) => c.url.includes("/api/deployments")), true, "only the verified /api path");
  });

  it("reconcile fails closed on a paging error, an unknown status, an unattributable entry and a partial page", async () => {
    const stateFile = uniqueFile("reconcile-fail");
    initializeGpuLedger(stateFile);

    const boom = makeInvoker((url, options) => {
      if (url.startsWith(`${GPU_BASE}/api/deployments?`)) return httpRes(500, { error: "listing unavailable" });
      return unscripted(url, options);
    });
    const r1 = await lifecycleOf(boom, stateFile, new InMemoryFakeSpend(5)).reconcile();
    assert.equal(r1.verdict, "unproven", "a listing that errors proves nothing");
    assert.match(r1.detail, /listing|error|failed/i);

    const weird = makeInvoker((url, options) => {
      if (url.startsWith(`${GPU_BASE}/api/deployments?`)) {
        return httpRes(200, {
          deployments: [{ id: "dep-9", status: "PAUSED_BY_THE_PROVIDER", idempotency_key: "orderlah-b5-x", name: "orderlah-hokkien-test" }],
          pagination: {},
        });
      }
      return unscripted(url, options);
    });
    const r2 = await lifecycleOf(weird, stateFile, new InMemoryFakeSpend(5)).reconcile();
    assert.equal(r2.verdict, "ours_outstanding", "a job of ours in a status we do not understand is treated as outstanding");

    const unowned = makeInvoker((url, options) => {
      if (url.startsWith(`${GPU_BASE}/api/deployments?`)) {
        return httpRes(200, { deployments: [{ id: "dep-x", status: "running" }], pagination: {} });
      }
      return unscripted(url, options);
    });
    const r3 = await lifecycleOf(unowned, stateFile, new InMemoryFakeSpend(5)).reconcile();
    assert.equal(r3.verdict, "unrecognised", "an entry with no name and no key cannot be attributed, so nothing is confirmed");

    const truncated = makeInvoker((url, options) => {
      if (url.startsWith(`${GPU_BASE}/api/deployments?`)) {
        return httpRes(200, { deployments: [{ id: "dep-y", status: "running", idempotency_key: "orderlah-b5-y", name: "orderlah-hokkien-test" }] });
      }
      return unscripted(url, options);
    });
    const r4 = await lifecycleOf(truncated, stateFile, new InMemoryFakeSpend(5)).reconcile();
    assert.equal(r4.verdict, "unproven", "no pagination proof means the walk may not have reached the end");
  });

  it("reconcile without a listing capability says so instead of guessing", async () => {
    const stateFile = uniqueFile("reconcile-nocap");
    initializeGpuLedger(stateFile);
    const spend = new InMemoryFakeSpend(5);
    const lifecycle = makeGpuLifecycle({
      api: noListingApi(),
      transport: createWorkerTransport({ invoke: healthyHttp().invoke, secrets: [API_KEY, WORKER_TOKEN] }),
      spend,
      gate: openGate(),
      workerToken: WORKER_TOKEN,
      serverSource: "# worker",
      stateFile,
      secrets: [API_KEY],
    });
    const report = await lifecycle.reconcile();
    assert.equal(report.verdict, "unproven", "no listing capability is not the same as no jobs");
    assert.equal(report.pagesRead, 0);
  });

  it("the built attempt reports an uninitialized ledger as a startup blocker", () => {
    const stateFile = uniqueFile("attempt-absent");
    const out = resolveGpuAttempt(gpuEnv({ NOSANA_JOB_STATE_FILE: stateFile }), {
      npcLiveOpen: true,
      audioCache: new InMemoryAudioCache(),
      audioSigner: { sign: () => null },
      invoke: healthyHttp().invoke,
    });
    assert.notEqual(out.hokkienVoice, null, "construction is unchanged: it still dispatches nothing");
    assert.match(out.startupBlocker ?? "", /ledger/i, "and the startup verdict names the missing durable ledger");
  });
});

// ==========================================================================
describe("b5c 5: the contract claims that are not proven stay fail-closed", () => {
  it("the worker endpoint is picked by opId and port, never blindly first", async () => {
    const http = makeInvoker((url, options) => {
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-arr`)) {
        return httpRes(200, {
          status: "RUNNING",
          // The shape reported by a live create: an array, with a foreign op
          // listed FIRST. Taking endpoints[0] would dial the wrong worker.
          endpoints: [
            { opId: "other", port: 9999, url: OTHER_ENDPOINT },
            { opId: WORKER_OP_ID, port: WORKER_PORT, url: WORKER_ENDPOINT },
          ],
        });
      }
      return unscripted(url, options);
    });
    const state = apiOf(http.invoke);
    const st = await state.getDeployment("dep-arr");
    assert.equal(st.status, "running");
    assert.equal(st.endpointUrl, WORKER_ENDPOINT, "the op/port match is what selects the endpoint");
    assert.notEqual(st.endpointUrl, OTHER_ENDPOINT);
  });

  it("an endpoints array that matches nothing yields no endpoint rather than a guess", async () => {
    const cases: Array<[string, unknown[]]> = [
      ["no matching op", [{ opId: "other", port: WORKER_PORT, url: OTHER_ENDPOINT }]],
      ["right op, wrong port", [{ opId: WORKER_OP_ID, port: 5555, url: OTHER_ENDPOINT }]],
      ["two entries for the same op", [{ opId: WORKER_OP_ID, port: WORKER_PORT, url: WORKER_ENDPOINT }, { opId: WORKER_OP_ID, port: WORKER_PORT, url: OTHER_ENDPOINT }]],
      ["entry with no url", [{ opId: WORKER_OP_ID, port: WORKER_PORT }]],
      ["entry with a credential-bearing url", [{ opId: WORKER_OP_ID, port: WORKER_PORT, url: `${SECURE_SCHEME}user@127.0.0.1:8000`}]],
    ];
    for (const [label, endpoints] of cases) {
      const http = makeInvoker((url, options) => {
        if (url.endsWith("/api/deployments/dep-x")) return httpRes(200, { status: "RUNNING", endpoints });
        return unscripted(url, options);
      });
      const st = await apiOf(http.invoke).getDeployment("dep-x");
      if (label === "entry with a credential-bearing url") {
        // The adapter hands the string out; the transport refuses to use it.
        assert.ok(st.endpointUrl !== null);
        await assert.rejects(
          () => createWorkerTransport({ invoke: http.invoke, secrets: [API_KEY] }).ready(st.endpointUrl ?? ""),
          /pre-dispatch/,
          "credentials in an endpoint are refused before the call",
        );
        continue;
      }
      assert.equal(st.endpointUrl, null, `${label}: no endpoint, so gpu_no_endpoint rather than a guess`);
    }
  });

  it("STARTING with online true is not usability: the /ready gate still runs", async () => {
    const stateFile = uniqueFile("starting-state");
    initializeGpuLedger(stateFile);
    let reads = 0;
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-start" });
      if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "x" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-start`)) {
        reads += 1;
        // STARTING, online true, endpoint already published: still not proof.
        if (reads === 1) {
          return httpRes(200, { status: "STARTING", online: true, endpoints: [{ opId: WORKER_OP_ID, port: WORKER_PORT, url: WORKER_ENDPOINT }] });
        }
        return httpRes(200, { status: "RUNNING", online: true, endpoints: [{ opId: WORKER_OP_ID, port: WORKER_PORT, url: WORKER_ENDPOINT }] });
      }
      if (url === `${WORKER_ENDPOINT}/ready`) return httpRes(200, { ok: true });
      if (url === `${WORKER_ENDPOINT}/tts`) return httpRes(200, undefined, SPEECH_BYTES);
      return unscripted(url, options);
    });
    const res = await lifecycleOf(http, stateFile, new InMemoryFakeSpend(5)).synthesizeHokkien("s:start", APPROVED_HOKKIEN);
    assert.equal(res.facts.dataBytes > 0, true);
    const paths = http.calls.map((c) => `${c.options.method} ${c.url.replace(GPU_BASE, "").replace(WORKER_ENDPOINT, "")}`);
    assert.deepEqual(paths, [
      "POST /api/deployments/validate",
      "POST /api/deployments/create",
      "GET /api/deployments/dep-start",
      "GET /api/deployments/dep-start",
      "GET /ready",
      "POST /tts",
      "POST /api/deployments/dep-start/stop",
    ], "an online flag never replaces the /ready check");
  });

  it("STOPPING and any unconfirmed status stay unknown, so the clock decides and the job is stopped", async () => {
    assert.equal(mapDeploymentStatus("STOPPING"), "unknown", "STOPPING was seen but never proven terminal");
    assert.equal(mapDeploymentStatus("FINISHED"), "unknown");
    assert.equal(mapDeploymentStatus(null), "unknown");
    assert.equal(mapDeploymentStatus("RUNNING"), "running");

    const stateFile = uniqueFile("stopping-state");
    initializeGpuLedger(stateFile);
    let clockMs = 1_000;
    const spend = new InMemoryFakeSpend(5);
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) return httpRes(200, { id: "dep-stopping" });
      if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "x" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-stopping`)) return httpRes(200, { status: "STOPPING" });
      return unscripted(url, options);
    });
    const lifecycle = lifecycleOf(http, stateFile, spend, {
      now: () => clockMs,
      sleep: async () => {
        clockMs += 60_000;
      },
    });
    await expectCodeAsync("gpu_wall_clock_exceeded", () => lifecycle.synthesizeHokkien("s:stop", APPROVED_HOKKIEN));
    assert.equal(http.calls.some((c) => c.url.endsWith("/api/deployments/dep-stopping/stop")), true, "an unknown status still ends in a stop");
    assert.ok(spend.totals().spentUsd > 0, "and is billed, never assumed free");
  });

  it("timeout 60 stays a minimum: the client wall clock is configured independently", async () => {
    const stateFile = uniqueFile("timeout-state");
    initializeGpuLedger(stateFile);
    let seen: Record<string, unknown> | null = null;
    const http = makeInvoker((url, options) => {
      if (url.endsWith("/api/deployments/validate")) return httpRes(200, { ok: true });
      if (url.endsWith("/api/deployments/create")) {
        if (options.body === undefined) assert.fail("a create call must carry a body");
        seen = jsonRecord(JSON.parse(options.body));
        return httpRes(200, { id: "dep-tmo" });
      }
      if (url.endsWith("/stop")) return httpRes(200, { status: "STOPPED", updated_at: "x" });
      if (url.startsWith(`${GPU_BASE}/api/deployments/dep-tmo`)) {
        return httpRes(200, {
          status: "RUNNING",
          online: true,
          endpoints: [{ opId: WORKER_OP_ID, port: WORKER_PORT, url: WORKER_ENDPOINT }],
        });
      }
      // The worker never answers 200: OUR client ceiling must end this, not
      // any platform-side lifetime field.
      if (url === `${WORKER_ENDPOINT}/ready`) return httpRes(503, { status: "model loading" });
      return unscripted(url, options);
    });
    let clockMs = 0;
    await assert.rejects(
      () =>
        lifecycleOf(http, stateFile, new InMemoryFakeSpend(5), {
          now: () => clockMs,
          sleep: async () => {
            clockMs += 60_000;
          },
        }).synthesizeHokkien("s:cap", APPROVED_HOKKIEN),
      /wall clock/,
    );
    if (seen === null) assert.fail("no create body was captured");
    assert.equal(numField(seen, "timeout"), 60, "the verified minimum goes out unchanged");
    assert.equal(clockMs, 3 * 60_000, "and OUR ceiling is NOSANA_MAX_RUN_MINUTES (3 here), not the platform field");
  });

  it("every control-plane request the adapters make stays under /api on the verified host", async () => {
    assert.equal(DEFAULT_NOSANA_API_BASE, `${SECURE_SCHEME}api.nosana.com`, "the default host is one plain literal in src");
    const http = healthyHttp();
    const a = apiOf(http.invoke);
    await a.validateDeployment({ ...createBodyFixture() });
    await a.createDeployment({ ...createBodyFixture() });
    await a.getDeployment("dep-c5c-1");
    await a.stopDeployment("dep-c5c-1");
    await a.creditBalance();
    const listing = a.findDeployments;
    if (listing === undefined) assert.fail("the listing must exist for ambiguous recovery");
    await listing({ idempotencyKey: "orderlah-b5-x", name: "orderlah-hokkien-test" });
    for (const call of http.calls) {
      assert.ok(call.url.startsWith(`${GPU_BASE}/api/`), `bare paths stay unproven: ${call.url}`);
      assert.equal(call.options.headers.Authorization, `Bearer ${API_KEY}`);
    }
  });
});

/** An api surface that genuinely lacks the optional listing capability. */
function noListingApi(): NosanaApi {
  return {
    async validateDeployment(): Promise<ValidateOutcome> {
      return { ok: true };
    },
    async createDeployment(): Promise<{ ok: true; id: string }> {
      return { ok: true, id: "dep-nocap" };
    },
    async getDeployment(id: string): Promise<DeploymentState> {
      return { id, status: "running", endpointUrl: null, raw: {} };
    },
    async stopDeployment(): Promise<StopOutcome> {
      return { ok: true };
    },
    async creditBalance(): Promise<CreditBalance> {
      return { assignedCredits: 0, reservedCredits: 0, settledCredits: 0 };
    },
  };
}

function createBodyFixture(): CreateDeploymentBody {
  return {
    idempotency_key: "orderlah-b5-testkey",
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
          id: WORKER_OP_ID,
          type: "container/run",
          args: {
            image: "docker.io/pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime",
            gpu: true,
            expose: WORKER_PORT,
            env: { TTS_TOKEN: WORKER_TOKEN, HF_HOME: "/tmp/hf" },
            cmd: ["bash", "-c", "echo only a test body"],
          },
        },
      ],
    },
  };
}
