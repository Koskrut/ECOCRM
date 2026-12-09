import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { OrderSource } from "@prisma/client";
import type { PaymentRequestsService } from "../../../payment-requests/payment-requests.service";
import type { PrismaService } from "../../../prisma/prisma.service";
import { StoreCheckoutPaymentLinkService } from "../store-checkout-payment-link.service";

const OWNER_ID = "cmmkdhy9h02wezuous14oi68a";
const OTHER_ID = "other-contact-id";
const ORDER_ID = "cmv4zi4l60cs401qt72cuocvx";

function makeService(order: Record<string, unknown> | null, opts?: { existingPending?: boolean }) {
  const created: { orderId?: string; dto?: Record<string, unknown> } = {};
  const prisma = {
    order: {
      findUnique: async () => order,
    },
    paymentRequest: {
      findMany: async () =>
        opts?.existingPending
          ? [
              {
                publicToken: "reuse-token",
                status: "PENDING",
                expiresAt: new Date(Date.now() + 86400000),
              },
            ]
          : [],
    },
  } as unknown as PrismaService;

  const paymentRequests = {
    create: async (orderId: string, dto: Record<string, unknown>) => {
      created.orderId = orderId;
      created.dto = dto;
      return { publicToken: "new-token" };
    },
  } as unknown as PaymentRequestsService;

  return {
    service: new StoreCheckoutPaymentLinkService(prisma, paymentRequests),
    created,
  };
}

function crmOrderWithDebt(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    orderNumber: 14030,
    orderSource: OrderSource.CRM,
    clientId: OWNER_ID,
    contactId: OWNER_ID,
    debtAmount: 140,
    currency: "USD",
    exchangeRate: 42.5,
    ...overrides,
  };
}

describe("StoreCheckoutPaymentLinkService.createPaymentLinkForContact", () => {
  it("returns payPath for CRM order with debt when contact is owner", async () => {
    const { service, created } = makeService(crmOrderWithDebt());
    const result = await service.createPaymentLinkForContact(ORDER_ID, OWNER_ID);
    assert.equal(result.payPath, "/pay/new-token");
    assert.equal(result.publicToken, "new-token");
    assert.equal(created.orderId, ORDER_ID);
    assert.equal(created.dto?.purpose, "Оплата замовлення 14030");
    assert.equal(created.dto?.amount, 5950); // 140 * 42.5
  });

  it("reuses active PENDING payment request", async () => {
    const { service, created } = makeService(crmOrderWithDebt(), { existingPending: true });
    const result = await service.createPaymentLinkForContact(ORDER_ID, OWNER_ID);
    assert.equal(result.payPath, "/pay/reuse-token");
    assert.equal(created.orderId, undefined);
  });

  it("forbids foreign contact on CRM order with debt", async () => {
    const { service } = makeService(crmOrderWithDebt());
    await assert.rejects(
      () => service.createPaymentLinkForContact(ORDER_ID, OTHER_ID),
      (err: unknown) => err instanceof ForbiddenException,
    );
  });

  it("rejects order without debt (no pay link)", async () => {
    const { service } = makeService(crmOrderWithDebt({ debtAmount: 0 }));
    await assert.rejects(
      () => service.createPaymentLinkForContact(ORDER_ID, OWNER_ID),
      (err: unknown) =>
        err instanceof BadRequestException &&
        String(err.message).includes("немає суми до сплати"),
    );
  });

  it("still works for STORE order owned by contact", async () => {
    const { service } = makeService(
      crmOrderWithDebt({ orderSource: OrderSource.STORE, currency: "UAH", exchangeRate: null }),
    );
    const result = await service.createPaymentLinkForContact(ORDER_ID, OWNER_ID);
    assert.equal(result.payPath, "/pay/new-token");
  });
});
