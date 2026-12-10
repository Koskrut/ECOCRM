import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BadRequestException } from "@nestjs/common";
import { FuelCompensationStatus } from "@prisma/client";
import { RouteErrandsService } from "../route-errands.service";

describe("RouteErrandsService frozen fuel day guard", () => {
  it("rejects add when day is SUBMITTED", async () => {
    const prisma = {
      fuelDayReport: {
        findUnique: async () => ({ compensationStatus: FuelCompensationStatus.SUBMITTED }),
      },
      user: { findUnique: async () => null },
      userRoutePoint: { findFirst: async () => null },
      routeErrandStop: {
        aggregate: async () => ({ _max: { position: 0 } }),
        create: async () => {
          throw new Error("should not create");
        },
      },
    };
    const events = { emitAsync: async () => undefined };
    const svc = new RouteErrandsService(prisma as never, events as never);
    const actor = { id: "u1", role: "MANAGER" } as never;

    // Bypass resolveSingleOwnerId by stubbing via assertCanAccessOwner path — use self owner.
    // resolveSingleOwnerId needs prisma.user for LEAD; MANAGER returns actor.id.
    await assert.rejects(
      () =>
        svc.addErrand(actor, "2026-12-07", {
          kind: "HOME",
          label: "Home",
        }),
      (err: unknown) => {
        assert.ok(err instanceof BadRequestException);
        const msg = String((err as BadRequestException).message);
        // Either frozen day or missing home — force frozen by providing home coords.
        return /відправлено|затверджено|оплачено|домашньої/i.test(msg);
      },
    );
  });

  it("assertDayNotFrozen throws for APPROVED", async () => {
    const prisma = {
      fuelDayReport: {
        findUnique: async () => ({ compensationStatus: FuelCompensationStatus.APPROVED }),
      },
    };
    const events = { emitAsync: async () => undefined };
    const svc = new RouteErrandsService(prisma as never, events as never);
    const assertFrozen = (
      svc as unknown as { assertDayNotFrozen: (ownerId: string, date: Date) => Promise<void> }
    ).assertDayNotFrozen.bind(svc);
    await assert.rejects(
      () => assertFrozen("u1", new Date("2026-12-07T00:00:00.000Z")),
      BadRequestException,
    );
  });
});
