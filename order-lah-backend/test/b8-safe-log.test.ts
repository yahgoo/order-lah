// B8 TASK 2 proofs — the code-written safe log (src/safeLog.ts). Everything
// is offline: the file lands in a temp dir via the SAFE_LOG_FILE env NAME,
// /health is probed on loopback, and the failed-leg test drives
// handleLiveTurn with an in-process fetch double. No raw stdout/stderr copy
// is involved anywhere: the sink is the injected function.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createApp, bootSafeLog, safeLogAssessment } from "../src/server";
import {
  getSafeLogFile,
  openSafeLog,
  safeLogBootLine,
  safeLogSink,
  setSafeLogFile,
  SAFE_LOG_DEFAULT_NAME,
  SAFE_LOG_FILE_ENV,
} from "../src/safeLog";
import { handleLiveTurn, makeLiveNpcProviders } from "../src/liveTurn";
import { makeInworldTtsProvider } from "../src/inworldTtsClient";
import { InMemoryFakeSpend } from "../src/spend";
import { makeStubProviders } from "../src/providers";
import { MemoryStore } from "../src/store";
import type { Config } from "../src/config";

const testConfig = (): Config => ({
  port: 8787,
  appToken: "test-app-token",
  publicBaseUrl: "",
  liveEnabled: false,
  spendCapUsd: undefined,
  spendLedgerFile: "",
  stubStepMs: 0,
  audioCacheDir: "audio-cache",
  ttsFallbackModel: "",
  rehearsalEnabled: false,
  rehearsalClipsDir: "",
  liveNpcEnabled: false,
  plaudRecordingId: "",
  meralionApiKey: "",
  meralionBaseUrl: "",
  plaudMcpBin: "",
  inworldTtsVoiceId: "",
  liveTurnLimit: 1,
});

describe("b8 safe log", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "ol-safelog-"));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates the file mode 600 and the leg line format carries no body, URL or path", async () => {
    const path = join(dir, "legs.log");
    const file = openSafeLog({ [SAFE_LOG_FILE_ENV]: path });
    assert.equal(file.writable, true);
    assert.equal(statSync(path).mode & 0o777, 0o600, "created mode 600");
    file.log("[live][tts] outcome=failed name=Error code=tts_unavailable status=429 bytes=-");
    file.log(safeLogBootLine(Date.UTC(2026, 10, 28, 12, 0, 0), 4242, "order-lah-backend"));
    const text = readFileSync(path, "utf8");
    const lines = text.trimEnd().split("\n");
    assert.equal(lines.length, 2, "one newline-terminated line per write");
    assert.match(lines[0]!, /^\[live\]\[tts\] outcome=failed name=Error code=tts_unavailable status=429 bytes=-$/);
    assert.match(lines[1]!, /^2026-11-28T12:00:00\.000Z pid=4242 build=order-lah-backend$/);
    for (const line of lines) {
      assert.ok(!line.includes("http"), "no URL of any kind");
      assert.ok(!line.includes(dir), "not even the log path itself");
      assert.ok(!line.includes("audioContent"), "no response body words");
    }
    // The default-path rule (env name unset): the home-directory file name.
    const probe = openSafeLog({ HOME: dir }); // no SAFE_LOG_FILE => $HOME/<default name>
    assert.equal(probe.writable, true);
    probe.log("[live][probe] outcome=ok bytes=-");
    assert.ok(readFileSync(join(dir, SAFE_LOG_DEFAULT_NAME), "utf8").includes("[live][probe]"));
  });

  it("an unwritable path reports writable=false and /health forces liveNpcReady false", async () => {
    const path = join(dir, "unwritable-dir", "x.log"); // parent dir absent => open throws
    const file = openSafeLog({ [SAFE_LOG_FILE_ENV]: path });
    assert.equal(file.writable, false);
    // And the reason-name wiring: createApp with that handle stays false even
    // when every other live condition says ready.
    const app = createApp({ config: testConfig(), liveNpcReady: true, safeLog: file });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    const body = (await res.json()) as Record<string, unknown>;
    server.close();
    assert.equal(body.ok, true);
    assert.equal(body.liveNpcReady, false, "safe_log_unwritable fails the live path closed");
    assert.equal(body.plaudReady, false, "the ready pair never shows without a writable log");
  });

  it("a failed TTS leg writes exactly one redacted line through the sink", async () => {
    const lines: string[] = [];
    const mem = new MemoryStore();
    const session = mem.createSession();
    session.scene = 3;
    const turn = mem.createTurn(session);
    const original = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async () =>
      new Response(JSON.stringify({ code: 429, message: "SECRET-BODY-MARKER should-never-appear" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    try {
      const tts = makeInworldTtsProvider({
        creds: { credential: "test-credential" },
        spend: new InMemoryFakeSpend(1),
        estimatedCostUsd: 0.01,
        maxTextChars: 300,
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
          safeLog: (l) => lines.push(l),
        },
        session,
        turn,
      );
    } finally {
      (globalThis as { fetch: unknown }).fetch = original;
    }
    const ttsLines = lines.filter((l) => l.includes("[live][tts]"));
    assert.equal(ttsLines.length, 1, "exactly one line for the failed leg");
    assert.match(ttsLines[0]!, /outcome=failed .*status=429 bytes=-/);
    assert.ok(!lines.some((l) => l.includes("SECRET-BODY-MARKER")), "the response body never reaches the log");
    assert.ok(!lines.some((l) => l.includes("http") || l.includes("/audio/")), "no URLs, signed or otherwise");
    assert.equal(mem.turns.get(turn.turnId)!.poll.status, "partial");
  });
});

describe("b8 safe log — startup wiring (server.ts + safeLog.ts module state)", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "ol-safelog-boot-"));
  });
  after(() => {
    setSafeLogFile(undefined); // never leak module state into other files
    rmSync(dir, { recursive: true, force: true });
  });

  it("bootSafeLog writes exactly one identity line (timestamp, pid, build marker) for a writable file", () => {
    const path = join(dir, "boot.log");
    const file = openSafeLog({ [SAFE_LOG_FILE_ENV]: path });
    const out = { logs: [] as string[], errors: [] as string[], log(l: string) { this.logs.push(l); }, error(l: string) { this.errors.push(l); } };
    bootSafeLog(file, out);
    const text = readFileSync(path, "utf8").trimEnd().split("\n");
    assert.equal(text.length, 1);
    assert.match(text[0]!, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z pid=\d+ build=order-lah-backend$/);
    assert.equal(out.errors.length, 0);
  });

  it("bootSafeLog notices an unwritable file with the reason name alone", () => {
    const file = openSafeLog({ [SAFE_LOG_FILE_ENV]: join(dir, "no-dir", "x.log") });
    const out = { logs: [] as string[], errors: [] as string[], log(l: string) { this.logs.push(l); }, error(l: string) { this.errors.push(l); } };
    bootSafeLog(file, out);
    assert.ok(out.errors.some((l) => l.includes("safe_log_unwritable")));
  });

  it("safeLogAssessment: unwritable log + ready live => false with the reason line; refusal counts and ready land in the file; stub mode stays quiet", async () => {
    const unwritable = openSafeLog({ [SAFE_LOG_FILE_ENV]: join(dir, "missing-dir", "x.log") });
    const outA = { errors: [] as string[], log() { return undefined; }, error(l: string) { this.errors.push(l); } };
    const readyLive = { liveNpcReady: true, livePaidCalls: true, refusals: [] as string[] };
    assert.equal(safeLogAssessment({ file: unwritable, live: readyLive, enabled: true, rehearsalOn: false, out: outA }), false);
    assert.ok(outA.errors.some((l) => l.includes("safe_log_unwritable")));

    const path = join(dir, "assess.log");
    const file = openSafeLog({ [SAFE_LOG_FILE_ENV]: path });
    const outB = { logs: [] as string[], errors: [] as string[], log(l: string) { this.logs.push(l); }, error(l: string) { this.errors.push(l); } };
    assert.equal(safeLogAssessment({ file, live: { liveNpcReady: false, livePaidCalls: true, refusals: ["r1", "r2"] }, enabled: true, rehearsalOn: false, out: outB }), false);
    assert.equal(safeLogAssessment({ file, live: readyLive, enabled: true, rehearsalOn: false, out: outB }), true);
    assert.equal(safeLogAssessment({ file, live: readyLive, enabled: false, rehearsalOn: false, out: outB }), true, "the flag is (liveNpcReady AND writable); the closed-LIVE_ENABLED case can never reach ready=true in main — the stub statement still prints");
    assert.ok(outB.logs.some((l) => l.startsWith("mode: stub")), "the closed-mode statement printed");
    const text = readFileSync(path, "utf8");
    assert.ok(text.includes("[live][startup] outcome=refused reasons=2"));
    assert.ok(text.includes("[live][startup] chain=ready"));

    // And the health flip through the MODULE-LEVEL handle (no explicit dep):
    setSafeLogFile(unwritable);
    assert.equal(getSafeLogFile(), unwritable);
    const app = createApp({ config: testConfig(), liveNpcReady: true });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const body = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as Record<string, unknown>;
    server.close();
    assert.equal(body.liveNpcReady, false, "the module-level unwritable handle gates /health too");
    setSafeLogFile(undefined);
  });

  it("safeLogSink is the module handle when set and undefined before boot", () => {
    assert.equal(safeLogSink(), undefined, "no boot = no sink (tests keep the console fallback)");
    const file = openSafeLog({ [SAFE_LOG_FILE_ENV]: join(dir, "sink.log") });
    setSafeLogFile(file);
    const sink = safeLogSink();
    assert.ok(sink);
    sink!("[live][sink] outcome=ok bytes=-");
    setSafeLogFile(undefined);
    assert.ok(readFileSync(join(dir, "sink.log"), "utf8").includes("[live][sink] outcome=ok"));
  });

  it("handleLiveTurn with no injected sink still emits its leg lines (console fallback)", async () => {
    const mem = new MemoryStore();
    const session = mem.createSession();
    session.scene = 3;
    const turn = mem.createTurn(session);
    const original = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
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
          liveEnglishTts: { async synth() { return { audioUrl: null }; } },
        },
        session,
        turn,
      );
    } finally {
      console.log = original;
    }
    assert.ok(lines.some((l) => l.includes("[live][tts] outcome=unservable")), "the fallback sink still delivers leg lines");
  });
});
