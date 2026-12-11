import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { PackingListStatus, ProductKind } from "@prisma/client";
import { PackingListService } from "../packing-list.service";

type AnyRec = Record<string, unknown>;

function makeSvc(state: {
  kit?: { id: string; sku: string; name: string } | null;
  approvedLists?: AnyRec[];
  currentApprovedId?: string | null;
  newestApprovedId?: string | null;
  telegramCalls?: AnyRec[];
}) {
  const telegramCalls = state.telegramCalls ?? [];
  const lineUpdates: AnyRec[] = [];
  const lineCreates: AnyRec[] = [];
  let createdSeq = 0;

  const svc = Object.create(PackingListService.prototype) as PackingListService;
  (svc as unknown as { logger: { warn: () => void } }).logger = { warn: () => undefined };
  (svc as unknown as { calculations: AnyRec }).calculations = {
    getAvailability: async () => ({ available: 3 }),
    getKitCapacity: async () => ({ maxBuildNow: 20 }),
    getDemandByProduct: async () => new Map(),
  };
  (svc as unknown as { telegram?: AnyRec }).telegram = {
    getStaffGroupChatId: async () => "-100999",
    sendMessageToChat: async (chatId: string, text: string, options?: AnyRec) => {
      telegramCalls.push({ chatId, text, options });
      return { messageId: 1 };
    },
  };
  (svc as unknown as { prisma: AnyRec }).prisma = {
    product: {
      findFirst: async () => state.kit ?? null,
    },
    packingList: {
      findMany: async () => state.approvedLists ?? [],
      findFirst: async (args: AnyRec) => {
        const where = args.where as AnyRec;
        if (where?.cycleStart != null) {
          return state.currentApprovedId ? { id: state.currentApprovedId } : null;
        }
        return state.newestApprovedId ? { id: state.newestApprovedId } : null;
      },
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        cycleEnd: new Date("2026-03-15T00:00:00.000Z"),
      }),
    },
    packingListLine: {
      update: async ({ where, data }: { where: { id: string }; data: AnyRec }) => {
        lineUpdates.push({ id: where.id, ...data });
        return {};
      },
      create: async ({ data }: { data: AnyRec }) => {
        createdSeq += 1;
        const row = {
          id: `new-line-${createdSeq}`,
          qtyApproved: data.qtyApproved,
          qtyPacked: data.qtyPacked,
        };
        lineCreates.push({ ...data, id: row.id });
        return row;
      },
    },
  };

  return { svc, lineUpdates, lineCreates, telegramCalls };
}

describe("PackingListService.receiveBySku", () => {
  it("routes to oldest underfilled APPROVED line and notifies Telegram", async () => {
    const { svc, lineUpdates, telegramCalls } = makeSvc({
      kit: { id: "kit-1", sku: "01-100", name: "Kit A" },
      approvedLists: [
        {
          id: "pl-old",
          cycleStart: new Date("2026-03-01T00:00:00.000Z"),
          cycleEnd: new Date("2026-03-07T00:00:00.000Z"),
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
          lines: [{ id: "line-old", qtyApproved: 10, qtyPacked: 10 }],
        },
        {
          id: "pl-mid",
          cycleStart: new Date("2026-03-08T00:00:00.000Z"),
          cycleEnd: new Date("2026-03-14T00:00:00.000Z"),
          createdAt: new Date("2026-03-08T00:00:00.000Z"),
          lines: [{ id: "line-mid", qtyApproved: 10, qtyPacked: 3 }],
        },
        {
          id: "pl-new",
          cycleStart: new Date("2026-03-15T00:00:00.000Z"),
          cycleEnd: new Date("2026-03-21T00:00:00.000Z"),
          createdAt: new Date("2026-03-15T00:00:00.000Z"),
          lines: [{ id: "line-new", qtyApproved: 10, qtyPacked: 0 }],
        },
      ],
    });

    const result = await svc.receiveBySku("01-100", 4);
    assert.equal(result.packingListId, "pl-mid");
    assert.equal(result.lineId, "line-mid");
    assert.equal(result.qtyPacked, 7);
    assert.equal(result.created, false);
    assert.deepEqual(lineUpdates, [{ id: "line-mid", qtyPacked: 7 }]);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(telegramCalls[0]?.text, "Пакування\nПоповнення:\n01-100 - 4");
  });

  it("when all plans filled, uses newest APPROVED line (over plan)", async () => {
    const { svc, lineUpdates } = makeSvc({
      kit: { id: "kit-1", sku: "01-100", name: "Kit A" },
      approvedLists: [
        {
          id: "pl-old",
          cycleStart: new Date("2026-03-01T00:00:00.000Z"),
          cycleEnd: new Date("2026-03-07T00:00:00.000Z"),
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
          lines: [{ id: "line-old", qtyApproved: 5, qtyPacked: 5 }],
        },
        {
          id: "pl-new",
          cycleStart: new Date("2026-03-15T00:00:00.000Z"),
          cycleEnd: new Date("2026-03-21T00:00:00.000Z"),
          createdAt: new Date("2026-03-15T00:00:00.000Z"),
          lines: [{ id: "line-new", qtyApproved: 5, qtyPacked: 5 }],
        },
      ],
    });

    const result = await svc.receiveBySku("01-100", 2);
    assert.equal(result.packingListId, "pl-new");
    assert.equal(result.lineId, "line-new");
    assert.equal(result.qtyPacked, 7);
    assert.deepEqual(lineUpdates, [{ id: "line-new", qtyPacked: 7 }]);
  });

  it("creates a plan-0 line on current APPROVED when SKU is absent", async () => {
    const { svc, lineCreates } = makeSvc({
      kit: { id: "kit-x", sku: "99-999", name: "Extra" },
      approvedLists: [
        {
          id: "pl-other",
          cycleStart: new Date("2026-03-01T00:00:00.000Z"),
          cycleEnd: new Date("2026-03-07T00:00:00.000Z"),
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
          lines: [],
        },
      ],
      currentApprovedId: "pl-current",
    });

    const result = await svc.receiveBySku("99-999", 6);
    assert.equal(result.created, true);
    assert.equal(result.packingListId, "pl-current");
    assert.equal(result.qtyApproved, 0);
    assert.equal(result.qtyPacked, 6);
    assert.equal(lineCreates[0]?.packingListId, "pl-current");
    assert.equal(lineCreates[0]?.kitProductId, "kit-x");
    assert.equal(lineCreates[0]?.qtyApproved, 0);
    assert.equal(lineCreates[0]?.qtyPacked, 6);
  });

  it("rejects unknown kit and non-positive qty", async () => {
    const missing = makeSvc({ kit: null, approvedLists: [] });
    await assert.rejects(
      () => missing.svc.receiveBySku("NOPE", 1),
      (err: unknown) => err instanceof NotFoundException,
    );

    const badQty = makeSvc({
      kit: { id: "kit-1", sku: "01-100", name: "Kit A" },
      approvedLists: [],
      currentApprovedId: "pl1",
    });
    await assert.rejects(
      () => badQty.svc.receiveBySku("01-100", 0),
      (err: unknown) => err instanceof BadRequestException,
    );
  });

  it("listOpenLines sorts by SKU", async () => {
    const svc = Object.create(PackingListService.prototype) as PackingListService;
    (svc as unknown as { prisma: AnyRec }).prisma = {
      packingList: {
        findMany: async () => [
          {
            id: "pl1",
            cycleStart: new Date("2026-03-08T00:00:00.000Z"),
            cycleEnd: new Date("2026-03-14T00:00:00.000Z"),
            status: PackingListStatus.APPROVED,
            lines: [
              {
                id: "l2",
                kitProductId: "k2",
                qtyApproved: 1,
                qtyPacked: 0,
                dueAt: null,
                kitProduct: { id: "k2", sku: "02-200", name: "B", kind: ProductKind.KIT },
              },
              {
                id: "l1",
                kitProductId: "k1",
                qtyApproved: 1,
                qtyPacked: 0,
                dueAt: null,
                kitProduct: { id: "k1", sku: "01-100", name: "A", kind: ProductKind.KIT },
              },
            ],
          },
        ],
      },
    };

    const rows = await svc.listOpenLines();
    assert.deepEqual(
      rows.map((r) => r.kitProduct.sku),
      ["01-100", "02-200"],
    );
  });
});
