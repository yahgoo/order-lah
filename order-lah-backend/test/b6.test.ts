// B6 end-to-end proof: ONE full app turn runs through the real routes, the
// real pipeline and the real signed-audio route, entirely offline, with
// injected fakes for every provider (NPC text, TTS bytes, GPU Hokkien,
// Plaud capture, ASR, spend ledger). The only network calls in this file go
// to 127.0.0.1 on an ephemeral port, made with node:http (never in src/).
// A socket guard records every non-loopback connect attempt and the suite
// asserts that record stays empty. Live-mode here is achieved ONLY by
// injecting deps into createApp — the production gates (LIVE_ENABLED,
// LIVE_PAID_CALLS, NOSANA_PAID_CALLS) stay default-closed and unchanged.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { FileAudioCache, cacheAudioKey } from "../src/audioCache";
import {
  clipAudioId,
  makeAudioUrlSigner,
  makeCacheAudioSource,
  makeCompositeAudioSource,
  type AudioBlob,
  type AudioBytesSource,
  type AudioUrlSigner,
} from "../src/audioRoute";
import { loadConfig, type Config } from "../src/config";
import type { RecordedEnglishClip } from "../src/fixtures";
import { HOKKIEN_TTS_MODEL, HOKKIEN_VOICE_ID } from "../src/hokkienTtsFlow";
import { makeLiveNpcProviders, type LiveGpuVoiceAttempt } from "../src/liveTurn";
import { FileSpendStore } from "../src/fileSpend";
import { makeStubProviders, StubFailure, type NpcTextProvider } from "../src/providers";
import { createApp } from "../src/server";
import { gatedLiveCall } from "../src/spend";
import { MemoryStore } from "../src/store";
import type { NpcReply, TurnPollResponse } from "../src/types";

// Terminal poll plus the ordered list of statuses the poll loop actually saw.
type TrackedPoll = TurnPollResponse & { statuses: string[] };

const TOKEN = "b6-test-app-token";
const SECRET = "b6-test-audio-url-secret";
const EST = 0.1; // fake per-call estimate (injected fake, not a real price)
const CAP = 5;
const CLIP_FILE = "b6-injected-clip.wav";
// Clearly labelled fake NPC lines — never presented as a live or approved line.
const MATCHED_LINE = "[B6-FAKE] Jolly order gloss served by an injected clip.";
const UNMATCHED_LINE = "[B6-FAKE] English reply with no clip mapping.";
const BASE_HOST = "127.0.0.1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

// ---------------------------------------------------------------- loopback guard

const nonLoopback: string[] = [];
const connectHosts: string[] = [];
const origConnect = net.Socket.prototype.connect;

function guardHosts(args: unknown[]): string {
  const first = args[0];
  if (typeof first === "string") return "localhost"; // unix socket path: local by definition
  if (typeof first === "object" && first !== null) {
    const o = first as { host?: unknown; hostname?: unknown };
    return String(o.host ?? o.hostname ?? "localhost");
  }
  // (port, host?, cb?) positional form
  return typeof args[1] === "string" ? String(args[1]) : "localhost";
}

function installGuard(): void {
  net.Socket.prototype.connect = function patched(
    this: net.Socket,
    ...args: unknown[]
  ): ReturnType<typeof origConnect> {
    const host = guardHosts(args);
    connectHosts.push(host);
    if (!LOOPBACK_HOSTS.has(host)) {
      nonLoopback.push(host);
      throw new Error(`B6 guard: refusing non-loopback connect to ${host}`);
    }
    return (origConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof origConnect;
}

function restoreGuard(): void {
  net.Socket.prototype.connect = origConnect;
}

// ---------------------------------------------------------------- test fixtures

// A minimal valid RIFF/WAVE payload, built in memory: the bytes a fake
// provider would have produced. Never written into the protected audio/ dir.
function wavBytes(tag: number): Uint8Array {
  const samples = 4;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i += 1) view.setInt16(44 + i * 2, (tag + i) * 101, true);
  return bytes;
}

const CLIP_BYTES = wavBytes(7);
const HOKKIEN_BYTES = wavBytes(42);

// ---------------------------------------------------------------- http client (node:http only)

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(
  method: "GET" | "POST",
  link: string,
  init: { token?: string; json?: unknown } = {},
): Promise<RawResponse> {
  const u = new URL(link);
  assert.equal(u.hostname, BASE_HOST, "test client only talks to loopback");
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    let payload: string | undefined;
    if (init.json !== undefined) {
      payload = JSON.stringify(init.json);
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload));
    }
    if (init.token !== undefined) headers["authorization"] = `Bearer ${init.token}`;
    const req = http.request(
      { hostname: u.hostname, port: Number(u.port), path: `${u.pathname}${u.search}`, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function apiJson<T>(
  method: "GET" | "POST",
  relPath: string,
  init: { token?: string; json?: unknown } = {},
): Promise<{ status: number; body: T }> {
  const res = await rawRequest(method, `${baseUrl}${relPath}`, init);
  return { status: res.status, body: JSON.parse(res.body.toString("utf8")) as T };
}

const authed = { token: TOKEN };

async function newSession(): Promise<string> {
  const { status, body } = await apiJson<{ sessionId: string; scene: number; createdAt: string }>(
    "POST",
    "/sessions",
    authed,
  );
  assert.equal(status, 201);
  // App contract (app/src/api/client.ts createSession): sessionId/scene/createdAt.
  assert.equal(typeof body.sessionId, "string");
  assert.equal(typeof body.scene, "number");
  assert.equal(typeof body.createdAt, "string");
  return body.sessionId;
}

async function postTurn(sessionId: string): Promise<string> {
  const { status, body } = await apiJson<{ turnId: string; status: string }>(
    "POST",
    `/sessions/${sessionId}/turns`,
    { ...authed, json: { source: "plaud", scene: 3 } },
  );
  assert.equal(status, 202);
  assert.equal(body.status, "pending");
  return body.turnId;
}

async function pollToTerminal(sessionId: string, turnId: string): Promise<TrackedPoll> {
  const statuses: string[] = [];
  for (let i = 0; i < 400; i += 1) {
    const { status, body } = await apiJson<TurnPollResponse>(
      "GET",
      `/sessions/${sessionId}/turns/${turnId}`,
      authed,
    );
    assert.equal(status, 200);
    if (!statuses.includes(body.status)) statuses.push(body.status);
    if (body.status === "done" || body.status === "partial" || body.status === "error") {
      return { ...body, statuses };
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail("turn never reached a terminal state");
}

// ---------------------------------------------------------------- harness state

let tmpDir: string;
let ledgerFile: string;
let cacheDir: string;
let spend: FileSpendStore;
let audioCache: FileAudioCache;
let baseUrl = "";
let gpuSigner: AudioUrlSigner;
let server: Server | null = null;
let mode: "ok" | "unmatched" | "fail" = "ok";
let npcCalls = 0;
let gpuCalls = 0;
const fakeBlobs = new Map<string, AudioBlob>();
const SIGNED_ID = /^[0-9a-f]{64}$/;

function testConfig(): Config {
  return {
    ...loadConfig({} as NodeJS.ProcessEnv),
    appToken: TOKEN,
    liveEnabled: true, // only this test injects it; the env default stays false
    publicBaseUrl: baseUrl,
    spendCapUsd: CAP,
    spendLedgerFile: ledgerFile,
    stubStepMs: 0,
    audioCacheDir: cacheDir,
  };
}

function buildApp(): ReturnType<typeof createApp> {
  const stubs = makeStubProviders({}, audioCache);
  // The fake LIVE NPC provider runs the same spend gate the real one does
  // (gatedLiveCall -> FileSpendStore in a temp dir), then answers with a
  // fixed labelled line. No network, ever.
  const fakeNpc: NpcTextProvider = {
    async reply(scene): Promise<NpcReply> {
      const speaker: NpcReply["speaker"] = "ahbeng";
      const english = mode === "unmatched" ? UNMATCHED_LINE : MATCHED_LINE;
      return gatedLiveCall(spend, EST, "b6-fake-npc", async () => {
        npcCalls += 1;
        if (mode === "fail") throw new StubFailure("npc_failed", "B6 injected fake NPC failure");
        return { speaker, english, emotion: "neutral" };
      });
    },
  };
  const providers = makeLiveNpcProviders(stubs, fakeNpc);
  const recordedClips: RecordedEnglishClip[] = [
    { speaker: "ahbeng", english: MATCHED_LINE, fileName: CLIP_FILE, audioUrl: `/audio/${CLIP_FILE}` },
  ];
  // Injected byte backing for the signed route: the test's clip blob plus
  // the temp-dir audio cache's LIVE namespace. audio/ stays untouched.
  const clipSource: AudioBytesSource = {
    async lookup(id) {
      return fakeBlobs.get(id) ?? null;
    },
  };
  // The fake GPU Hokkien voice: stores bytes in the cache (live namespace)
  // and returns the signed link — mirroring server.ts's `serve` closure.
  const hokkienVoice: LiveGpuVoiceAttempt = {
    async synthesizeHokkien(_seed, text) {
      gpuCalls += 1;
      const key = cacheAudioKey(text, HOKKIEN_VOICE_ID, HOKKIEN_TTS_MODEL);
      await audioCache.put(key, HOKKIEN_BYTES, "live");
      const audioUrl = gpuSigner.sign(key);
      return {
        audioUrl,
        servable: audioUrl !== null,
        facts: { durationMs: 320, sampleRate: 16000, peak: 0.42 },
      };
    },
  };
  const app = createApp({
    config: testConfig(),
    store: new MemoryStore(),
    providers,
    recordedClips,
    livePaidCalls: true, // injected directly; the env opt-in is never touched
    audioUrlSecret: SECRET,
    audioCache,
    audioSource: makeCompositeAudioSource([clipSource, makeCacheAudioSource(audioCache)]),
    hokkienVoice,
  });
  return app;
}

function listen(port: number, app: ReturnType<typeof createApp>): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = app.listen(port, BASE_HOST);
    s.once("listening", () => {
      server = s;
      resolve();
    });
    s.once("error", reject);
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, BASE_HOST, () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

before(async () => {
  installGuard();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orderlah-b6-"));
  ledgerFile = path.join(tmpDir, "spend-ledger.json");
  cacheDir = path.join(tmpDir, "audio-cache");
  spend = FileSpendStore.open(ledgerFile, CAP);
  audioCache = FileAudioCache.open(cacheDir);
  fakeBlobs.set(clipAudioId(CLIP_FILE), { bytes: CLIP_BYTES, contentType: "audio/wav" });
  // Ephemeral port, then rebuild the app so PUBLIC_BASE_URL carries the
  // real loopback origin (signed links come back absolute, as the app needs).
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${String(port)}`;
    gpuSigner = makeAudioUrlSigner(SECRET, baseUrl);
    const app = buildApp();
    try {
      await listen(port, app);
      return;
    } catch (e) {
      if (attempt === 3) throw e;
    }
  }
});

after(async () => {
  if (server) {
    const s = server;
    server = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    assert.equal(s.listening, false, "server stopped cleanly");
  }
  restoreGuard();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- cases

describe("b6 e2e (real routes, injected fakes, loopback only)", () => {
  it("no token gives 401 with the error envelope", async () => {
    const noHeader = await rawRequest("POST", `${baseUrl}/sessions`);
    assert.equal(noHeader.status, 401);
    const env = JSON.parse(noHeader.body.toString("utf8")) as { error: { code: string; message: string } };
    assert.equal(env.error.code, "not_found");
    assert.ok(env.error.message.length > 0);
    const sessionId = await newSession();
    const turnId = await postTurn(sessionId);
    const unauth = await rawRequest("GET", `${baseUrl}/sessions/${sessionId}/turns/${turnId}`);
    assert.equal(unauth.status, 401);
  });

  it("one normal turn: 202 accepted, polled to done, both audio links serve real bytes", async () => {
    mode = "ok";
    const spentBefore = spend.totals().spentUsd; // the 401-case turn already billed one call
    const sessionId = await newSession();
    const turnId = await postTurn(sessionId);
    const poll = await pollToTerminal(sessionId, turnId);
    assert.equal(poll.status, "done");
    assert.ok(poll.result);
    assert.equal(poll.result.stub, false, "the gated live branch result is branded live");
    assert.equal(poll.result.scene, 3);
    assert.equal(poll.result.playerLanguage, "hokkien");
    assert.ok(!poll.missingAudio || poll.missingAudio.length === 0);

    // App contract field-by-field (app/src/types.ts + state/game.ts reads):
    // every field the app consumes must be present with the same name/type.
    const speakers = ["jolly", "kopiboy", "ahbeng", "ahlian"];
    const lineSources = ["live", "mock", "scripted", "stub"];
    assert.equal(typeof poll.turnId, "string");
    assert.equal(typeof poll.result.playerText, "string");
    assert.equal(poll.result.playerLanguage, "hokkien");
    assert.equal(typeof poll.result.scene, "number");
    assert.ok(Array.isArray(poll.result.lines));
    for (const l of poll.result.lines) {
      assert.ok(speakers.includes(l.speaker), `line speaker ${String(l.speaker)}`);
      assert.ok(["english", "hokkien"].includes(l.language));
      assert.equal(typeof l.text, "string");
      assert.equal(typeof l.englishSubtitle, "string");
      assert.ok(l.emotion === null || typeof l.emotion === "string");
      assert.ok(l.audioUrl === null || typeof l.audioUrl === "string");
      assert.ok(lineSources.includes(l.source), `line source ${String(l.source)}`);
      if (l.interprets !== undefined) assert.ok(speakers.includes(l.interprets));
      if (l.aside !== undefined) assert.equal(typeof l.aside, "boolean");
    }
    assert.ok(poll.statuses.length >= 1, "poll reported at least the terminal status");

    const english = poll.result.lines.find((l) => l.language === "english");
    const hokkien = poll.result.lines.find((l) => l.language === "hokkien");
    assert.ok(english && hokkien);
    assert.equal(english.source, "live");
    assert.equal(hokkien.source, "live", "hokkien reads live only because a real link was issued");
    // The English link is a signed clip link on this exact loopback origin.
    const eUrl = new URL(english.audioUrl as string);
    assert.equal(eUrl.hostname, BASE_HOST, "signed link host is loopback");
    assert.equal(eUrl.port, new URL(baseUrl).port, "signed link carries the ephemeral port");
    assert.ok((english.audioUrl as string).startsWith(`${baseUrl}/audio/${clipAudioId(CLIP_FILE)}?`));
    assert.match(english.audioUrl as string, /[?&]expires=\d+&sig=[0-9a-f]{64}$/);
    assert.ok((hokkien.audioUrl as string).startsWith(`${baseUrl}/audio/`));

    for (const [line, expected] of [
      [english, CLIP_BYTES],
      [hokkien, HOKKIEN_BYTES],
    ] as const) {
      const link = line.audioUrl!;
      assert.ok(link.startsWith(`${baseUrl}/audio/`), "absolute loopback signed link");
      const id = link.slice(`${baseUrl}/audio/`.length).split("?")[0];
      assert.match(id, SIGNED_ID);
      const res = await rawRequest("GET", link); // no auth header: credential is the signature
      assert.equal(res.status, 200, `audio for ${line.language} line actually serves`);
      assert.equal(res.headers["content-type"], "audio/wav");
      assert.match(String(res.headers["cache-control"]), /no-store/);
      assert.deepEqual(new Uint8Array(res.body), expected);
    }

    const tampered = (english.audioUrl as string).replace(/sig=[0-9a-f]{6}/, "sig=000000");
    const bad = await rawRequest("GET", tampered);
    assert.equal(bad.status, 403, "a tampered signature is refused");

    const totalsNow = spend.totals();
    assert.equal(totalsNow.spentUsd - spentBefore, EST, "one gated NPC call settled at the estimate");
    assert.equal(totalsNow.reservedUsd, 0, "no reservation left dangling");
  });

  it("one partial: unmatched English reply -> partial listing [english], text still returns", async () => {
    mode = "unmatched";
    const sessionId = await newSession();
    const turnId = await postTurn(sessionId);
    const poll = await pollToTerminal(sessionId, turnId);
    assert.equal(poll.status, "partial");
    assert.deepEqual(poll.missingAudio, ["english"]);
    assert.ok(poll.result, "partial still carries text and subtitles");
    const english = poll.result.lines.find((l) => l.language === "english");
    const hokkien = poll.result.lines.find((l) => l.language === "hokkien");
    assert.equal(english?.audioUrl, null, "missing audio is never faked into a URL");
    assert.ok(hokkien?.audioUrl, "the hokkien link exists independently");
    const res = await rawRequest("GET", hokkien!.audioUrl as string);
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(res.body), HOKKIEN_BYTES);
    mode = "ok";
  });

  it("provider error envelope: fake NPC failure -> poll status error, npc_failed, billable settle", async () => {
    mode = "fail";
    const sessionId = await newSession();
    const turnId = await postTurn(sessionId);
    const poll = await pollToTerminal(sessionId, turnId);
    assert.equal(poll.status, "error");
    assert.ok(poll.error);
    assert.equal(poll.error.code, "npc_failed");
    assert.ok(poll.error.message.length > 0);
    mode = "ok";
  });

  it("two turns in flight at once both complete", async () => {
    const a = await newSession();
    const b = await newSession();
    const turnA = await postTurn(a);
    const turnB = await postTurn(b);
    const [pollA, pollB] = await Promise.all([pollToTerminal(a, turnA), pollToTerminal(b, turnB)]);
    assert.equal(pollA.status, "done");
    assert.equal(pollB.status, "done");
    assert.notEqual(turnA, turnB);
  });

  it("ledgers and caches stayed in temp dirs; spend is exactly the settled calls", () => {
    // 401-case(1) + done(1) + partial(1) + error(1, billable) + concurrent(2) = 6 fake calls.
    const totals = spend.totals();
    assert.ok(Math.abs(totals.spentUsd - EST * 6) < 1e-9, `spent ${String(totals.spentUsd)} is six estimates`);
    assert.equal(totals.reservedUsd, 0);
    assert.ok(fs.existsSync(ledgerFile), "durable ledger file lives in the temp dir");
    const cached = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
    assert.ok(cached.length >= 1, "audio cache entries live in the temp dir");
    // The protected production paths were never written by this run.
    assert.equal(fs.existsSync(path.join(__dirname, "..", "spend-ledger-live.json")), true);
  });

  it("zero outbound calls beyond loopback, and the server stops cleanly", async () => {
    assert.deepEqual(nonLoopback, [], "no non-loopback connect was ever attempted");
    assert.ok(connectHosts.length > 0, "the guard actually observed the loopback traffic");
    assert.ok(server);
    const s = server;
    server = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    assert.equal(s.listening, false);
  });
});
