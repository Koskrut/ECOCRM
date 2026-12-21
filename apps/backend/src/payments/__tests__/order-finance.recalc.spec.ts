import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recalcOrderFinance } from "../order-finance.recalc";

const rates = { UAH_TO_USD: 0.025, EUR_TO_USD: 1.1, baseCurrency: "USD" as const };

function harness(order: Record<string, unknown>, payments: Array<Record<string, unknown>>) {
  const updates: Array<Record<string, unknown>> = [];
  const prisma = {
    payment: { findMany: async () => payments },
    order: {
      findUnique: async () => order,
      update: async ({ data }: { data: Record<string, unknown> }) => {
        updates.push(data);
        return data;
      },
    },
  };
  const settings = { getExchangeRates: async () => rates };
  return { prisma, settings, updates };
}

describe("recalcOrderFinance", () => {
  it("keeps a partial UAH payment in the order currency", async () => {
    const { prisma, settings, updates } = harness(
      {
        currency: "UAH",
        totalAmount: 4000,
        subtotalAmount: 4000,
        paidAmount: 0,
        returnAdjustmentAmount: 0,
        fxWriteOffAmount: 0,
        paymentType: "DEFERRED",
        paymentDueDate: null,
        orderStage: "SHIPPED",
        debtAmount: 4000,
      },
      [{ amount: 1500, currency: "UAH", amountUsd: 37.5 }],
    );
    await recalcOrderFinance(prisma as never, settings as never, "o1");
    assert.equal(updates[0]?.paidAmount, 1500);
    assert.equal(updates[0]?.debtAmount, 2500);
  });

  it("converts a USD payment into UAH instead of subtracting dollars from hryvnia", async () => {
    const { prisma, settings, updates } = harness(
      {
        currency: "UAH",
        totalAmount: 4000,
        subtotalAmount: 4000,
        paidAmount: 0,
        returnAdjustmentAmount: 0,
        fxWriteOffAmount: 0,
        paymentType: "DEFERRED",
        paymentDueDate: null,
        orderStage: "SHIPPED",
        debtAmount: 4000,
      },
      [{ amount: 50, currency: "USD", amountUsd: 50 }],
    );
    await recalcOrderFinance(prisma as never, settings as never, "o1");
    assert.equal(updates[0]?.paidAmount, 2000);
    assert.equal(updates[0]?.debtAmount, 2000);
  });

  it("reduces debt by the return adjustment", async () => {
    const { prisma, settings, updates } = harness(
      {
        currency: "USD",
        totalAmount: 1000,
        subtotalAmount: 1000,
        paidAmount: 0,
        returnAdjustmentAmount: 300,
        fxWriteOffAmount: 0,
        paymentType: "DEFERRED",
        paymentDueDate: null,
        orderStage: "SHIPPED",
        debtAmount: 1000,
      },
      [{ amount: 200, currency: "USD", amountUsd: 200 }],
    );
    await recalcOrderFinance(prisma as never, settings as never, "o1");
    assert.equal(updates[0]?.paidAmount, 200);
    assert.equal(updates[0]?.debtAmount, 500);
  });
});
