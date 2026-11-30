import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UserRole } from "@prisma/client";
import { PaymentsService } from "../payments.service";
import type { AuthUser } from "../../auth/auth.types";

type AnyFn = (...args: any[]) => any;

function mockFn(impl?: AnyFn) {
  const fn = ((...args: any[]) => {
    fn.calls.push(args);
    if (impl) return impl(...args);
    return undefined;
  }) as AnyFn & { calls: any[][] };
  fn.calls = [];
  return fn;
}

function admin(): AuthUser {
  return { id: "a1", email: "a@t.com", fullName: "Admin", role: UserRole.ADMIN };
}

describe("PaymentsService.list filters", () => {
  it("applies ownerId, currency, and createdByUserId to where", async () => {
    const findMany = mockFn(async () => []);
    const count = mockFn(async () => 0);
    const prisma = {
      payment: { findMany, count },
    };
    const settings = {
      getExchangeRates: async () => ({ UAH_TO_USD: 0.024, EUR_TO_USD: 1.05 }),
    };
    const svc = new PaymentsService(prisma as any, settings as any, {} as any, {
      write: async () => ({}),
      buildUpdatePayload: (x: unknown) => x,
    } as any);

    await svc.list(
      {
        ownerId: "mgr-1",
        currency: "uah",
        createdByUserId: "u-2",
        sourceType: undefined,
        page: 1,
        pageSize: 50,
        offset: 0,
        limit: 50,
      },
      admin(),
    );

    assert.equal(findMany.calls.length, 1);
    const whereJson = JSON.stringify(findMany.calls[0][0].where);
    assert.match(whereJson, /"ownerId":"mgr-1"/);
    assert.match(whereJson, /"currency":"UAH"/);
    assert.match(whereJson, /"createdByUserId":"u-2"/);
  });
});
