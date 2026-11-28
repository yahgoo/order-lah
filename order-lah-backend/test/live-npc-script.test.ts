// Offline proof for scripts/test-live-npc.ts. The script's core runs with an
// INJECTED fake fetch (globalThis.fetch is temporarily replaced) and an env
// record passed as data — process.env is never touched, nothing is ever sent
// to any host, and RUN_LIVE_NPC is only ever present inside the fake env
// record, never in the real test environment.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FIXED_LIVE_NPC_INPUT,
  runBoundedLiveNpcTest,
  type LiveNpcDeps,
} from "../scripts/test-live-npc";

const CANARY = "CANARY-NEVER-PRINTED";
// Synthetic Portal-style credential: the COMPLETE Base64 credential value
// (letters+digits only, as the portal provides it). Offline tests only.
const SYNTH_CRED = `CANARYcredential0123456789abcdef${CANARY.length}`;
const LEDGER_ESTIMATE = "0.02";
const LEDGER_CAP = "1";

interface Captured {
  url: string;
  init: Record<string, unknown>;
}

function makeFetch(handler: (c: Captured) => Promise<unknown>) {
  const calls: Captured[] = [];
  const fn = async (url: unknown, init: unknown) => {
    const c = { url: String(url), init: init as Record<string, unknown> };
    calls.push(c);
    return handler(c);
  };
  return { calls, fetch: fn as unknown as typeof fetch };
}

function okFetch(content: string, usage?: Record<string, unknown>) {
  return makeFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }], usage }),
  }));
}

function failingStatusFetch(status: number) {
  return makeFetch(async () => ({ ok: false, status, json: async () => ({}) }));
}

function hangingFetch() {
  return makeFetch(
    (c) =>
      new Promise((_resolve, reject) => {
        const signal = c.init.signal as AbortSignal;
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
}

function envRecord(
  ledgerFile: string,
  over: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    RUN_LIVE_NPC: "YES",
    INWORLD_API_KEY: SYNTH_CRED,
    INWORLD_MODEL: "test-chat-model",
    SPEND_CAP_USD: LEDGER_CAP,
    LIVE_CALL_EST_USD: LEDGER_ESTIMATE,
    SPEND_LEDGER_FILE: ledgerFile,
    ...over,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return env;
}

async function runWith(
  fake: ReturnType<typeof makeFetch>,
  dir: string,
  deps: { env?: Record<string, string | undefined>; bounds?: Partial<LiveNpcDeps> },
) {
  const original = (globalThis as { fetch?: unknown }).fetch;
  (globalThis as { fetch?: unknown }).fetch = fake.fetch;
  const lines: string[] = [];
  try {
    const code = await runBoundedLiveNpcTest({
      env: deps.env ?? envRecord(path.join(dir, "ledger.json")),
      say: (line) => lines.push(line),
      ...deps.bounds,
    });
    return { code, out: lines.join("\n") };
  } finally {
    (globalThis as { fetch?: unknown }).fetch = original;
  }
}

function withDir<T>(name: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `live-npc-${name}-`));
  return fn(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function readLedger(dir: string): { spentUsd: number; reservations: unknown[] } {
  return JSON.parse(fs.readFileSync(path.join(dir, "ledger.json"), "utf8"));
}

describe("bounded live NPC script — offline proof (fake fetch, no network)", () => {
  it("RUN_LIVE_NPC unset => dry exit before constructing anything", () =>
    withDir("dry", async (dir) => {
      const fake = okFetch("[pleased] Never reached.");
      const { code, out } = await runWith(fake, dir, {
        env: envRecord(path.join(dir, "ledger.json"), { RUN_LIVE_NPC: undefined }),
      });
      assert.equal(code, 0);
      assert.match(out, /DRY EXIT/);
      assert.equal(fake.calls.length, 0, "no request even attempted");
      assert.equal(fs.existsSync(path.join(dir, "ledger.json")), false, "no ledger opened");
      assert.ok(!out.includes(CANARY) && !out.includes(SYNTH_CRED), "credential material never printed");
    }));

  it("success: exactly one bounded call; reply, emotion, usage and ledger printed; key never printed", () =>
    withDir("ok", async (dir) => {
      const fake = okFetch("[angry] EMPTY CUP again?! Apology accepted, for now.", {
        total_tokens: 151,
      });
      const { code, out } = await runWith(fake, dir, {});
      assert.equal(code, 0);
      assert.equal(fake.calls.length, 1, "exactly one provider attempt");
      const c = fake.calls[0];
      assert.match(c.url, /\/v1\/chat\/completions$/);
      const headers = c.init.headers as Record<string, string>;
      assert.equal(headers.Authorization, `Basic ${SYNTH_CRED}`, "used verbatim — never re-encoded");
      const body = JSON.parse(String(c.init.body));
      assert.equal(body.max_tokens, 150);
      assert.equal(body.model, "test-chat-model");
      assert.equal(body.messages[body.messages.length - 1].content, FIXED_LIVE_NPC_INPUT);
      assert.match(out, /reply: EMPTY CUP again\?! Apology accepted, for now\./);
      assert.match(out, /emotion: angry/);
      assert.match(out, /usage: \{"total_tokens":151\}/);
      assert.match(out, /ledger: spent=0\.02 pending=0 headroom=0\.98/);
      assert.ok(!out.includes(CANARY) && !out.includes(SYNTH_CRED), "credential material never printed");
      assert.equal(readLedger(dir).spentUsd, 0.02);
      assert.deepEqual(readLedger(dir).reservations, []);
    }));

  it("timeout after send: settles the full estimate, prints ledger, exits non-zero, no retry", () =>
    withDir("timeout", async (dir) => {
      const fake = hangingFetch();
      const { code, out } = await runWith(fake, dir, { bounds: { timeoutMs: 25 } });
      assert.equal(code, 1);
      assert.equal(fake.calls.length, 1, "no retry after an ambiguous failure");
      assert.match(out, /live npc test FAILED/);
      assert.match(out, /timed out/);
      assert.match(out, /ledger: spent=0\.02 pending=0/);
      assert.ok(!out.includes(CANARY) && !out.includes(SYNTH_CRED), "credential material never printed");
      assert.equal(readLedger(dir).spentUsd, 0.02, "full estimate counted as spent");
      assert.deepEqual(readLedger(dir).reservations, []);
    }));

  it("HTTP 500 after send: settles the full estimate and exits non-zero", () =>
    withDir("http500", async (dir) => {
      const fake = failingStatusFetch(500);
      const { code, out } = await runWith(fake, dir, {});
      assert.equal(code, 1);
      assert.equal(fake.calls.length, 1);
      assert.match(out, /HTTP 500/);
      assert.match(out, /ledger: spent=0\.02 pending=0/);
      assert.ok(!out.includes(CANARY) && !out.includes(SYNTH_CRED), "credential material never printed");
      assert.equal(readLedger(dir).spentUsd, 0.02);
    }));

  it("gate refusal => zero provider calls (cap below estimate, and missing config)", () =>
    withDir("refused", async (dir) => {
      const fake = okFetch("[neutral] Never called.");
      const lowCap = await runWith(fake, dir, {
        env: envRecord(path.join(dir, "ledger.json"), { SPEND_CAP_USD: "0.01" }),
      });
      assert.equal(lowCap.code, 1);
      assert.match(lowCap.out, /live_refused: spend gate refused/);
      assert.equal(fake.calls.length, 0, "refused before any request");
      assert.match(lowCap.out, /ledger: spent=0 pending=0 headroom=0\.01/);

      const noCap = await runWith(fake, dir, {
        env: envRecord(path.join(dir, "ledger.json"), { SPEND_CAP_USD: undefined }),
      });
      assert.equal(noCap.code, 2);
      assert.match(noCap.out, /missing required env: SPEND_CAP_USD/);
      assert.equal(fake.calls.length, 0);
      assert.ok(!noCap.out.includes(CANARY) && !noCap.out.includes(SYNTH_CRED));
    }));

  it("raw keyId:secret pair is rejected: the portal credential is used verbatim", () =>
    withDir("rawpair", async (dir) => {
      const fake = okFetch("[neutral] Never called.");
      const { code, out } = await runWith(fake, dir, {
        env: envRecord(path.join(dir, "ledger.json"), {
          INWORLD_API_KEY: "keyid:secretvalue-not-a-base64-credential",
        }),
      });
      assert.equal(code, 2);
      assert.match(out, /complete Base64 credential/);
      assert.equal(fake.calls.length, 0);
      assert.equal(fs.existsSync(path.join(dir, "ledger.json")), false, "rejected before ledger");
      assert.ok(!out.includes("secretvalue"), "the provided value is not echoed back");
    }));

  it("over-budget payload => PreDispatchError before fetch; reservation released", () =>
    withDir("payload", async (dir) => {
      const fake = okFetch("[neutral] Never called.");
      const { code, out } = await runWith(fake, dir, {
        bounds: { playerText: "x".repeat(20000) },
      });
      assert.equal(code, 1);
      assert.equal(fake.calls.length, 0, "payload budget blocks fetch");
      assert.match(out, /PreDispatchError/);
      assert.match(out, /exceeds budget 8000/);
      assert.match(out, /ledger: spent=0 pending=0 headroom=1/);
      assert.equal(readLedger(dir).spentUsd, 0);
      assert.deepEqual(readLedger(dir).reservations, [], "pre-dispatch release, nothing pending");
    }));
});
