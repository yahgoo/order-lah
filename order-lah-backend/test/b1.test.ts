// B1 offline tests: NPC personas/classifier/memory/emotion against the
// stubs, spend-gate wiring with a local fake provider function, and the
// durable local file ledger. No network, no provider, no keys.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { classifyPlayerInput, isApology, isExcuse } from "../src/classify";
import { loadConfig, type Config } from "../src/config";
import { FileSpendStore } from "../src/fileSpend";
import { APPROVED_STUB_LINES } from "../src/fixtures";
import { npcReply } from "../src/npcBrain";
import { parseNpcContract } from "../src/npcContract";
import { EMOTION_TAGS } from "../src/personas";
import { createApp } from "../src/server";
import { makeStubProviders } from "../src/providers";
import { MemoryStore } from "../src/store";
import { checkLiveSpend, gatedLiveCall, InMemoryFakeSpend, PreDispatchError, SpendAccountingError, type SpendStore } from "../src/spend";
import type { MemoryEntry, PlayerClassification, TurnPollResponse } from "../src/types";

const TOKEN = "test-app-token-123";

function mem(scene: number, classification: PlayerClassification): MemoryEntry {
  return {
    scene,
    turnId: "t",
    playerText: "p",
    classification,
    english: "e",
    emotion: "neutral",
    at: new Date().toISOString(),
  };
}

function isEmotionTag(v: string): boolean {
  return (EMOTION_TAGS as readonly string[]).includes(v);
}

describe("B1 classifier (rule-based, offline)", () => {
  it("recognises the order, silence and rudeness", () => {
    assert.equal(classifyPlayerInput("one kopi kosong please"), "match");
    assert.equal(classifyPlayerInput("Kopi Kosong!"), "match");
    assert.equal(classifyPlayerInput(""), "silence");
    assert.equal(classifyPlayerInput("(the helper said nothing)"), "silence");
    assert.equal(classifyPlayerInput("You are the worst, stupid barista"), "rude");
    assert.equal(classifyPlayerInput("here is your teh tarik peng"), "other");
    assert.equal(classifyPlayerInput("kopi kosong with extra sugar"), "other", "contradicted order is not a match");
  });

  it("separates apology from excuse", () => {
    assert.ok(isApology("Sorry lah, my fault"));
    assert.ok(!isApology("But I was busy!"));
    assert.ok(isExcuse("But I was busy!"));
    assert.ok(!isExcuse("Sorry, I was busy"), "apology wins over excuse wording");
  });
});

describe("B1 NPC stub acceptance (plan §11 B1 line)", () => {
  it("Jolly: kopi kosong / silence / rude give 3 different referential replies with emotion tags", () => {
    const jollyOrder = npcReply(1, "one kopi kosong", []);
    const jollySilence = npcReply(1, "", []);
    const jollyRude = npcReply(1, "You stupid useless barista", []);
    for (const r of [jollyOrder, jollySilence, jollyRude]) {
      assert.equal(r.speaker, "jolly");
      assert.ok(isEmotionTag(r.emotion), `emotion tag must be in the fixed set, got ${r.emotion}`);
      assert.ok(r.english.length > 10);
    }
    assert.equal(jollyOrder.emotion, "pleased");
    assert.equal(jollyRude.emotion, "angry");
    const texts = [jollyOrder.english, jollySilence.english, jollyRude.english];
    assert.equal(new Set(texts).size, 3, "the three replies must differ");
    assert.ok(jollyOrder.english.toLowerCase().includes("kopi kosong"), "reply references the correct order");
    assert.ok(
      jollySilence.english.includes(APPROVED_STUB_LINES.jollyOrder),
      "silence reply quotes Jolly's approved line verbatim",
    );
    assert.ok(
      jollyRude.english.includes(APPROVED_STUB_LINES.jollyOrder),
      "rude reply references the approved line verbatim",
    );
  });

  it("Jolly remembers: a second correct order is referential to the first", () => {
    const first = npcReply(1, "kopi kosong", []);
    const second = npcReply(1, "kopi kosong", [mem(1, "match")]);
    assert.notEqual(first.english, second.english, "memory changes the reply");
    assert.equal(second.emotion, "pleased");
  });

  it("Beng: apology vs excuse vs same-mistake-twice give three different replies", () => {
    const onePriorMistake = [mem(3, "other")];
    const apology = npcReply(3, "Sorry ah, my fault next time sure can", onePriorMistake);
    const excuse = npcReply(3, "But I was busy, traffic very late", onePriorMistake);
    const twice = npcReply(3, "here, take your cup", onePriorMistake);
    const texts = [apology.english, excuse.english, twice.english];
    assert.equal(new Set(texts).size, 3, "apology/excuse/repeat are treated differently");
    for (const r of [apology, excuse, twice]) assert.ok(isEmotionTag(r.emotion));
    assert.equal(
      twice.english,
      APPROVED_STUB_LINES.bengEmptyCup,
      "same mistake twice uses the approved line verbatim",
    );
    assert.equal(twice.emotion, "angry");
    assert.ok(!isApology(excuse.english));
  });

  it("Lian: sarcastic about the actual reply, only interjects occasionally, rude gets the approved line", () => {
    const quiet = npcReply(4, "wrong cup again", [mem(4, "other")]); // 1 prior turn — stays out
    const interjects = npcReply(4, "wrong cup again", []); // 0 prior — comments
    assert.match(quiet.english, /^\(Lian chooses not to comment/, "occasional interjection rule");
    assert.ok(interjects.english.length > 10);
    assert.ok(interjects.english.includes(APPROVED_STUB_LINES.lianInvisible));
    const rude = npcReply(4, "shut up useless", []);
    assert.equal(rude.english, APPROVED_STUB_LINES.lianInvisible, "approved line verbatim, never reworded");
    assert.equal(rude.emotion, "sarcastic");
    const silence = npcReply(4, "", []);
    assert.ok(isEmotionTag(silence.emotion));
  });

  it("only the relevant NPC answers per turn: scene selects the speaker", () => {
    assert.equal(npcReply(1, "x", []).speaker, "jolly");
    assert.equal(npcReply(3, "x", []).speaker, "ahbeng");
    assert.equal(npcReply(4, "x", []).speaker, "ahlian");
  });
});

describe("B1 emotion contract parsing", () => {
  it("splits a leading fixed-set tag from the reply text", () => {
    assert.deepEqual(parseNpcContract("[angry] EMPTY CUP already?"), {
      english: "EMPTY CUP already?",
      emotion: "angry",
    });
    assert.deepEqual(parseNpcContract("[pleased]steady on"), { english: "steady on", emotion: "pleased" });
  });

  it("unknown or missing tags fall back to neutral without leaking brackets", () => {
    const unknown = parseNpcContract("[ecstatic] wow");
    assert.equal(unknown.emotion, "neutral");
    assert.ok(!unknown.english.includes("ecstatic"));
    const none = parseNpcContract("plain sentence");
    assert.deepEqual(none, { english: "plain sentence", emotion: "neutral" });
  });
});

describe("B1 session memory over HTTP (stub pipeline)", () => {
  let server: Server;
  let base: string;
  const store = new MemoryStore();

  after(() => {
    if (server) server.close();
  });

  async function api<T>(p: string, init?: RequestInit): Promise<{ status: number; body: T }> {
    const res = await fetch(`${base}${p}`, {
      ...init,
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    });
    return { status: res.status, body: (await res.json()) as T };
  }

  async function poll(sessionId: string, turnId: string): Promise<TurnPollResponse> {
    for (let i = 0; i < 200; i++) {
      const { body } = await api<TurnPollResponse>(`/sessions/${sessionId}/turns/${turnId}`);
      if (["done", "partial", "error"].includes(body.status)) return body;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.fail("no terminal state");
  }

  it("memory entries append each spoken turn and drive referential lines", async () => {
    const config: Config = { ...loadConfig({} as NodeJS.ProcessEnv), appToken: TOKEN, stubStepMs: 0 };
    const app = createApp({ config, store, providers: makeStubProviders() });
    server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const { body: s } = await api<{ sessionId: string }>("/sessions", { method: "POST" });
    const session = store.sessions.get(s.sessionId)!;
    assert.deepEqual(session.memory, []);

    for (let i = 1; i <= 3; i++) {
      const { body: p } = await api<{ turnId: string }>(`/sessions/${s.sessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ source: "plaud" }),
      });
      const terminal = await poll(s.sessionId, p.turnId);
      assert.equal(terminal.status, "done");
      const spoken = store.sessions.get(s.sessionId)!.memory.length;
      assert.equal(spoken, i === 1 ? 1 : i === 2 ? 1 : 2, "scene 2 (visual beat) appends no memory");
    }

    const memory = store.sessions.get(s.sessionId)!.memory;
    assert.equal(memory[0].scene, 1);
    assert.equal(memory[1].scene, 3);
    for (const m of memory) {
      assert.ok(["match", "silence", "rude", "other"].includes(m.classification));
      assert.ok(isEmotionTag(m.emotion));
      assert.ok(m.english.length > 5);
      assert.ok(m.turnId.length > 5);
    }
    // The turn result carries the same referential text + emotion tag.
    const { body: p4 } = await api<{ turnId: string }>(`/sessions/${s.sessionId}/turns`, {
      method: "POST",
      body: JSON.stringify({ source: "plaud" }),
    });
    const poll4 = await poll(s.sessionId, p4.turnId);
    const spokenLine = poll4.result!.lines.find((l) => l.interprets !== undefined && l.language === "hokkien")!;
    const last = store.sessions.get(s.sessionId)!.memory.at(-1)!;
    assert.equal(spokenLine.englishSubtitle, last.english, "subtitle mirrors the memory entry");
    assert.equal(store.sessions.get(s.sessionId)!.memory.length, 3);
  });
});

describe("B1 spend gate wiring (local fake provider function, no network)", () => {
  function recorder(inner: SpendStore, log: string[]): SpendStore {
    return {
      async reserve(c) {
        log.push("reserve");
        return inner.reserve(c);
      },
      async settle(id, c) {
        log.push("settle");
        return inner.settle(id, c);
      },
      async release(id) {
        log.push("release");
        return inner.release(id);
      },
      totals: () => inner.totals(),
    };
  }

  it("reserve happens BEFORE the provider call; settle after success", async () => {
    const log: string[] = [];
    const spend = recorder(new InMemoryFakeSpend(10), log);
    const value = await gatedLiveCall(spend, 1, "fake-npc", async () => {
      log.push("provider");
      return "ok";
    });
    assert.equal(value, "ok");
    assert.deepEqual(log, ["reserve", "provider", "settle"]);
  });

  it("post-dispatch provider failure settles the estimate; release is never called", async () => {
    const log: string[] = [];
    const spend = recorder(new InMemoryFakeSpend(10), log);
    await assert.rejects(
      gatedLiveCall(spend, 1, "fake-npc", async () => {
        log.push("provider");
        throw new Error("provider blew up after dispatch");
      }),
    );
    assert.deepEqual(log, ["reserve", "provider", "settle"]);
    assert.equal(spend.totals().spentUsd, 1);
    assert.equal(spend.totals().reservedUsd, 0);
  });

  it("cap unset => refuse, provider never runs", async () => {
    const log: string[] = [];
    const spend = recorder(new InMemoryFakeSpend(undefined), log);
    await assert.rejects(
      gatedLiveCall(spend, 1, "fake-npc", async () => {
        log.push("provider");
        return "ok";
      }),
      /live_refused/,
    );
    assert.deepEqual(log, ["reserve"], "refusal before the provider call");
  });

  it("cap reached => refuse, provider never runs", async () => {
    const log: string[] = [];
    const inner = new InMemoryFakeSpend(5);
    assert.ok(await inner.reserve(5));
    const spend = recorder(inner, log);
    await assert.rejects(
      gatedLiveCall(spend, 1, "fake-npc", async () => {
        log.push("provider");
        return "ok";
      }),
      /live_refused/,
    );
    assert.deepEqual(log, ["reserve"]);
  });

  it("store error => refuse, provider never runs", async () => {
    const log: string[] = [];
    const broken: SpendStore = {
      async reserve() {
        log.push("reserve");
        throw new Error("ledger disk on fire");
      },
      async settle() {},
      async release() {},
      totals: () => ({ spentUsd: 0, reservedUsd: 0 }),
    };
    await assert.rejects(
      gatedLiveCall(broken, 1, "fake-npc", async () => {
        log.push("provider");
        return "ok";
      }),
      /live_refused/,
    );
    assert.deepEqual(log, ["reserve"]);
  });
});

describe("B1 spend gate safety (conservative billing)", () => {
  function logged(inner: SpendStore, log: string[]): SpendStore {
    return {
      async reserve(c) {
        log.push("reserve");
        return inner.reserve(c);
      },
      async settle(id, c) {
        log.push("settle");
        return inner.settle(id, c);
      },
      async release(id) {
        log.push("release");
        return inner.release(id);
      },
      totals: () => inner.totals(),
    };
  }

  async function billableCase(error: Error): Promise<{ log: string[]; inner: InMemoryFakeSpend }> {
    const log: string[] = [];
    const inner = new InMemoryFakeSpend(10);
    await assert.rejects(
      gatedLiveCall(logged(inner, log), 3, "npc", async () => {
        log.push("provider");
        throw error;
      }),
      (e) => e === error, // the ORIGINAL error is rethrown
    );
    return { log, inner };
  }

  it("pre-dispatch failure releases; provider closure ran but never billable", async () => {
    const log: string[] = [];
    const inner = new InMemoryFakeSpend(10);
    await assert.rejects(
      gatedLiveCall(logged(inner, log), 3, "npc", async () => {
        log.push("provider-closure");
        throw new PreDispatchError("creds incomplete — request not sent");
      }),
      PreDispatchError,
    );
    assert.deepEqual(log, ["reserve", "provider-closure", "release"], "release only for provably pre-dispatch");
    assert.deepEqual(inner.totals(), { spentUsd: 0, reservedUsd: 0 }, "cap headroom returns");
  });

  it("timeout after send: settles the full estimate, never releases", async () => {
    const { log, inner } = await billableCase(new Error("fetch timeout after request was sent"));
    assert.deepEqual(log, ["reserve", "provider", "settle"]);
    assert.deepEqual(inner.totals(), { spentUsd: 3, reservedUsd: 0 });
  });

  it("HTTP 500 after dispatch: settles the full estimate, never releases", async () => {
    const { log, inner } = await billableCase(new Error("NPC provider returned HTTP 500"));
    assert.deepEqual(log, ["reserve", "provider", "settle"]);
    assert.equal(inner.totals().spentUsd, 3);
  });

  it("200 then parse throw (billed but unreadable): settles full estimate, rethrows original", async () => {
    const parseBlowup = new SyntaxError("bad json after billed 200");
    const { log, inner } = await billableCase(parseBlowup);
    assert.deepEqual(log, ["reserve", "provider", "settle"]);
    assert.deepEqual(inner.totals(), { spentUsd: 3, reservedUsd: 0 });
  });

  it("provider runs EXACTLY ONCE when it fails ambiguously (no retry, no fallback)", async () => {
    let calls = 0;
    const inner = new InMemoryFakeSpend(10);
    await assert.rejects(
      gatedLiveCall(inner, 2, "npc", async () => {
        calls += 1;
        throw new Error("connection reset after send");
      }),
    );
    assert.equal(calls, 1, "exactly one provider attempt per gated call");
    assert.equal(inner.totals().spentUsd, 2);
  });

  it("settle store failure => SpendAccountingError, reservation stays pending against the cap", async () => {
    const inner = new InMemoryFakeSpend(10);
    const log: string[] = [];
    const failingSettle: SpendStore = {
      reserve: (c) => inner.reserve(c),
      async settle() {
        log.push("settle-throw");
        throw new Error("ledger disk on fire");
      },
      release: (id) => inner.release(id),
      totals: () => inner.totals(),
    };
    await assert.rejects(
      gatedLiveCall(failingSettle, 4, "npc", async () => {
        log.push("provider");
        return "ok";
      }),
      (e) => e instanceof SpendAccountingError && /reservation rsv-/.test(e.message),
    );
    assert.ok(!log.includes("release"), "nothing released");
    const totals = inner.totals();
    assert.equal(totals.spentUsd, 0);
    assert.equal(totals.reservedUsd, 4, "pending reservation still counts against the cap");
    assert.equal(await inner.reserve(7), null, "4 pending + 7 > cap 10 => refuse");
    assert.ok(await inner.reserve(6), "4 pending + 6 = cap => allowed");
  });

  it("settle failure on an ambiguous provider error also keeps the reservation pending", async () => {
    const inner = new InMemoryFakeSpend(10);
    let calls = 0;
    const failingSettle: SpendStore = {
      reserve: (c) => inner.reserve(c),
      settle: async () => {
        throw new Error("store down");
      },
      release: (id) => inner.release(id),
      totals: () => inner.totals(),
    };
    await assert.rejects(
      gatedLiveCall(failingSettle, 2, "npc", async () => {
        calls += 1;
        throw new Error("timeout after send");
      }),
      SpendAccountingError,
    );
    assert.equal(calls, 1);
    assert.equal(inner.totals().reservedUsd, 2);
  });

  it("NaN, Infinity, 0 and -1 estimates: refused, nothing reserved, provider never called", async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      const log: string[] = [];
      const inner = new InMemoryFakeSpend(10);
      await assert.rejects(
        gatedLiveCall(logged(inner, log), bad, "npc", async () => {
          log.push("provider");
          return "ok";
        }),
        /live_refused.*invalid cost estimate/,
      );
      assert.deepEqual(log, [], "no reserve AND no provider call for invalid estimates");
      assert.deepEqual(inner.totals(), { spentUsd: 0, reservedUsd: 0 });
      const gate = await checkLiveSpend(inner, bad);
      assert.equal(gate.ok, false);
    }
  });
});

describe("B1 FileSpendStore (durable local ledger)", () => {
  const dir = path.join(__dirname, "..", ".test-ledger-" + process.pid);
  const file = path.join(dir, "ledger.json");

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("spend survives a store reload from the same file", async () => {
    const s1 = FileSpendStore.open(file, 10);
    const r = await s1.reserve(4);
    assert.ok(r);
    await s1.settle(r!, 3.5);
    const pending = await s1.reserve(2);
    assert.ok(pending);
    const s2 = FileSpendStore.open(file, 10); // simulates a process restart
    assert.deepEqual(s2.totals(), { spentUsd: 3.5, reservedUsd: 2 });
    // the reloaded reservation still releases
    await s2.release(pending!);
    assert.deepEqual(FileSpendStore.open(file, 10).totals(), { spentUsd: 3.5, reservedUsd: 0 });
  });

  it("cap still enforced after reload; atomic write leaves no temp files", async () => {
    const s = FileSpendStore.open(path.join(dir, "cap-check.json"), 4);
    assert.equal(await s.reserve(5), null);
    assert.ok(fs.existsSync(file));
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.includes(".tmp-")),
      [],
      "temp file was renamed, not left behind",
    );
  });

  it("corrupt ledger fails closed through the gate", async () => {
    const bad = path.join(dir, "bad.json");
    fs.writeFileSync(bad, "{ not json !!", "utf8");
    assert.throws(() => FileSpendStore.open(bad, 10), /unreadable|malformed/);
    // A store whose reserve throws => checkLiveSpend refuses.
    const throwing: SpendStore = {
      reserve: () => {
        throw new Error("corrupt ledger");
      },
      settle: async () => {},
      release: async () => {},
      totals: () => ({ spentUsd: 0, reservedUsd: 0 }),
    };
    const gate = await checkLiveSpend(throwing, 1);
    assert.equal(gate.ok, false);
  });

  it("unwritable path fails closed", async () => {
    const ro = path.join(dir, "ro-dir");
    fs.mkdirSync(ro, { recursive: true });
    const blocked = path.join(ro, "nested", "ledger.json");
    fs.chmodSync(ro, 0o500); // read+execute only: mkdir nested must fail
    try {
      assert.throws(() => FileSpendStore.open(blocked, 10));
    } finally {
      fs.chmodSync(ro, 0o700);
    }
  });

  it("cap recorded in the file must match the process cap (no silent cap change)", async () => {
    const f2 = path.join(dir, "match.json");
    FileSpendStore.open(f2, 10);
    assert.throws(() => FileSpendStore.open(f2, 99), /cap mismatch/);
  });

  it("a pending reservation survives reload and still counts against the cap", async () => {
    const f = path.join(dir, "pending.json");
    const s1 = FileSpendStore.open(f, 10);
    const pending = await s1.reserve(6);
    assert.ok(pending);
    // simulate process restart: same file, same cap
    const s2 = FileSpendStore.open(f, 10);
    assert.deepEqual(s2.totals(), { spentUsd: 0, reservedUsd: 6 });
    assert.equal(await s2.reserve(5), null, "6 pending + 5 > cap 10 => refuse after restart");
    assert.ok(await s2.reserve(4), "6 pending + 4 = cap => allowed");
  });

  it("100 concurrent reserves through the file store never exceed the cap", async () => {
    const f3 = path.join(dir, "concurrent.json");
    const s = FileSpendStore.open(f3, 50);
    const results = await Promise.all(Array.from({ length: 100 }, () => s.reserve(1)));
    assert.equal(results.filter((r) => r !== null).length, 50);
    const totals = s.totals();
    assert.equal(totals.spentUsd + totals.reservedUsd, 50);
  });
});
