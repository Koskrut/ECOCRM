import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BadRequestException } from "@nestjs/common";
import { OrdersService } from "../orders.service";
import type { PrismaService } from "../../prisma/prisma.service";

type PrismaSvc = PrismaService;

function order(overrides: Record<string, unknown> = {}) {
  return {
    id: "o1",
    orderNumber: "100",
    companyId: null,
    clientId: "c1",
    contactId: "c1",
    ownerId: "u1",
    status: "SHIPPED",
    currency: "USD",
    subtotalAmount: 1000,
    discountAmount: 0,
    totalAmount: 1000,
    paidAmount: 0,
    debtAmount: 700,
    creditAmount: 0,
    returnAdjustmentAmount: 300,
    fxWriteOffAmount: 0,
    paymentType: "DEFERRED",
    paymentDueDate: new Date("2026-06-01T00:00:00.000Z"),
    orderStage: "SHIPPED",
    financialStatus: "OVERDUE",
    items: [],
    company: null,
    client: null,
    contact: null,
    ttns: [],
    ...overrides,
  };
}

function service(prisma: PrismaSvc) {
  return new OrdersService(
    prisma,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { emitRecordUpdated() {} } as never,
    {} as never,
    {} as never,
    { syncActiveReservationsForOrder: async () => {} } as never,
  );
}

describe("OrdersService.update financial fields", () => {
  it("clears paymentDueDate instead of keeping the previous date for the status", async () => {
    const existing = order();
    let written: Record<string, unknown> | undefined;
    const prisma = {
      order: {
        findUnique: async () => existing,
        update: async ({ data }: { data: Record<string, unknown> }) => {
          written = data;
          return { ...existing, ...data, items: [] };
        },
      },
      payment: { count: async () => 0 },
    } as unknown as PrismaSvc;

    await service(prisma).update("o1", { paymentDueDate: null });

    assert.equal(written?.paymentDueDate, null);
    assert.equal(written?.financialStatus, "INVOICE_PENDING");
  });

  it("uses the new due date when discount and paymentDueDate change together", async () => {
    const existing = order({ returnAdjustmentAmount: 0, debtAmount: 1000 });
    let written: Record<string, unknown> | undefined;
    const prisma = {
      order: {
        findUnique: async () => existing,
        update: async ({ data }: { data: Record<string, unknown> }) => {
          written = data;
          return { ...existing, ...data, items: [] };
        },
      },
      payment: { count: async () => 0 },
    } as unknown as PrismaSvc;

    await service(prisma).update("o1", {
      discountAmount: 100,
      paymentDueDate: "2027-03-01T00:00:00.000Z",
    });

    assert.equal(written?.debtAmount, 900);
    assert.equal(written?.financialStatus, "AWAITING_PAYMENT");
    assert.ok(written?.paymentDueDate instanceof Date);
  });

  it("subtracts the return adjustment when a discount is edited", async () => {
    const existing = order();
    let written: Record<string, unknown> | undefined;
    const prisma = {
      order: {
        findUnique: async () => existing,
        update: async ({ data }: { data: Record<string, unknown> }) => {
          written = data;
          return { ...existing, ...data, items: [] };
        },
      },
      payment: { count: async () => 0 },
    } as unknown as PrismaSvc;

    await service(prisma).update("o1", { discountAmount: 100 });

    assert.equal(written?.totalAmount, 900);
    assert.equal(written?.debtAmount, 600);
  });

  it("rejects a manual paidAmount when completed payments already exist", async () => {
    let updated = false;
    const prisma = {
      order: {
        findUnique: async () => order({ paidAmount: 0, debtAmount: 700 }),
        update: async () => {
          updated = true;
          return order();
        },
      },
      payment: { count: async () => 2 },
    } as unknown as PrismaSvc;

    await assert.rejects(
      () => service(prisma).update("o1", { paidAmount: 50 }),
      BadRequestException,
    );
    assert.equal(updated, false);
  });
});
