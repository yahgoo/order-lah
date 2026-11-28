// B3 offline Plaud tests — newest-only pickup, id dedupe across cursor-store
// reloads, cursor monotonicity, plaud_unavailable mapping, presigned-URL
// re-fetch, and the injected converter contract (UNIMPLEMENTED without one).
// Everything runs in-process against fakes: no sockets, no HTTP client, no
// child process of any kind is created (the Plaud MCP is never spawned).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  makePlaudCaptureProvider,
  PlaudClient,
  PRESIGNED_URL_TTL_MS,
  type PlaudFile,
  type PlaudFileEntry,
  type PlaudSource,
} from "../src/plaud/client";
import {
  FilePlaudCursorStore,
  InMemoryPlaudCursorStore,
  type PlaudCursorState,
} from "../src/cursor/store";
import { buildWav16kMonoPcm, isWav16kMono, makeMeralionAsrProvider, type AsrHttpRequest, type AsrHttpResponse } from "../src/asr/meralion";
import { StubFailure } from "../src/providers";

const DAY = 86_400_000;
const WAV_BYTES = buildWav16kMonoPcm(new Uint8Array(160).fill(3));

const at = (offsetDays: number): string => new Date(Date.parse("2026-11-01T00:00:00.000Z") + offsetDays * DAY).toISOString();

function entry(id: string, created: string): PlaudFileEntry {
  return { id, name: `${id}.m4a`, createdAt: created, durationMs: 12_000 };
}

function fileOf(id: string, created: string, validDays = 1): PlaudFile {
  return {
    ...entry(id, created),
    // Unique per call, so "a second fetch produced a new URL" is provable.
    presignedUrl: `fake://plaud-download/${id}?token=${String(++urlSeq)}`,
    validUntil: new Date(Date.now() + validDays * DAY).toISOString(),
  };
}

let urlSeq = 0;

// Records every source call so "older recordings are never read" and
// "expired URL => re-fetch" are provable, not just asserted from results.
function makeFakeSource(opts: {
  files: PlaudFileEntry[];
  getImpl?: (id: string) => PlaudFile | null;
  listThrows?: Error;
  getThrows?: Error;
}) {
  const calls = { list: 0, get: [] as string[] };
  const source: PlaudSource = {
    async listFiles() {
      calls.list += 1;
      if (opts.listThrows) throw opts.listThrows;
      return opts.files;
    },
    async get(id) {
      calls.get.push(id);
      if (opts.getThrows) throw opts.getThrows;
      return opts.getImpl ? opts.getImpl(id) : fileOf(id, opts.files.find((f) => f.id === id)?.createdAt ?? at(0));
    },
  };
  return { calls, source };
}

const fakeConverter = {
  toWav16kMono: async (_file: PlaudFile): Promise<Uint8Array> => WAV_BYTES,
};

async function expectCode(code: string, call: () => Promise<unknown>, pattern?: RegExp): Promise<void> {
  const e = await call().then(
    () => null,
    (err: unknown) => err,
  );
  assert.ok(e !== null, `expected a throw with code ${code}`);
  assert.ok(e instanceof StubFailure, `expected StubFailure, got ${String(e)}`);
  assert.equal((e as StubFailure).code, code);
  if (pattern) assert.match((e as Error).message, pattern);
}

describe("b3 plaud newest-only pickup", () => {
  it("delivers exactly the newest unseen recording, one per turn", async () => {
    const { source } = makeFakeSource({ files: [entry("r1", at(1)), entry("r3", at(3)), entry("r2", at(2))] });
    const client = new PlaudClient({ source, cursorStore: new InMemoryPlaudCursorStore(), converter: fakeConverter });
    const first = await client.fetchNewest("s1");
    assert.equal(first?.id, "r3", "newest wins even when the list is unordered");
    const second = await client.fetchNewest("s1");
    assert.equal(second, null, "a second call in the same state delivers nothing new");
  });

  it("picks up each newly synced recording once, oldest backlog never replayed", async () => {
    // Plan §4 newest-only: reading the newest advances the session cursor
    // past everything older, so a pre-existing backlog is never replayed.
    const files: PlaudFileEntry[] = [entry("r1", at(1)), entry("r2", at(2))];
    const { source, calls } = makeFakeSource({ files });
    const client = new PlaudClient({ source, cursorStore: new InMemoryPlaudCursorStore(), converter: fakeConverter });
    assert.equal((await client.fetchNewest("s1"))?.id, "r2", "newest wins even when the list is unordered");
    assert.equal(await client.fetchNewest("s1"), null, "nothing new on the next turn");
    files.push(entry("r3", at(3))); // device syncs a new recording
    assert.equal((await client.fetchNewest("s1"))?.id, "r3");
    assert.equal(await client.fetchNewest("s1"), null);
    assert.deepEqual(calls.get, ["r2", "r3"], "get_file runs only for delivered recordings");
    assert.equal(calls.get.includes("r1"), false, "the older backlog recording is never read");
  });

  it("dedupes by id even when the same recording reappears with a newer timestamp", async () => {
    const files = [entry("r1", at(1))];
    const { source, calls } = makeFakeSource({ files });
    const store = new InMemoryPlaudCursorStore();
    const client = new PlaudClient({ source, cursorStore: store, converter: fakeConverter });
    assert.equal((await client.fetchNewest("s1"))?.id, "r1");
    files.push({ ...entry("r1", at(9)), durationMs: 999 }); // same id, later clock
    assert.equal(await client.fetchNewest("s1"), null);
    assert.deepEqual(calls.get, ["r1"], "the duplicate id is never fetched again");
  });

  it("older recordings are never read after the cursor advances", async () => {
    const old = [entry("r1", at(1)), entry("r2", at(2))];
    const s1 = makeFakeSource({ files: old });
    const store = new InMemoryPlaudCursorStore();
    await new PlaudClient({ source: s1.source, cursorStore: store, converter: fakeConverter }).fetchNewest("s1");
    // A later list that still contains the old ids (plus a new one) reads only the new one.
    const s2 = makeFakeSource({ files: [...old, entry("r9", at(5))] });
    const r = await new PlaudClient({ source: s2.source, cursorStore: store, converter: fakeConverter }).fetchNewest("s1");
    assert.equal(r?.id, "r9");
    assert.deepEqual(s2.calls.get, ["r9"], "recordings at or before the cursor are never fetched");
  });
  it("a malformed row in list_files is skipped, not a crash", async () => {
    const junk = { id: "bad", createdAt: "not-a-date" } as unknown as PlaudFileEntry;
    const { source } = makeFakeSource({ files: [junk, entry("r1", at(1)), null as unknown as PlaudFileEntry] });
    const client = new PlaudClient({ source, cursorStore: new InMemoryPlaudCursorStore(), converter: fakeConverter });
    assert.equal((await client.fetchNewest("s1"))?.id, "r1", "the one undatable/absent row never blocks a valid recording");
  });
});

describe("b3 plaud cursor durability", () => {
  it("the same recording id is never delivered twice, even after a cursor-store reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plaud-cursor-"));
    try {
      const { source, calls } = makeFakeSource({ files: [entry("r7", at(2))] });
      const before = new PlaudClient({ source, cursorStore: FilePlaudCursorStore.open(dir), converter: fakeConverter });
      assert.equal((await before.fetchNewest("sess-A"))?.id, "r7");
      // Simulate a process restart: brand-new store + client over the same dir.
      const after = new PlaudClient({ source, cursorStore: FilePlaudCursorStore.open(dir), converter: fakeConverter });
      assert.equal(await after.fetchNewest("sess-A"), null, "the reloaded cursor suppresses the old id");
      assert.deepEqual(calls.get, ["r7"], "no re-download after restart");
      const persisted = JSON.parse(readFileSync(join(dir, "cursor-sess-A.json"), "utf8")) as PlaudCursorState;
      assert.equal(persisted.version, 1);
      assert.deepEqual(persisted.seenIds, ["r7"]);
      assert.equal(persisted.maxTimeMs, Date.parse(at(2)));
      assert.equal(readFileSync(join(dir, "cursor-sess-A.json"), "utf8").endsWith("\n"), true);
      // Atomic publish leaves no partial/temp artefacts behind, and the file
      // on disk is always complete parseable JSON.
      const leftovers = readdirSync(dir).filter((f) => f.includes(".tmp-"));
      assert.deepEqual(leftovers, [], "temp cursor files are cleaned up after publish");
      assert.doesNotThrow(() => JSON.parse(readFileSync(join(dir, "cursor-sess-A.json"), "utf8")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cursors are per session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plaud-cursor-2-"));
    try {
      const store = FilePlaudCursorStore.open(dir);
      const mk = () => new PlaudClient({ source: makeFakeSource({ files: [entry("r1", at(1))] }).source, cursorStore: store, converter: fakeConverter });
      assert.equal((await mk().fetchNewest("A"))?.id, "r1");
      assert.equal((await mk().fetchNewest("B"))?.id, "r1", "another session has its own cursor");
      assert.equal(await mk().fetchNewest("A"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a corrupt cursor file is treated as absent, never a crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plaud-cursor-3-"));
    try {
      const store = FilePlaudCursorStore.open(dir);
      writeFileSync(join(dir, "cursor-s.json"), "{not json", "utf8");
      assert.equal(await store.get("s"), null);
      await store.set("s", { version: 1, maxTimeMs: 5, seenIds: ["x"], updatedAt: at(0) });
      const back = await store.get("s");
      assert.equal(back?.maxTimeMs, 5);
      assert.deepEqual(back?.seenIds, ["x"]);
      assert.equal(await store.get("missing-session"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects path-shaped session ids instead of writing outside the cursor dir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plaud-cursor-4-"));
    try {
      const store = FilePlaudCursorStore.open(dir);
      await assert.rejects(() => store.set("../escape", { version: 1, maxTimeMs: 0, seenIds: [], updatedAt: at(0) }), /invalid session id/);
      await assert.rejects(() => store.get("a/b"), /invalid session id/);
      assert.equal(existsSync(join(dir, "cursor-..", "escape.json")), false);
      assert.equal(existsSync(join(dir, "cursor-...json")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("b3 plaud unavailable mapping", () => {
  it("a missing source maps to plaud_unavailable, not an exception", async () => {
    const client = new PlaudClient({ source: null, cursorStore: new InMemoryPlaudCursorStore(), converter: fakeConverter });
    await expectCode("plaud_unavailable", () => client.fetchNewest("s1"), /no Plaud capture source/);
    await expectCode("plaud_unavailable", () => PlaudClient.live().fetchNewest("s1"));
  });

  it("a throwing list_files or get_file maps to plaud_unavailable", async () => {
    const lister = makeFakeSource({ files: [], listThrows: new Error("mcp child exited") });
    await expectCode("plaud_unavailable", () => new PlaudClient({ source: lister.source, cursorStore: new InMemoryPlaudCursorStore() }).fetchNewest("s1"), /Plaud list failed/);
    const getter = makeFakeSource({ files: [entry("r1", at(1))], getThrows: new Error("timeout") });
    await expectCode("plaud_unavailable", () => new PlaudClient({ source: getter.source, cursorStore: new InMemoryPlaudCursorStore(), converter: fakeConverter }).fetchNewest("s1"), /get_file failed/);
  });

  it("a vanished recording delivers nothing and leaves the cursor untouched", async () => {
    const { source, calls } = makeFakeSource({ files: [entry("r1", at(1)), entry("r2", at(2))], getImpl: (id) => (id === "r2" ? null : fileOf(id, at(1))) });
    const store = new InMemoryPlaudCursorStore();
    const client = new PlaudClient({ source, cursorStore: store, converter: fakeConverter });
    assert.equal(await client.fetchNewest("s1"), null);
    assert.equal(await store.get("s1"), null, "no cursor advance for a recording we never read");
    assert.deepEqual(calls.get, ["r2"]);
  });

  it("a recording with no usable presigned URL is skipped, not delivered with a dead link", async () => {
    const { source } = makeFakeSource({
      files: [entry("dead", at(5)), entry("good", at(1))],
      getImpl: (id) => (id === "dead" ? { ...fileOf(id, at(5)), presignedUrl: "" } : fileOf(id, at(1))),
    });
    const client = new PlaudClient({ source, cursorStore: new InMemoryPlaudCursorStore(), converter: fakeConverter });
    assert.equal(await client.fetchNewest("s1"), null, "the newest (dead-link) recording is skipped");
    assert.equal((await client.fetchNewest("s1"))?.id, "good", "the session is not wedged by one dead recording");
  });
});

describe("b3 presigned url handling", () => {
  it("URLs are never cached: every pickup re-fetches through the source", async () => {
    const first = makeFakeSource({ files: [entry("r1", at(1))] });
    const store = new InMemoryPlaudCursorStore();
    const rec1 = await new PlaudClient({ source: first.source, cursorStore: store, converter: fakeConverter }).fetchNewest("s1");
    assert.ok(rec1);
    assert.equal(PlaudClient.urlUsable(rec1), true, "inside the documented 24 h window");
    assert.equal(PRESIGNED_URL_TTL_MS, DAY);

    // A second session-style pickup goes back to the source for a fresh URL.
    const second = makeFakeSource({ files: [entry("r2", at(2))] });
    const rec2 = await new PlaudClient({ source: second.source, cursorStore: store, converter: fakeConverter }).fetchNewest("s1");
    assert.ok(rec2);
    assert.notEqual(rec2?.presignedUrl, rec1?.presignedUrl);
    assert.deepEqual(second.calls.get, ["r2"], "the re-fetch went through the client, not a stored URL");
  });

  it("an expired URL is useless and the only recovery is a fresh fetch through the client", async () => {
    // The client stores no URL anywhere: every fetchNewest calls source.get.
    const { source, calls } = makeFakeSource({ files: [entry("r1", at(1))] });
    const store = new InMemoryPlaudCursorStore();
    const issued = await new PlaudClient({ source, cursorStore: store, converter: fakeConverter }).fetchNewest("sess-A");
    assert.ok(issued);

    // 24 h later the issued URL is dead; nothing cached can revive it.
    const later = Date.parse(issued.urlValidUntil) + 1000;
    assert.equal(PlaudClient.urlUsable(issued, later), false);
    assert.equal(PlaudClient.urlUsable(issued, Date.parse(issued.urlValidUntil) - 1000), true);

    // Recovery: go back through the client, which re-fetches from the source
    // and returns a NEW presigned URL (same recording, different session
    // cursor, proving the URL itself is never reused state).
    const fresh = await new PlaudClient({ source, cursorStore: new InMemoryPlaudCursorStore(), converter: fakeConverter }).fetchNewest("sess-B");
    assert.ok(fresh);
    assert.equal(fresh.id, issued.id);
    assert.notEqual(fresh.presignedUrl, issued.presignedUrl, "a fresh presigned URL comes from a new get_file call");
    assert.deepEqual(calls.get, ["r1", "r1"], "the source was consulted again, not a cache");

    // A recording whose link is already expired at pickup time is never
    // delivered with a dead link.
    const stale = makeFakeSource({
      files: [entry("dead", at(5)), entry("good", at(1))],
      getImpl: (id) => (id === "dead" ? { ...fileOf(id, at(5)), validUntil: new Date(Date.now() - 1000).toISOString() } : fileOf(id, at(1))),
    });
    const client = new PlaudClient({ source: stale.source, cursorStore: new InMemoryPlaudCursorStore(), converter: fakeConverter });
    assert.equal(await client.fetchNewest("s2"), null, "the expired newest recording is skipped");
    assert.equal((await client.fetchNewest("s2"))?.id, "good", "the next pickup moves on instead of wedging");
  });
});

describe("b3 wav conversion is injected", () => {
  it("with a fake converter the pickup carries real 16 kHz mono WAV bytes", async () => {
    const { source } = makeFakeSource({ files: [entry("r1", at(1))] });
    const rec = await new PlaudClient({ source, cursorStore: new InMemoryPlaudCursorStore(), converter: fakeConverter }).fetchNewest("s1");
    assert.ok(rec);
    assert.equal(isWav16kMono(rec.wav), true, "bytes labelled WAV really are 16 kHz mono PCM");
  });

  it("without a converter the flow reports UNIMPLEMENTED instead of relabelling raw bytes", async () => {
    const { source, calls } = makeFakeSource({ files: [entry("r1", at(1))] });
    const client = new PlaudClient({ source, cursorStore: new InMemoryPlaudCursorStore() });
    await expectCode("plaud_unavailable", () => client.fetchNewest("s1"), /UNIMPLEMENTED in B3/);
    assert.equal(calls.get.length, 1);
  });

  it("a throwing converter maps to plaud_unavailable and leaves the cursor untouched", async () => {
    const { source } = makeFakeSource({ files: [entry("r1", at(1))] });
    const store = new InMemoryPlaudCursorStore();
    const client = new PlaudClient({
      source,
      cursorStore: store,
      converter: { toWav16kMono: async () => { throw new Error("no transcoder available"); } },
    });
    await expectCode("plaud_unavailable", () => client.fetchNewest("s1"), /conversion failed/);
    assert.equal(await store.get("s1"), null);
  });
});

describe("b3 capture + asr provider wiring (offline, fakes only)", () => {
  it("the capture provider yields an inline WAV ref the ASR provider accepts", async () => {
    const { source } = makeFakeSource({ files: [entry("r1", at(1))] });
    const capture = makePlaudCaptureProvider({ sessionId: "s1", cursorStore: new InMemoryPlaudCursorStore(), source, converter: fakeConverter });
    const clip = await capture.fetchNewest();
    assert.match(clip.clipRef, /^wav:base64:[A-Za-z0-9+/=]+$/);

    const requests: AsrHttpRequest[] = [];
    const asr = makeMeralionAsrProvider({
      apiKey: "test-key-not-a-secret",
      transport: async (req): Promise<AsrHttpResponse> => {
        requests.push(req);
        return { ok: true, status: 200, json: { choices: [{ message: { content: "kopi kosong satu" } }] } };
      },
    });
    assert.equal(await asr.transcribe(clip.clipRef), "kopi kosong satu");
    assert.equal(requests.length, 1);
    const body = JSON.parse(requests[0].body) as { audio_url: string };
    assert.ok(body.audio_url.startsWith("data:audio/wav;base64,"), "the clip reached ASR as a WAV data URL");
  });

  it("the capture provider reports no-new-recording and missing source as plaud_unavailable", async () => {
    const empty = makePlaudCaptureProvider({ sessionId: "s1", cursorStore: new InMemoryPlaudCursorStore(), source: makeFakeSource({ files: [] }).source, converter: fakeConverter });
    await expectCode("plaud_unavailable", () => empty.fetchNewest(), /no new Plaud recording/);
    const none = makePlaudCaptureProvider({ sessionId: "s1", cursorStore: new InMemoryPlaudCursorStore(), source: null });
    await expectCode("plaud_unavailable", () => none.fetchNewest());
  });
});
