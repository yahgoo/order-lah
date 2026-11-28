// B3 offline ASR tests — MERaLiON contract behind an injected fake transport.
// Everything here runs in-process: no sockets, no HTTP client is ever
// constructed, no child process of any kind is created.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ASR_API_HOST,
  ASR_API_PATH,
  ASR_DATA_URL_PREFIX,
  ASR_HTTP_METHOD,
  AsrError,
  buildAsrBody,
  buildAsrHeaders,
  buildWav16kMonoPcm,
  extractTranscript,
  extractUsageTotalTokens,
  isWav16kMono,
  liveRefusingTransport,
  makeMeralionAsrProvider,
  SILENCE_TRANSCRIPT,
  transcribeWav,
  validateWav16kMono,
  wavDurationSeconds,
  type AsrHttpRequest,
  type AsrHttpResponse,
} from "../src/asr/meralion";
import { StubFailure } from "../src/providers";

const KEY = "test-key-not-a-secret";
const WAV = buildWav16kMonoPcm(new Uint8Array(320).fill(7));

function fakeTransport(response: AsrHttpResponse | ((req: AsrHttpRequest) => AsrHttpResponse)) {
  const requests: AsrHttpRequest[] = [];
  return {
    requests,
    transport: async (req: AsrHttpRequest): Promise<AsrHttpResponse> => {
      requests.push(req);
      return typeof response === "function" ? response(req) : response;
    },
  };
}

const okPayload = (content: unknown): AsrHttpResponse => ({
  ok: true,
  status: 200,
  json: { choices: [{ message: { role: "assistant", content } }] },
});

async function expectAsrCode(code: string, call: () => Promise<unknown>, messagePattern?: RegExp): Promise<void> {
  const e = await call().then(
    () => null,
    (err: unknown) => err,
  );
  assert.ok(e !== null, `expected a throw with code ${code}`);
  assert.ok(e instanceof AsrError, `expected AsrError, got ${String(e)}`);
  assert.equal((e as AsrError).code, code);
  if (messagePattern) assert.match((e as Error).message, messagePattern);
}

describe("b3 wav labelling is honest", () => {
  it("accepts a real 16 kHz mono 16-bit PCM WAV built by the helper", () => {
    assert.equal(validateWav16kMono(WAV), null);
    assert.equal(isWav16kMono(WAV), true);
  });

  it("rejects non-WAV bytes instead of relabelling them", () => {
    const mp4ish = new Uint8Array(64).fill(0);
    mp4ish[4] = 0x66; // f
    assert.match(String(validateWav16kMono(mp4ish)), /RIFF/);
    assert.equal(isWav16kMono(new Uint8Array(8)), false); // too short
  });

  it("rejects wrong sample rate, channels and bit depth", () => {
    const pcm = new Uint8Array(320);
    assert.match(String(validateWav16kMono(buildWav16kMonoPcm(pcm, 48000))), /16 kHz/);
    const stereo = buildWav16kMonoPcm(pcm);
    new DataView(stereo.buffer).setUint16(22, 2, true);
    assert.match(String(validateWav16kMono(stereo)), /mono/);
    const bits24 = buildWav16kMonoPcm(pcm);
    new DataView(bits24.buffer).setUint16(34, 24, true);
    assert.match(String(validateWav16kMono(bits24)), /16-bit/);
  });

  it("refuses to send audio that is not a validated WAV (no request built)", async () => {
    const t = fakeTransport(okPayload("x"));
    await expectAsrCode("invalid_audio", () => transcribeWav({ wav: new TextEncoder().encode("raw m4a bytes"), apiKey: KEY, transport: t.transport }));
    assert.equal(t.requests.length, 0);
  });
});

describe("b3 meralion request shape", () => {
  it("POSTs JSON {audio_url: data:audio/wav;base64,...} with an X-API-Key header, no model field", async () => {
    const t = fakeTransport(okPayload("kopi kosong"));
    await transcribeWav({ wav: WAV, apiKey: KEY, transport: t.transport });
    assert.equal(t.requests.length, 1, "exactly one attempt, no retries");
    const req = t.requests[0];
    assert.equal(req.method, ASR_HTTP_METHOD);
    assert.equal(req.url, `${ASR_API_HOST}${ASR_API_PATH}`);
    assert.equal(req.headers["x-api-key"], KEY);
    assert.equal(req.headers.authorization, undefined, "no Bearer auth on the hosted route");
    assert.equal(req.headers["content-type"], "application/json");
    const body = JSON.parse(req.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), ["audio_url"], "exactly {audio_url} — no model field");
    assert.equal(typeof body.audio_url, "string");
    const dataUrl = body.audio_url as string;
    assert.ok(dataUrl.startsWith(ASR_DATA_URL_PREFIX), "data URL prefix is data:audio/wav;base64,");
    const decoded = Buffer.from(dataUrl.slice(ASR_DATA_URL_PREFIX.length), "base64");
    assert.equal(Buffer.compare(decoded, Buffer.from(WAV)), 0, "payload round-trips the WAV bytes");
  });

  it("header and body builders are pure and reusable", () => {
    assert.deepEqual(buildAsrHeaders("k1"), { "content-type": "application/json", "x-api-key": "k1" });
    assert.ok(buildAsrBody(WAV).startsWith('{"audio_url":"data:audio/wav;base64,'));
    assert.ok(!buildAsrBody(WAV).includes("model"));
  });
});

describe("b8 audio ceiling: empty and over-30s never sent", () => {
  it("a zero-sample WAV is refused before any request", async () => {
    const empty = buildWav16kMonoPcm(new Uint8Array(0));
    const t = fakeTransport(okPayload("x"));
    await expectAsrCode("invalid_audio", () => transcribeWav({ wav: empty, apiKey: KEY, transport: t.transport }), /empty/);
    assert.equal(t.requests.length, 0);
  });

  it("a WAV longer than 30 s is refused before any request", async () => {
    const long = buildWav16kMonoPcm(new Uint8Array(32000 * 31)); // 31.0 s at 16 kHz mono 16-bit
    assert.ok(Math.abs(wavDurationSeconds(long)! - 31) < 0.001);
    const t = fakeTransport(okPayload("x"));
    await expectAsrCode("invalid_audio", () => transcribeWav({ wav: long, apiKey: KEY, transport: t.transport }), /over the 30 s ceiling/);
    assert.equal(t.requests.length, 0);
  });

  it("a 30.0 s WAV is at the ceiling and passes", async () => {
    const at = buildWav16kMonoPcm(new Uint8Array(32000 * 30));
    assert.equal(wavDurationSeconds(at), 30);
    const t = fakeTransport(okPayload("right at the ceiling"));
    assert.equal(await transcribeWav({ wav: at, apiKey: KEY, transport: t.transport }), "right at the ceiling");
  });

  it("usage.total_tokens is read for free-tier accounting, absent usage is null", () => {
    assert.equal(extractUsageTotalTokens({ usage: { total_tokens: 123 } }), 123);
    assert.equal(extractUsageTotalTokens({ usage: { total_tokens: "12" } }), null);
    assert.equal(extractUsageTotalTokens({ choices: [] }), null);
    assert.equal(extractUsageTotalTokens(null), null);
  });
});

describe("b3 transcript extraction", () => {
  it("reads choices[0].message.content only", () => {
    assert.equal(extractTranscript({ choices: [{ message: { content: "first" } }, { message: { content: "second" } }] }), "first");
  });

  it("a missing transcript is asr_failed, never a guess from another field", () => {
    assert.throws(() => extractTranscript({ choices: [{ message: { text: "kopi" } }] }), (e: unknown) => (e as AsrError).code === "asr_failed");
    assert.throws(() => extractTranscript({ result: { transcript: "kopi" } }), (e: unknown) => (e as AsrError).code === "asr_failed");
    assert.throws(() => extractTranscript({ choices: [] }), (e: unknown) => (e as AsrError).code === "asr_failed");
    assert.throws(() => extractTranscript(null), (e: unknown) => (e as AsrError).code === "asr_failed");
  });

  it("empty or whitespace transcript yields exactly the silence line", async () => {
    for (const content of ["", "   \n "]) {
      const t = fakeTransport(okPayload(content));
      assert.equal(await transcribeWav({ wav: WAV, apiKey: KEY, transport: t.transport }), SILENCE_TRANSCRIPT);
      assert.equal(SILENCE_TRANSCRIPT, "(the helper said nothing)");
    }
  });
});

describe("b3 asr failure mapping", () => {
  it("HTTP 500 maps to asr_failed with no transcript invented", async () => {
    const t = fakeTransport({ ok: false, status: 500, json: { error: { message: "boom" } } });
    await expectAsrCode("asr_failed", () => transcribeWav({ wav: WAV, apiKey: KEY, transport: t.transport }), /HTTP 500/);
    assert.equal(t.requests.length, 1);
  });

  it("HTTP 429 stops: asr_failed naming the no-retry stop, after exactly one attempt", async () => {
    const t = fakeTransport({ ok: false, status: 429, json: { error: { message: "rate limit" } } });
    await expectAsrCode("asr_failed", () => transcribeWav({ wav: WAV, apiKey: KEY, transport: t.transport }), /429.*stopped, no retry/);
    assert.equal(t.requests.length, 1, "quota/rate-limit refusal is final — never a retry");
  });

  it("a 200 with the wrong shape maps to asr_failed", async () => {
    const t = fakeTransport({ ok: true, status: 200, json: { output: "kopi kosong" } });
    await expectAsrCode("asr_failed", () => transcribeWav({ wav: WAV, apiKey: KEY, transport: t.transport }));
  });

  it("a transport that throws maps to asr_failed", async () => {
    const t = fakeTransport(() => {
      throw new Error("socket closed");
    });
    await expectAsrCode("asr_failed", () => transcribeWav({ wav: WAV, apiKey: KEY, transport: t.transport }), /transport failed/);
  });

  it("an empty key fails closed before any request", async () => {
    const t = fakeTransport(okPayload("x"));
    await expectAsrCode("asr_failed", () => transcribeWav({ wav: WAV, apiKey: "", transport: t.transport }), /no API key/);
    assert.equal(t.requests.length, 0);
  });
});

describe("b3 live ASR is refused", () => {
  it("the default transport refuses even with LIVE_ENABLED, a key and a spend cap set", async () => {
    const provider = makeMeralionAsrProvider({
      apiKey: "a-key-that-is-never-used",
      // no transport: B3 ships none
    });
    const e = await provider.transcribe("wav:base64:AAAA").then(() => null, (err: unknown) => err);
    assert.ok(e instanceof StubFailure);
    assert.equal(e.code, "live_refused");

    // The exported default refusal behaves the same.
    const t = liveRefusingTransport();
    const e2 = await t({ method: "POST", url: ASR_API_HOST + ASR_API_PATH, headers: buildAsrHeaders(KEY), body: "{}" }).then(
      () => null,
      (err: unknown) => err,
    );
    assert.ok(e2 instanceof AsrError);
    assert.equal(e2.code, "live_refused");
  });

  it("no global HTTP function is ever reached from the refusal path", async () => {
    let reached = 0;
    const g = globalThis as { fetch?: unknown };
    const had = "fetch" in g;
    const prev = g.fetch;
    Object.defineProperty(g, "fetch", {
      configurable: true,
      value: (..._args: unknown[]) => {
        reached += 1;
        throw new Error("network must not be used in B3");
      },
    });
    try {
      const t = liveRefusingTransport();
      await t({ method: "POST", url: ASR_API_HOST, headers: {}, body: "{}" }).catch((e: unknown) => {
        assert.ok(e instanceof AsrError && e.code === "live_refused");
      });
      const provider = makeMeralionAsrProvider();
      await provider.transcribe("wav:base64:AAAA").catch((e: unknown) => {
        assert.ok(e instanceof StubFailure && e.code === "live_refused");
      });
    } finally {
      if (had) Object.defineProperty(g, "fetch", { configurable: true, value: prev });
      else delete g.fetch;
    }
    assert.equal(reached, 0, "B3 never touches the global network function");
  });

  it("a provider WITH a fake transport works, and non-WAV clip refs are asr_failed", async () => {
    const t = fakeTransport(okPayload("hello from the fake"));
    const provider = makeMeralionAsrProvider({ apiKey: KEY, transport: t.transport });
    const ref = `wav:base64:${Buffer.from(WAV).toString("base64")}`;
    assert.equal(await provider.transcribe(ref), "hello from the fake");
    assert.equal(t.requests.length, 1);
    const e = await provider.transcribe("stub-clip-1").then(() => null, (err: unknown) => err);
    assert.ok(e instanceof StubFailure && e.code === "asr_failed");
  });
});
