import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BadRequestException } from "@nestjs/common";
import { PackingListStatus, ProductKind } from "@prisma/client";
import { PackingListService } from "../packing-list.service";

describe("PackingListService.addKitQtyDelta", () => {
  it("adds delta on top of existing qtyApproved", async () => {
    const setCalls: Array<{ kitProductId: string; qty: number }> = [];
    const svc = Object.create(PackingListService.prototype) as PackingListService;
    (svc as unknown as { get: Function }).get = async () => ({
      id: "pl1",
      status: PackingListStatus.DRAFT,
      capacityLimit: 2000,
      capacityUsed: 7,
      lines: [
        {
          id: "line-1",
          kitProductId: "kit-1",
          qtyApproved: 7,
          kitProduct: { id: "kit-1", sku: "01-100", kind: ProductKind.KIT },
        },
      ],
    });
    (svc as unknown as { addOrSetKitQty: Function }).addOrSetKitQty = async (
      id: string,
      kitProductId: string,
      qtyApproved: number,
    ) => {
      setCalls.push({ kitProductId, qty: qtyApproved });
      return { id, kitProductId, qtyApproved };
    };

    await svc.addKitQtyDelta("pl1", "kit-1", 3);
    assert.deepEqual(setCalls, [{ kitProductId: "kit-1", qty: 10 }]);
  });

  it("starts from zero when kit is not on the list yet", async () => {
    const setCalls: Array<{ kitProductId: string; qty: number }> = [];
    const svc = Object.create(PackingListService.prototype) as PackingListService;
    (svc as unknown as { get: Function }).get = async () => ({
      id: "pl1",
      status: PackingListStatus.DRAFT,
      capacityLimit: 2000,
      capacityUsed: 0,
      lines: [],
    });
    (svc as unknown as { addOrSetKitQty: Function }).addOrSetKitQty = async (
      _id: string,
      kitProductId: string,
      qtyApproved: number,
    ) => {
      setCalls.push({ kitProductId, qty: qtyApproved });
      return {};
    };

    await svc.addKitQtyDelta("pl1", "kit-new", 5);
    assert.deepEqual(setCalls, [{ kitProductId: "kit-new", qty: 5 }]);
  });

  it("rejects non-positive delta and non-draft lists", async () => {
    const svc = Object.create(PackingListService.prototype) as PackingListService;
    (svc as unknown as { get: Function }).get = async () => ({
      id: "pl1",
      status: PackingListStatus.APPROVED,
      capacityLimit: 2000,
      capacityUsed: 1,
      lines: [],
    });

    await assert.rejects(
      () => svc.addKitQtyDelta("pl1", "kit-1", 1),
      (err: unknown) => err instanceof BadRequestException,
    );

    (svc as unknown as { get: Function }).get = async () => ({
      id: "pl1",
      status: PackingListStatus.DRAFT,
      capacityLimit: 2000,
      capacityUsed: 0,
      lines: [],
    });
    await assert.rejects(
      () => svc.addKitQtyDelta("pl1", "kit-1", 0),
      (err: unknown) => err instanceof BadRequestException,
    );
  });
});
