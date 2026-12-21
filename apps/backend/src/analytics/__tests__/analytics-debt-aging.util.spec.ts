import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDebtAgingBuckets } from "../utils/analytics-debt-aging.util";

const dueJune10 = new Date("2026-06-10T00:00:00.000Z");

describe("buildDebtAgingBuckets", () => {
  it("keeps the due day itself out of every bucket", () => {
    const buckets = buildDebtAgingBuckets(
      [{ amount: 100, paymentDueDate: dueJune10 }],
      new Date("2026-06-10T00:30:00.000Z"),
    );
    assert.deepEqual(
      buckets.map((b) => b.ordersCount),
      [0, 0, 0, 0, 0],
    );
  });

  it("counts the next Kyiv day as 1-7, not as still current", () => {
    const buckets = buildDebtAgingBuckets(
      [{ amount: 100.005, paymentDueDate: dueJune10 }],
      new Date("2026-06-10T21:00:00.000Z"),
    );
    assert.equal(buckets[0]?.label, "1-7");
    assert.equal(buckets[0]?.ordersCount, 1);
    assert.equal(buckets[0]?.amount, 100.01);
    assert.equal(
      buckets.slice(1).every((b) => b.ordersCount === 0),
      true,
    );
  });

  it("puts the 8th Kyiv day into 8-14", () => {
    const buckets = buildDebtAgingBuckets(
      [{ amount: 40, paymentDueDate: dueJune10 }],
      new Date("2026-06-17T21:00:00.000Z"),
    );
    assert.equal(buckets[1]?.label, "8-14");
    assert.equal(buckets[1]?.ordersCount, 1);
    assert.equal(buckets[1]?.amount, 40);
  });

  it("ignores debt without a due date and non-positive amounts", () => {
    const buckets = buildDebtAgingBuckets(
      [
        { amount: 10, paymentDueDate: null },
        { amount: 0, paymentDueDate: dueJune10 },
      ],
      new Date("2026-06-20T12:00:00.000Z"),
    );
    assert.equal(
      buckets.every((b) => b.amount === 0),
      true,
    );
  });
});
