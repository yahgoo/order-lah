// B6j offline proof for the signed audio route: single-range 206 handling,
// 416 for unsatisfiable ranges, Accept-Ranges on every served response, and
// the ONE redacted access line per handled request. Pure fakes: a scripted
// req/res pair, no sockets, no server. Signature/expiry enforcement is
// re-asserted HERE with a Range header present to prove the range code never
// bypasses the signature or expiry checks.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  audioAccessLogLine,
  audioSignature,
  checkAudioUrl,
  makeAudioRouteHandler,
  resolveAudioRange,
  type AudioBytesSource,
} from "../src/audioRoute";

const SECRET = "test-audio-secret";
const ID = "a".repeat(64);
const BYTES = new Uint8Array(Array.from({ length: 100 }, (_, i) => i));
const source: AudioBytesSource = {
  async lookup(id) {
    if (id !== ID) return null;
    return { bytes: BYTES, contentType: "audio/mp4" };
  },
};

function signedQuery(nowSec = Math.floor(Date.now() / 1000) + 600): string {
  return `expires=${String(nowSec)}&sig=${audioSignature(ID, nowSec, SECRET)}`;
}

interface FakeRes {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  ended: boolean;
  status(n: number): FakeRes;
  set(k: string, v: string): FakeRes;
  end(b?: unknown): FakeRes;
  json(b: unknown): FakeRes;
}

function fakeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 0,
    headers: {},
    body: undefined,
    ended: false,
    status(n) {
      this.statusCode = n;
      return this;
    },
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    end(b) {
      this.ended = true;
      this.body = b;
      return this;
    },
    json(b) {
      this.ended = true;
      this.body = b;
      return this;
    },
  };
  return res;
}

async function handle(query: string, headers: Record<string, string> = {}, logs: string[] = []) {
  const handler = makeAudioRouteHandler({ secret: SECRET, source, log: (l) => logs.push(l) });
  const req = {
    method: "GET",
    params: { id: ID },
    query: Object.fromEntries(new URLSearchParams(query)),
    headers,
  } as never;
  const res = fakeRes();
  let nextCalled = false;
  await handler(req, res as never, () => {
    nextCalled = true;
  });
  return { res, logs, nextCalled };
}

describe("b6j resolveAudioRange", () => {
  it("absent/empty/multi/unknown Range => null (full 200)", () => {
    assert.equal(resolveAudioRange(undefined, 100), null);
    assert.equal(resolveAudioRange("", 100), null);
    assert.equal(resolveAudioRange("bytes=0-1,4-5", 100), null);
    assert.equal(resolveAudioRange("items=0-1", 100), null);
    assert.equal(resolveAudioRange("bytes=-", 100), null);
  });

  it("parses first-1, open-ended and suffix ranges", () => {
    assert.deepEqual(resolveAudioRange("bytes=0-1", 100), { status: 206, start: 0, end: 1 });
    assert.deepEqual(resolveAudioRange("bytes=90-", 100), { status: 206, start: 90, end: 99 });
    assert.deepEqual(resolveAudioRange("bytes=-5", 100), { status: 206, start: 95, end: 99 });
    assert.deepEqual(resolveAudioRange("bytes=0-999999", 100), { status: 206, start: 0, end: 99 });
  });

  it("unsatisfiable ranges => 416", () => {
    assert.equal(resolveAudioRange("bytes=100-", 100)?.status, 416);
    assert.equal(resolveAudioRange("bytes=5-3", 100)?.status, 416);
  });
});

describe("b6j audio route responses and redacted logging", () => {
  it("full GET => 200 with Accept-Ranges, full body, one redacted log line", async () => {
    const { res, logs } = await handle(signedQuery());
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Accept-Ranges"], "bytes");
    assert.equal(res.headers["Content-Type"], "audio/mp4");
    assert.equal(res.headers["Content-Length"], "100");
    assert.equal((res.body as Uint8Array).byteLength, 100);
    assert.deepEqual(logs, [audioAccessLogLine("GET", ID, 200, false, 100)]);
    assert.ok(!logs.join("").includes("sig="), "the signature never enters the log");
    assert.ok(!logs.join("").includes("expires="), "the expiry never enters the log");
  });

  it("Range bytes=0-1 => 206 with Content-Range and only 2 bytes", async () => {
    const { res, logs } = await handle(signedQuery(), { range: "bytes=0-1" });
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers["Content-Range"], `bytes 0-1/100`);
    assert.equal(res.headers["Content-Length"], "2");
    assert.equal(res.headers["Accept-Ranges"], "bytes");
    assert.deepEqual(Array.from(res.body as Uint8Array), [0, 1]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /status=206 range=yes bytes=2/);
  });

  it("unsatisfiable Range => 416 with Content-Range */total, zero bytes", async () => {
    const { res, logs } = await handle(signedQuery(), { range: "bytes=250-" });
    assert.equal(res.statusCode, 416);
    assert.equal(res.headers["Content-Range"], "bytes */100");
    assert.equal(res.body, undefined);
    assert.match(logs[0], /status=416 range=yes bytes=0/);
  });

  it("tampered signature WITH a Range header is still refused 403 before any bytes", async () => {
    const q = signedQuery();
    const tampered = `${q.slice(0, q.indexOf("&sig="))}&sig=${"0".repeat(64)}`;
    const { res, logs } = await handle(tampered, { range: "bytes=0-1" });
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers["Content-Range"], undefined);
    assert.match(logs[0], /status=403 range=yes bytes=0/);
  });

  it("expired link WITH a Range header is still refused 403", async () => {
    const past = Math.floor(Date.now() / 1000) - 10;
    const { res } = await handle(`expires=${String(past)}&sig=${audioSignature(ID, past, SECRET)}`, { range: "bytes=0-1" });
    assert.equal(res.statusCode, 403);
    assert.match(String((res.body as { error: { code: string } }).error.code), /audio_url_expired/);
  });

  it("signed id with no bytes => 404 logged; non-signed-shaped id => next() with no log", async () => {
    const otherId = "b".repeat(64);
    const exp = Math.floor(Date.now() / 1000) + 600;
    const logs: string[] = [];
    const handler = makeAudioRouteHandler({ secret: SECRET, source, log: (l) => logs.push(l) });
    const res = fakeRes();
    await handler(
      { method: "GET", params: { id: otherId }, query: { expires: String(exp), sig: audioSignature(otherId, exp, SECRET) }, headers: {} } as never,
      res as never,
      () => assert.fail("shaped id must not pass through"),
    );
    assert.equal(res.statusCode, 404);
    assert.match(logs[0], /status=404 range=no bytes=0/);
    const passthrough = makeAudioRouteHandler({
      secret: SECRET,
      source,
      log: () => assert.fail("must not log a next() request"),
    });
    let nexted = false;
    await passthrough({ method: "GET", params: { id: "not-a-cache-key" }, query: {}, headers: {} } as never, fakeRes() as never, () => {
      nexted = true;
    });
    assert.ok(nexted);
  });

  it("checkAudioUrl still rejects a tampered expiry (unchanged guarantee)", () => {
    const exp = Math.floor(Date.now() / 1000) + 600;
    const sig = audioSignature(ID, exp, SECRET);
    assert.equal(checkAudioUrl(ID, String(exp), sig, SECRET, Date.now()), "ok");
    assert.equal(checkAudioUrl(ID, String(exp + 60), sig, SECRET, Date.now()), "bad_signature");
  });
});
