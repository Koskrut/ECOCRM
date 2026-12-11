import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BadRequestException } from "@nestjs/common";
import { PackingListStatus, ProductKind } from "@prisma/client";
import { PackingListService } from "../packing-list.service";

type AnyRec = Record<string, unknown>;

function makeSvc(opts: {
  list: AnyRec;
  updates?: Array<{ id: string; qtyPacked: number }>;
  telegramCalls?: AnyRec[];
  staffGroupChatId?: string | null;
}) {
  const updates = opts.updates ?? [];
  const telegramCalls = opts.telegramCalls ?? [];
  let current = structuredClone(opts.list);

  const svc = Object.create(PackingListService.prototype) as PackingListService;
  (svc as unknown as { logger: { warn: () => void } }).logger = { warn: () => undefined };
  (svc as unknown as { get: Function }).get = async () => current;
  (svc as unknown as { prisma: AnyRec }).prisma = {
    packingListLine: {
      update: async ({ where, data }: { where: { id: string }; data: { qtyPacked: number } }) => {
        updates.push({ id: where.id, qtyPacked: data.qtyPacked });
        const lines = (current.lines as AnyRec[]).map((l) =>
          l.id === where.id ? { ...l, qtyPacked: data.qtyPacked } : l,
        );
        current = { ...current, lines };
        return {};
      },
    },
  };
  (svc as unknown as { telegram?: AnyRec }).telegram = {
    getStaffGroupChatId: async () => opts.staffGroupChatId ?? "-100999",
    sendMessageToChat: async (chatId: string, text: string, options?: AnyRec) => {
      telegramCalls.push({ chatId, text, options });
      return { messageId: 1 };
    },
  };
  return { svc, updates, telegramCalls, getCurrent: () => current };
}

describe("PackingListService.updatePacked", () => {
  it("allows qtyPacked above qtyApproved and notifies staff group", async () => {
    const { svc, updates, telegramCalls } = makeSvc({
      list: {
        id: "pl1",
        status: PackingListStatus.APPROVED,
        cycleStart: new Date("2026-03-09T00:00:00.000Z"),
        cycleEnd: new Date("2026-03-15T00:00:00.000Z"),
        lines: [
          {
            id: "line-1",
            kitProductId: "kit-1",
            qtyApproved: 10,
            qtyPacked: 4,
            kitProduct: { id: "kit-1", sku: "01-100", name: "Kit A", kind: ProductKind.KIT },
          },
        ],
      },
    });

    await svc.updatePacked("pl1", [{ kitProductId: "kit-1", qtyPacked: 18 }]);

    assert.deepEqual(updates, [{ id: "line-1", qtyPacked: 18 }]);
    // fire-and-forget notify — give microtask a tick
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(telegramCalls.length, 1);
    assert.equal(telegramCalls[0]?.chatId, "-100999");
    assert.equal(telegramCalls[0]?.text, "Пакування\nПоповнення:\n01-100 - 14");
    assert.equal(telegramCalls[0]?.options?.removeKeyboard, true);
  });

  it("skips telegram when values did not change", async () => {
    const { svc, updates, telegramCalls } = makeSvc({
      list: {
        id: "pl1",
        status: PackingListStatus.APPROVED,
        cycleStart: new Date("2026-03-09T00:00:00.000Z"),
        cycleEnd: new Date("2026-03-15T00:00:00.000Z"),
        lines: [
          {
            id: "line-1",
            kitProductId: "kit-1",
            qtyApproved: 10,
            qtyPacked: 10,
            kitProduct: { id: "kit-1", sku: "01-100", name: "Kit A", kind: ProductKind.KIT },
          },
        ],
      },
    });

    await svc.updatePacked("pl1", [{ kitProductId: "kit-1", qtyPacked: 10 }]);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(updates.length, 0);
    assert.equal(telegramCalls.length, 0);
  });

  it("rejects packed updates on non-approved lists", async () => {
    const { svc } = makeSvc({
      list: {
        id: "pl1",
        status: PackingListStatus.DRAFT,
        cycleStart: new Date(),
        cycleEnd: new Date(),
        lines: [],
      },
    });
    await assert.rejects(
      () => svc.updatePacked("pl1", [{ kitProductId: "kit-1", qtyPacked: 1 }]),
      (err: unknown) => err instanceof BadRequestException,
    );
  });
});
