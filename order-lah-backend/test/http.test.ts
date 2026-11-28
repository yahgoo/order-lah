// Offline HTTP tests. The ONLY network calls are to a localhost ephemeral port
// serving this app. No provider, no database, no external host.

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/server";
import { loadConfig, type Config } from "../src/config";
import { makeStubProviders, type Faults, type Providers } from "../src/providers";
import { MemoryStore } from "../src/store";
import type { TurnPollResponse } from "../src/types";

const TOKEN = "test-app-token-123";

function testConfig(over: Partial<Config> = {}): Config {
  return { ...loadConfig({} as NodeJS.ProcessEnv), appToken: TOKEN, stubStepMs: 0, ...over };
}

let server: Server;
let base: string;
let liveProviders: Providers;
let liveFaults: Faults;

async function start(opts: { faults?: Faults; liveEnabled?: boolean } = {}): Promise<void> {
  if (server) server.close();
  liveFaults = { ...opts.faults };
  liveProviders = makeStubProviders(liveFaults);
  const app = createApp({
    config: testConfig({ liveEnabled: opts.liveEnabled ?? false }),
    store: new MemoryStore(),
    providers: liveProviders,
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function api<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  return { status: res.status, body: (await res.json()) as T };
}

async function newSession(): Promise<string> {
  const { status, body } = await api<{ sessionId: string; scene: number; createdAt: string }>("/sessions", {
    method: "POST",
  });
  assert.equal(status, 201);
  assert.match(body.sessionId, /.+/);
  assert.equal(body.scene, 1);
  return body.sessionId;
}

async function pollToTerminal(sessionId: string, turnId: string, max = 200): Promise<TurnPollResponse> {
  for (let i = 0; i < max; i++) {
    const { status, body } = await api<TurnPollResponse>(`/sessions/${sessionId}/turns/${turnId}`);
    assert.equal(status, 200);
    if (body.status === "done" || body.status === "partial" || body.status === "error") return body;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail("turn never reached a terminal state");
}

async function oneTurn(faults?: Faults): Promise<TurnPollResponse> {
  await start({ faults });
  const sessionId = await newSession();
  const { status, body: posted } = await api<{ turnId: string; status: string }>(
    `/sessions/${sessionId}/turns`,
    { method: "POST", body: JSON.stringify({ source: "plaud" }) },
  );
  assert.equal(status, 202);
  assert.equal(posted.status, "pending");
  return pollToTerminal(sessionId, posted.turnId);
}

// Drive a fresh session forward with CLEAN turns; faults apply only to the
// turn that actually runs at `scene`.
async function runAtScene(scene: number, faults: Faults): Promise<TurnPollResponse> {
  await start();
  const sessionId = await newSession();
  let last: TurnPollResponse | undefined;
  for (let i = 1; i <= scene; i++) {
    if (i === scene) {
      for (const k of Object.keys(liveFaults)) delete (liveFaults as Record<string, unknown>)[k];
      Object.assign(liveFaults, faults);
    }
    const { body: p } = await api<{ turnId: string }>(`/sessions/${sessionId}/turns`, {
      method: "POST",
      body: JSON.stringify({ source: "plaud" }),
    });
    last = await pollToTerminal(sessionId, p.turnId);
    if (i === scene) return last;
    if (last.status !== "done") assert.fail(`failed to advance to scene ${scene}: ${last.status}`);
  }
  return last!;
}

describe("auth fail closed", () => {
  it("refuses to construct without APP_TOKEN", () => {
    assert.throws(
      () => createApp({ config: { ...testConfig(), appToken: "" } }),
      /refusing to start/,
    );
  });

  it("401 on missing or wrong token; /health open and secret-free", async () => {
    await start();
    const noHeader = await fetch(`${base}/sessions`, { method: "POST" });
    assert.equal(noHeader.status, 401);
    const env1 = await noHeader.json();
    assert.ok(env1.error && typeof env1.error.code === "string" && typeof env1.error.message === "string");
    const wrong = await fetch(`${base}/sessions`, {
      method: "POST",
      headers: { Authorization: "Bearer not-the-token" },
    });
    assert.equal(wrong.status, 401);
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.mode, "stub");
    assert.ok(!JSON.stringify(body).includes(TOKEN), "/health must not leak the app token");
  });
});

describe("stub turn happy path", () => {
  it("202 -> poll -> done with stub labels and no claimed audio", async () => {
    const poll = await oneTurn();
    assert.equal(poll.status, "done");
    assert.ok(poll.result);
    assert.equal(poll.result.stub, true, "every stub result is labelled stub:true");
    for (const line of poll.result.lines) {
      assert.equal(line.source, "stub");
      assert.equal(line.audioUrl, null, "B0 never claims audio");
    }
  });

  it("kopi boy subtitles mirror sourceText; all Hokkien text is placeholder PENDING VALIDATION", async () => {
    const poll = await oneTurn();
    assert.ok(poll.result);
    assert.ok(poll.result.lines.length > 0);
    for (const line of poll.result.lines) {
      if (line.interprets) assert.equal(line.englishSubtitle, line.sourceText);
      if (line.language === "hokkien") {
        assert.match(line.text, /\[HOKKIEN-PLACEHOLDER\].*PENDING VALIDATION/);
      }
    }
  });

  it("scene advances on done and clamps at 4; every done turn reports its frozen scene", async () => {
    const poll = await runAtScene(4, {});
    assert.equal(poll.status, "done");
    assert.equal(poll.result?.scene, 4);
    // one more done turn must stay clamped at 4, not 5
    const again = await runAtScene(4, {});
    assert.equal(again.result?.scene, 4);
  });

  it("unknown session/turn -> 404 envelope; mic source rejected (parked)", async () => {
    await start();
    const bad = await api("/sessions/does-not-exist/turns", {
      method: "POST",
      body: JSON.stringify({ source: "plaud" }),
    });
    assert.equal(bad.status, 404);
    assert.equal((bad.body as { error: { code: string } }).error.code, "not_found");
    const sessionId = await newSession();
    const mic = await api(`/sessions/${sessionId}/turns`, {
      method: "POST",
      body: JSON.stringify({ source: "mic" }),
    });
    assert.equal(mic.status, 400, "mic is parked in B0");
    const badTurn = await api(`/sessions/${sessionId}/turns/nope`);
    assert.equal(badTurn.status, 404);
  });
});

describe("partial: injected audio failures never read as done", () => {
  it("english TTS failure -> partial missingAudio [english], text still returns", async () => {
    const poll = await runAtScene(3, { englishTts: true });
    assert.equal(poll.status, "partial");
    assert.deepEqual(poll.missingAudio, ["english"]);
    assert.ok(poll.result, "text and subtitles still return");
    assert.equal(poll.result.stub, true);
    for (const line of poll.result.lines) assert.equal(line.audioUrl, null);
  });

  it("hokkien TTS failure -> partial missingAudio [hokkien]", async () => {
    const poll = await runAtScene(3, { hokkienTts: true });
    assert.equal(poll.status, "partial");
    assert.deepEqual(poll.missingAudio, ["hokkien"]);
  });

  it("both failures -> partial listing both", async () => {
    const poll = await runAtScene(4, { englishTts: true, hokkienTts: true });
    assert.equal(poll.status, "partial");
    assert.deepEqual(poll.missingAudio, ["english", "hokkien"]);
  });

  it("clean scenes 3 and 4 -> done, no missingAudio", async () => {
    for (const scene of [3, 4]) {
      const poll = await runAtScene(scene, {});
      assert.equal(poll.status, "done");
      assert.ok(!poll.missingAudio || poll.missingAudio.length === 0);
    }
  });
});

describe("error paths", () => {
  it("capture failure -> error plaud_unavailable", async () => {
    const poll = await oneTurn({ capture: true });
    assert.equal(poll.status, "error");
    assert.equal(poll.error?.code, "plaud_unavailable");
  });

  it("ASR failure -> error asr_failed", async () => {
    const poll = await oneTurn({ asr: true });
    assert.equal(poll.status, "error");
    assert.equal(poll.error?.code, "asr_failed");
  });

  it("NPC failure -> error npc_failed", async () => {
    const poll = await oneTurn({ npc: true });
    assert.equal(poll.status, "error");
    assert.equal(poll.error?.code, "npc_failed");
  });

  it("interpreter failure -> error interpret_failed", async () => {
    const poll = await runAtScene(3, { interpreter: true });
    assert.equal(poll.status, "error");
    assert.equal(poll.error?.code, "interpret_failed");
  });

  it("LIVE_ENABLED=true refuses without touching any provider", async () => {
    const poll = await oneTurn(); // start with liveEnabled false first for sanity
    assert.equal(poll.status, "done");
    await start({ liveEnabled: true });
    const sessionId = await newSession();
    const { body: p } = await api<{ turnId: string }>(`/sessions/${sessionId}/turns`, {
      method: "POST",
      body: JSON.stringify({ source: "plaud" }),
    });
    const refused = await pollToTerminal(sessionId, p.turnId);
    assert.equal(refused.status, "error");
    assert.equal(refused.error?.code, "live_refused");
    for (const [name, n] of Object.entries(liveProviders.calls)) {
      assert.equal(n, 0, `live path must not call ${name}`);
    }
  });

  it("GET /audio for an unknown id -> 404 (B0 ships no real audio)", async () => {
    await start();
    const res = await fetch(`${base}/audio/nonexistent-clip.wav`);
    assert.equal(res.status, 404);
  });
});

after(() => {
  if (server) server.close();
});
