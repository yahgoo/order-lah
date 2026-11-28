// B3 cursor-store offline checks (READ-ONLY against the current code — this
// file never edits src/cursor/store.ts). Runs the four required scenarios:
// (a) sequential advances; (b) fresh instance over the same directory;
// (c) injected failure during an update keeps the previous cursor;
// (d) a simulated crash between the unlink and link steps of an update.
// Crash/failure injection monkey-patches node:fs ONLY inside this test
// process and always restores the original function.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { FilePlaudCursorStore, InMemoryPlaudCursorStore, type PlaudCursorState } from "../src/cursor/store";

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-cursor-test-"));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function cursor(maxTimeMs: number, ids: string[]): PlaudCursorState {
  return { version: 1, maxTimeMs, seenIds: ids, updatedAt: new Date().toISOString() };
}

// Run fn with fs[name] throwing (once, matching `pred`) — simulates a crash
// at that exact step of set(). The original is always restored.
async function withFsCrash(
  name: "linkSync" | "unlinkSync" | "fsyncSync" | "writeSync",
  pred: (args: unknown[]) => boolean,
  fn: () => Promise<unknown>,
): Promise<void> {
  const original = (fs as Record<string, unknown>)[name] as (...a: unknown[]) => unknown;
  let fired = false;
  (fs as Record<string, unknown>)[name] = (...args: unknown[]) => {
    if (!fired && pred(args)) {
      fired = true;
      const err = new Error(`test-injected crash at fs.${name}`) as NodeJS.ErrnoException;
      err.code = "ECRASH";
      throw err;
    }
    return original(...args);
  };
  try {
    await fn();
  } finally {
    (fs as Record<string, unknown>)[name] = original;
    assert.ok(fired, `injected crash at fs.${name} must actually fire`);
  }
}

describe("b3 cursor store (current code, offline)", () => {
  it("(a) sequential advances id1, id2, id3 — get() returns the latest after each", async () => {
    for (const store of [new InMemoryPlaudCursorStore(), FilePlaudCursorStore.open(tmpDir())]) {
      const kind = store instanceof InMemoryPlaudCursorStore ? "in-memory" : "file";
      const c1 = cursor(1000, ["id1"]);
      const c2 = cursor(2000, ["id1", "id2"]);
      const c3 = cursor(3000, ["id1", "id2", "id3"]);
      await store.set("s1", c1);
      assert.deepEqual(await store.get("s1"), c1, `${kind}: after id1`);
      await store.set("s1", c2);
      assert.deepEqual(await store.get("s1"), c2, `${kind}: after id2`);
      await store.set("s1", c3);
      assert.deepEqual(await store.get("s1"), c3, `${kind}: after id3`);
      assert.deepEqual((await store.get("s1"))?.seenIds, ["id1", "id2", "id3"]);
    }
  });

  it("(b) a fresh store instance on the same directory returns the latest cursor and seen ids", async () => {
    const dir = tmpDir();
    const first = FilePlaudCursorStore.open(dir);
    const latest = cursor(3000, ["id1", "id2", "id3"]);
    await first.set("s1", latest);
    await first.set("s2", cursor(500, ["x"]));
    const second = FilePlaudCursorStore.open(dir); // simulates a process restart
    assert.deepEqual(await second.get("s1"), latest);
    assert.deepEqual((await second.get("s2"))?.seenIds, ["x"]);
    assert.equal(await second.get("never-written"), null, "absent session = null, not a crash");
  });

  it("(c) failure injected during an update keeps the previous cursor and a later set() succeeds", async () => {
    const dir = tmpDir();
    const store = FilePlaudCursorStore.open(dir);
    const good = cursor(1000, ["id1"]);
    await store.set("s1", good);

    // Failure while materialising the temp file: the final name is untouched.
    await assert.rejects(
      withFsCrash("fsyncSync", () => true, () => store.set("s1", cursor(2000, ["id1", "id2"]))),
      /test-injected crash at fs.fsyncSync/,
    );
    assert.deepEqual(await store.get("s1"), good, "previous cursor survives, never null");

    // link() fails with a NON-EEXIST error: the code unlinks its temp and
    // throws — the previous cursor must still be intact and readable.
    await assert.rejects(
      withFsCrash("linkSync", () => true, () => store.set("s1", cursor(2000, ["id1", "id2"]))),
      /test-injected crash at fs.linkSync/,
    );
    assert.deepEqual(await store.get("s1"), good);
    const body = fs.readFileSync(path.join(dir, "cursor-s1.json"), "utf8");
    assert.doesNotThrow(() => JSON.parse(body), "the kept cursor is whole JSON, never partial");

    // A later set() succeeds.
    const newer = cursor(3000, ["id1", "id2", "id3"]);
    await store.set("s1", newer);
    assert.deepEqual(await store.get("s1"), newer);
    // No leftover temp files are readable as cursors under final names.
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.endsWith(".json")),
      ["cursor-s1.json", "cursor-s2.json"].filter((f) => fs.existsSync(path.join(dir, f))),
    );
  });

  it("(d) crash between the unlink and the link of an update: DOCUMENTS the real window", async () => {
    const dir = tmpDir();
    const store = FilePlaudCursorStore.open(dir);
    const good = cursor(1000, ["id1"]);
    await store.set("s1", good);
    assert.deepEqual(await store.get("s1"), good, "precondition: a cursor exists");

    // The EEXIST retry swallows unlink errors, so the destructive moment is
    // unlink(final name) INSIDE the catch, immediately followed by the next
    // attempt's link. We observe the gap at the unlink, then simulate the
    // process dying at the very next link — after the old cursor was already
    // unlinked. Nothing restores the final name.
    let targetUnlinks = 0;
    let windowObserved = false;
    const targetFile = path.join(dir, "cursor-s1.json");
    const originalUnlink = fs.unlinkSync;
    const originalLink = fs.linkSync;
    let crashed = false;
    (fs as unknown as { unlinkSync: (p: string) => void }).unlinkSync = (p: string) => {
      if (String(p) === targetFile) {
        targetUnlinks += 1;
        originalUnlink(p);
        if (targetUnlinks === 1) windowObserved = !fs.existsSync(targetFile); // gap is real
        return;
      }
      return originalUnlink(p);
    };
    (fs as unknown as { linkSync: (a: string, b: string) => void }).linkSync = (a: string, b: string) => {
      if (windowObserved && !fs.existsSync(targetFile)) {
        crashed = true;
        const err = new Error("test-injected crash in the unlink→link gap") as NodeJS.ErrnoException;
        err.code = "ECRASH";
        throw err; // dies after the unlink removed the old cursor, before publish
      }
      return originalLink(a, b);
    };
    try {
      await assert.rejects(store.set("s1", cursor(2000, ["id1", "id2"])), /plaud cursor unwritable/);
    } finally {
      (fs as unknown as { unlinkSync: (p: string) => void }).unlinkSync = originalUnlink;
      (fs as unknown as { linkSync: (a: string, b: string) => void }).linkSync = originalLink;
    }
    assert.ok(windowObserved, "a moment with NO readable cursor file really occurs mid-update");
    assert.ok(crashed && targetUnlinks >= 1, "the crash fired at the link right after the destructive unlink");

    // REPORT THE FACT: after a crash in that gap the session has NO cursor
    // file at all. get() returns null for a session that HAD a cursor.
    const after = FilePlaudCursorStore.open(dir);
    const readBack = await after.get("s1");
    assert.equal(readBack, null); // <-- the flaw, asserted as-is, not fixed
  });

  it("(d-normal) the ordinary sequential overwrite works (current code publishes by unlink+link)", async () => {
    const dir = tmpDir();
    const store = FilePlaudCursorStore.open(dir);
    await store.set("s1", cursor(1000, ["id1"]));
    await store.set("s1", cursor(2000, ["id1", "id2"])); // EEXIST path: unlink then link
    const now = await store.get("s1");
    assert.equal(now?.maxTimeMs, 2000);
    assert.deepEqual(now?.seenIds, ["id1", "id2"]);
  });
});
