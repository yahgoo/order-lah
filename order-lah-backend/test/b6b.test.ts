// B6b REHEARSAL mode tests. Everything runs against a real createApp server
// bound to 127.0.0.1 on an ephemeral port (node:http client only). The clips
// are the REAL approved recordings, read-only from app/assets/audio, matched
// by sha256 from the code manifest. No provider is live: the socket guard
// below fails the run on any non-loopback connect attempt, the configured
// spend ledger must never even be created, and every paid gate stays closed.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { clipAudioId } from "../src/audioRoute";
import { loadConfig, type Config } from "../src/config";
import { REHEARSAL_CLIP_MANIFEST, loadRehearsalClips } from "../src/rehearsal";
import { createApp } from "../src/server";
import { MemoryStore } from "../src/store";
import type { TurnPollResponse } from "../src/types";

const TOKEN = "b6b-test-app-token";
const SECRET = "b6b-test-audio-url-secret";
const BASE_HOST = "127.0.0.1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const APP_ASSETS = path.join(__dirname, "..", "..", "app", "assets", "audio");

// ---------------------------------------------------------------- loopback guard

const nonLoopback: string[] = [];
const connectHosts: string[] = [];
const origConnect = net.Socket.prototype.connect;

function installGuard(): void {
  net.Socket.prototype.connect = function patched(this: net.Socket, ...args: unknown[]): net.Socket {
    let host = "localhost";
    const first = args[0];
    if (typeof first === "string") host = "localhost"; // unix socket path
    else if (typeof first === "object" && first !== null) {
      const o = first as { host?: unknown; hostname?: unknown };
      host = String(o.host ?? o.hostname ?? "localhost");
    } else if (typeof args[1] === "string") host = String(args[1]);
    connectHosts.push(host);
    if (!LOOPBACK_HOSTS.has(host)) {
      nonLoopback.push(host);
      throw new Error(`B6b guard: refusing non-loopback connect to ${host}`);
    }
    return (origConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof origConnect;
}

function restoreGuard(): void {
  net.Socket.prototype.connect = origConnect;
}

// ---------------------------------------------------------------- http client

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(
  method: "GET" | "POST",
  link: string,
  init: { token?: string | null; json?: unknown } = {},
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
    if (init.token) headers["authorization"] = `Bearer ${init.token}`;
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

// ---------------------------------------------------------------- harness

interface Harness {
  base: string;
  ledgerFile: string;
  close: () => Promise<void>;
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

async function startRehearsal(clipsDir: string, opts: { secret?: string } = {}): Promise<Harness> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const port = await freePort();
    const base = `http://127.0.0.1:${String(port)}`;
    const config: Config = {
      ...loadConfig({} as NodeJS.ProcessEnv),
      appToken: TOKEN,
      publicBaseUrl: base, // absolute signed links, as the phone needs
      rehearsalEnabled: true,
      rehearsalClipsDir: clipsDir,
      liveEnabled: false, // paid gates stay closed
      spendLedgerFile: path.join(path.dirname(clipsDir), "spend-ledger.json"),
      spendCapUsd: 5,
    };
    let server: Server | null = null;
    try {
      const app = createApp({
        config,
        store: new MemoryStore(),
        audioUrlSecret: opts.secret ?? SECRET,
        audioCache: undefined, // default in-memory cache: rehearsal needs no writes
      });
      server = app.listen(port, BASE_HOST);
      await new Promise<void>((resolve, reject) => {
        server!.once("listening", () => resolve());
        server!.once("error", reject);
      });
      return {
        base,
        ledgerFile: config.spendLedgerFile,
        close: () => new Promise<void>((resolve) => server!.close(() => resolve())),
      };
    } catch (e) {
      lastError = e;
      if (server) await new Promise<void>((r) => server!.close(() => r()));
    }
  }
  throw lastError;
}

function manifestCopy(dir: string, skipRole?: string, corruptRole?: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const spec of REHEARSAL_CLIP_MANIFEST) {
    if (spec.role === skipRole) continue;
    const src = path.join(APP_ASSETS, spec.fileName);
    const dst = path.join(dir, spec.fileName);
    fs.copyFileSync(src, dst);
    if (spec.role === corruptRole) fs.appendFileSync(dst, "b6b-corruption"); // breaks the sha256 match
  }
}

async function session(h: Harness): Promise<string> {
  const res = await rawRequest("POST", `${h.base}/sessions`, { token: TOKEN });
  assert.equal(res.status, 201);
  return (JSON.parse(res.body.toString("utf8")) as { sessionId: string }).sessionId;
}

async function turnToTerminal(h: Harness, sessionId: string, json: unknown): Promise<TurnPollResponse> {
  const post = await rawRequest("POST", `${h.base}/sessions/${sessionId}/turns`, { token: TOKEN, json });
  assert.equal(post.status, 202, "turn accepted");
  const { turnId } = JSON.parse(post.body.toString("utf8")) as { turnId: string };
  for (let i = 0; i < 400; i += 1) {
    const poll = await rawRequest("GET", `${h.base}/sessions/${sessionId}/turns/${turnId}`, { token: TOKEN });
    assert.equal(poll.status, 200);
    const body = JSON.parse(poll.body.toString("utf8")) as TurnPollResponse;
    if (body.status === "done" || body.status === "partial" || body.status === "error") return body;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail("turn never reached a terminal state");
}

function assertSignedLink(link: string, h: Harness): string {
  const u = new URL(link);
  assert.equal(u.protocol, "http:");
  assert.equal(u.hostname, BASE_HOST, "links stay on this machine's origin");
  assert.equal(u.port, new URL(h.base).port);
  assert.match(u.pathname.split("/")[2] ?? "", /^[0-9a-f]{64}$/, "signed id is a 64-hex digest");
  assert.match(link, /[?&]expires=\d+&sig=[0-9a-f]{64}$/);
  return link;
}

// The bytes behind a signed link: the manifest clip whose clipAudioId matches
// the link's id, read (only) from the real app asset.
function expectedBytesFor(link: string): Uint8Array {
  const id = new URL(link).pathname.split("/")[2] ?? "";
  for (const spec of REHEARSAL_CLIP_MANIFEST) {
    if (clipAudioId(spec.fileName) === id) {
      return new Uint8Array(fs.readFileSync(path.join(APP_ASSETS, spec.fileName)));
    }
  }
  assert.fail(`signed link id ${id} matches no manifest clip`);
}

// ---------------------------------------------------------------- state

let tmpDir: string;
let clipsDir: string;
let h: Harness;

before(async () => {
  installGuard();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orderlah-b6b-"));
  clipsDir = path.join(tmpDir, "clips");
  manifestCopy(clipsDir);
  h = await startRehearsal(clipsDir);
});

after(async () => {
  if (h) await h.close();
  restoreGuard();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- cases

describe("b6b rehearsal mode", () => {
  it("REHEARSAL_MODE is default-off: only the exact value YES enables it", () => {
    const dflt = loadConfig({} as NodeJS.ProcessEnv);
    assert.equal(dflt.rehearsalEnabled, false);
    assert.equal(dflt.rehearsalClipsDir, "");
    assert.equal(loadConfig({ REHEARSAL_MODE: "YES" } as NodeJS.ProcessEnv).rehearsalEnabled, true);
    for (const v of ["yes", "1", "true", "", "YES ", "NO"]) {
      assert.equal(loadConfig({ REHEARSAL_MODE: v } as NodeJS.ProcessEnv).rehearsalEnabled, false, `"${v}" must not enable rehearsal`);
    }
  });

  it("rehearsal refuses to start without its explicit inputs (fail closed)", () => {
    const base = loadConfig({} as NodeJS.ProcessEnv);
    const cfg: Config = { ...base, appToken: TOKEN, rehearsalEnabled: true, rehearsalClipsDir: "" };
    assert.throws(() => createApp({ config: cfg }), /REHEARSAL_CLIPS_DIR is not set/);
    // dir set but contains nothing manifest-matching: the bundle loads with
    // every role refused, so no clip can be substituted later.
    const empty = path.join(tmpDir, "empty-clips");
    fs.mkdirSync(empty, { recursive: true });
    const bundle = loadRehearsalClips(empty);
    assert.equal(bundle.clips.size, 0);
    assert.equal(bundle.missingRoles.length, REHEARSAL_CLIP_MANIFEST.length);
    // rehearsal without the signing secret is refused: no unsigned path.
    assert.throws(
      () => createApp({ config: { ...cfg, rehearsalClipsDir: clipsDir }, audioUrlSecret: "" }),
      /AUDIO_URL_SECRET/,
    );
  });

  it("/health reports mode rehearsal and leaks nothing", async () => {
    const res = await rawRequest("GET", `${h.base}/health`);
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body.toString("utf8")) as Record<string, unknown>;
    assert.equal(body.mode, "rehearsal");
    assert.equal(body.rehearsal, true);
    assert.equal(body.plaudReady, false);
    assert.ok(!JSON.stringify(body).includes(TOKEN));
    assert.ok(!JSON.stringify(body).includes(SECRET));
  });

  it("one full turn: scenes 1-4 done in order, every clip link serves the exact recorded bytes", async () => {
    const sid = await session(h);
    for (const scene of [1, 2, 3, 4]) {
      const poll = await turnToTerminal(h, sid, { source: "plaud" });
      assert.equal(poll.status, "done", `scene ${scene} with all clips present ends done`);
      assert.ok(poll.result);
      assert.equal(poll.result.scene, scene);
      assert.equal(poll.result.stub, false);
      assert.equal(poll.result.rehearsal, true, "rehearsal results carry the additive marker");
      assert.equal(poll.result.playerText, "ai simi", "fixed approved player line, no capture, no ASR");
      assert.equal(poll.result.playerLanguage, "hokkien");
      assert.ok(!poll.missingAudio || poll.missingAudio.length === 0);
      let audioLines = 0;
      for (const l of poll.result.lines) {
        assert.equal(l.source, "mock", "recorded clips keep the existing badge value");
        assert.ok(l.caption === undefined, "rehearsal adds no captions");
        if (l.audioUrl !== null) {
          audioLines += 1;
          assertSignedLink(l.audioUrl, h);
          const got = await rawRequest("GET", l.audioUrl); // no auth header: the credential is the signature
          assert.equal(got.status, 200, `link ${l.speaker}/${l.language} serves`);
          assert.equal(got.headers["content-type"], "audio/mp4");
          assert.match(String(got.headers["cache-control"]), /no-store/);
          assert.deepEqual(new Uint8Array(got.body), expectedBytesFor(l.audioUrl), "served bytes are the manifest clip");
        }
      }
      assert.ok(audioLines >= 1, `scene ${scene} served at least one clip`);
    }
    // The manifest digests must be exactly the ones Sum fixed / recorded here.
    assert.deepEqual(
      REHEARSAL_CLIP_MANIFEST.map((s) => s.sha256.slice(0, 8)),
      ["21f71411", "58b64d8b", "5209a8cf", "e9f0cd08", "6347391f", "1a83e0d3"],
    );
    assert.equal(fs.existsSync(h.ledgerFile), false, "rehearsal never created or touched a spend ledger — zero spend");
  });

  it("missing clip -> honest partial listing the language, never a substitute", async () => {
    const dir = path.join(tmpDir, "clips-no-s2");
    manifestCopy(dir, "s2-jolly-wheres-my-kopi");
    const h2 = await startRehearsal(dir);
    try {
      const sid = await session(h2);
      const s1 = await turnToTerminal(h2, sid, { source: "plaud" });
      assert.equal(s1.status, "done", "scene 1 still has its clip");
      const poll = await turnToTerminal(h2, sid, { source: "plaud" });
      assert.equal(poll.status, "partial");
      assert.deepEqual(poll.missingAudio, ["hokkien"]);
      const l = poll.result!.lines[0];
      assert.equal(l.audioUrl, null, "no link is issued for an absent clip");
      assert.ok(l.text.length > 0 && l.englishSubtitle.length > 0, "text and subtitle still return");
    } finally {
      await h2.close();
    }
  });

  it("hash-mismatched clip is refused: partial, not a substituted file", async () => {
    const dir = path.join(tmpDir, "clips-corrupt-s1");
    manifestCopy(dir, undefined, "s1-jolly-order"); // same name, altered bytes
    const h3 = await startRehearsal(dir);
    try {
      const bundle = loadRehearsalClips(dir);
      assert.equal(bundle.clips.has("s1-jolly-order"), false, "the altered file matches no manifest digest");
      const sid = await session(h3);
      const poll = await turnToTerminal(h3, sid, { source: "plaud" });
      assert.equal(poll.status, "partial");
      assert.deepEqual(poll.missingAudio, ["hokkien"]);
      assert.equal(poll.result!.lines[0].audioUrl, null);
    } finally {
      await h3.close();
    }
  });

  it("auth stays fail closed and the mic stays parked on the rehearsal server", async () => {
    const noTok = await rawRequest("POST", `${h.base}/sessions`);
    assert.equal(noTok.status, 401);
    const env = JSON.parse(noTok.body.toString("utf8")) as { error: { code: string } };
    assert.equal(env.error.code, "not_found");
    const sid = await session(h);
    const mic = await rawRequest("POST", `${h.base}/sessions/${sid}/turns`, { token: TOKEN, json: { source: "mic" } });
    assert.equal(mic.status, 400, "rehearsal has no mic path either");
    const bogus = await rawRequest("POST", `${h.base}/sessions/${sid}/turns`, { token: TOKEN, json: { source: "telepathy" } });
    assert.equal(bogus.status, 400);
  });

  it("zero outbound beyond loopback while the rehearsal server stops cleanly", async () => {
    assert.deepEqual(nonLoopback, [], "no non-loopback connect was ever attempted");
    assert.ok(connectHosts.length > 0 && connectHosts.every((x) => LOOPBACK_HOSTS.has(x)));
    const closing = h;
    h = await startRehearsal(clipsDir); // reopen proves the bundle loads fresh; then close the old one
    await closing.close();
  });
});
