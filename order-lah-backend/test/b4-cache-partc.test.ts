// B4 Part C — READ-ONLY cache question, no src edits: if a STUB entry is
// written under a key that already holds LIVE bytes, does the stub write
// replace the live entry? This file demonstrates the real behavior of the
// existing AudioCache implementations (interface unchanged by B4).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { cacheAudioKey, FileAudioCache, InMemoryAudioCache } from "../src/audioCache";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const TEXT = "some hokkien line";
const KEY = cacheAudioKey(TEXT, "hokkien-placeholder", "hokkien-tts-unconfirmed");
const liveBytes = new TextEncoder().encode("PAID-LIVE-AUDIO-BYTES");
const stubBytes = new TextEncoder().encode("ORDERLAH-STUB-AUDIO stub:true");

describe("part C: stub write over an existing live key (current behavior)", () => {
  it("InMemoryAudioCache: the stub put REPLACES the live entry — live bytes are gone", async () => {
    const cache = new InMemoryAudioCache();
    await cache.put(KEY, liveBytes, "live");
    assert.deepEqual(await cache.get(KEY, "live"), liveBytes, "precondition: live entry readable");
    await cache.put(KEY, stubBytes, "stub");
    // The namespace lives INSIDE the single slot keyed only by the hash, so
    // the stub write overwrites the live entry outright.
    assert.equal(await cache.get(KEY, "live"), null, "live read now MISSES — the paid live bytes were replaced");
    assert.deepEqual(await cache.get(KEY, "stub"), stubBytes);
  });

  it("FileAudioCache: same replacement on disk (one file per key, namespace inside)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audio-cache-partc-"));
    dirs.push(dir);
    const cache = FileAudioCache.open(dir);
    await cache.put(KEY, liveBytes, "live");
    assert.deepEqual(await cache.get(KEY, "live"), liveBytes);
    await cache.put(KEY, stubBytes, "stub");
    const raw = JSON.parse(fs.readFileSync(path.join(dir, `${KEY}.json`), "utf8")) as { namespace: string };
    assert.equal(raw.namespace, "stub", "the on-disk entry is now the stub one");
    assert.equal(await cache.get(KEY, "live"), null, "live bytes lost for good — nothing to read back");
  });

  it("the reverse direction is equally destructive: a live put replaces a stub entry", async () => {
    const cache = new InMemoryAudioCache();
    await cache.put(KEY, stubBytes, "stub");
    await cache.put(KEY, liveBytes, "live");
    assert.equal(await cache.get(KEY, "stub"), null, "stub read misses after the live overwrite");
    assert.deepEqual(await cache.get(KEY, "live"), liveBytes);
  });

  it("demonstration of the consequence: after replacement, re-fetching live audio costs provider work again", async () => {
    const cache = new InMemoryAudioCache();
    let providerWork = 0;
    const fetchLive = async (): Promise<Uint8Array> => {
      const hit = await cache.get(KEY, "live");
      if (hit !== null) return hit;
      providerWork += 1; // a real live fetch would be a PAID call
      await cache.put(KEY, liveBytes, "live");
      return liveBytes;
    };
    await fetchLive();
    assert.equal(providerWork, 1);
    await cache.put(KEY, stubBytes, "stub"); // stub path writes the same key
    await fetchLive();
    assert.equal(providerWork, 2, "the paid live clip was lost, so it would be paid for AGAIN");
  });
});
