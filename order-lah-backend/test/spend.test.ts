// Spend cap tests — pure in-memory, no network, no database.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkLiveSpend, InMemoryFakeSpend, type SpendStore } from "../src/spend";

describe("InMemoryFakeSpend atomicity", () => {
  it("100 concurrent reserve(1) against cap 50 grants exactly 50 and never exceeds", async () => {
    const spend = new InMemoryFakeSpend(50);
    const results = await Promise.all(Array.from({ length: 100 }, () => spend.reserve(1)));
    const granted = results.filter((r) => r !== null);
    assert.equal(granted.length, 50, "exactly cap/cost reservations succeed");
    assert.equal(new Set(granted).size, 50, "reservation ids are unique");
    const totals = spend.totals();
    assert.equal(totals.spentUsd + totals.reservedUsd, 50, "spent+reserved never exceeds cap");
  });

  it("reserve + settle + release keep totals correct and cap holds after settle", async () => {
    const spend = new InMemoryFakeSpend(10);
    const a = await spend.reserve(4);
    const b = await spend.reserve(4);
    assert.ok(a && b);
    assert.equal(await spend.reserve(3), null, "4+4+3 > 10 refused");
    assert.ok(await spend.reserve(2), "4+4+2 = 10 exactly at cap succeeds");
  });

  it("settle frees the reservation as spend; further reserves respect the cap", async () => {
    const spend = new InMemoryFakeSpend(10);
    const a = await spend.reserve(4);
    await spend.settle(a!);
    const { spentUsd, reservedUsd } = spend.totals();
    assert.equal(spentUsd, 4);
    assert.equal(reservedUsd, 0);
    assert.ok(await spend.reserve(6));
    assert.equal(await spend.reserve(1), null);
  });

  it("release returns the reservation without spending", async () => {
    const spend = new InMemoryFakeSpend(10);
    const a = await spend.reserve(9);
    await spend.release(a!);
    assert.deepEqual(spend.totals(), { spentUsd: 0, reservedUsd: 0 });
    assert.ok(await spend.reserve(10));
  });

  it("cap unset by default: every reserve is refused (no number decided here)", async () => {
    const spend = new InMemoryFakeSpend();
    assert.equal(await spend.reserve(0.001), null);
    const gate = await checkLiveSpend(spend, 1);
    assert.equal(gate.ok, false);
  });
});

describe("checkLiveSpend fails closed", () => {
  it("store error => refuse, never fall through", async () => {
    const broken: SpendStore = {
      async reserve(): Promise<string> {
        throw new Error("connection refused");
      },
      async settle() {},
      async release() {},
      totals: () => ({ spentUsd: 0, reservedUsd: 0 }),
    };
    const gate = await checkLiveSpend(broken, 0.5);
    assert.equal(gate.ok, false);
    assert.match((gate as { reason: string }).reason, /spend store error/);
  });

  it("cap reached => refuse", async () => {
    const spend = new InMemoryFakeSpend(5);
    const first = await checkLiveSpend(spend, 5);
    assert.equal(first.ok, true);
    const second = await checkLiveSpend(spend, 0.01);
    assert.equal(second.ok, false);
  });

  it("happy gate path returns a reservation id", async () => {
    const spend = new InMemoryFakeSpend(100);
    const gate = await checkLiveSpend(spend, 2);
    assert.equal(gate.ok, true);
    assert.ok((gate as { reservationId: string }).reservationId);
  });
});
