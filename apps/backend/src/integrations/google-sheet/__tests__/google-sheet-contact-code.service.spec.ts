import assert from "node:assert/strict";
import test from "node:test";
import { ConflictException, NotFoundException } from "@nestjs/common";
import { GoogleSheetContactCodeService } from "../google-sheet-contact-code.service";

type AnyFn = (...args: any[]) => any;

function mockFn(impl?: AnyFn) {
  const fn = ((...args: any[]) => {
    fn.calls.push(args);
    return impl ? impl(...args) : undefined;
  }) as AnyFn & { calls: any[][] };
  fn.calls = [];
  return fn;
}

test("updateContactExternalCode writes code when empty", async () => {
  const update = mockFn(async () => ({ id: "c-1" }));
  const prisma = {
    contact: {
      findUnique: mockFn(async () => ({ id: "c-1", externalCode: null })),
      update,
    },
  };
  const service = new GoogleSheetContactCodeService(prisma as any);
  const result = await service.updateContactExternalCode("c-1", { externalCode: "1C-99" });
  assert.deepEqual(result, { ok: true });
  assert.equal(update.calls.length, 1);
  assert.deepEqual(update.calls[0]![0].data, { externalCode: "1C-99" });
});

test("updateContactExternalCode is idempotent for the same code", async () => {
  const update = mockFn(async () => ({ id: "c-1" }));
  const prisma = {
    contact: {
      findUnique: mockFn(async () => ({ id: "c-1", externalCode: "1C-99" })),
      update,
    },
  };
  const service = new GoogleSheetContactCodeService(prisma as any);
  await service.updateContactExternalCode("c-1", { externalCode: "1C-99" });
  assert.equal(update.calls.length, 0);
});

test("updateContactExternalCode rejects overwrite of a different code", async () => {
  const update = mockFn(async () => ({ id: "c-1" }));
  const prisma = {
    contact: {
      findUnique: mockFn(async () => ({ id: "c-1", externalCode: "OLD" })),
      update,
    },
  };
  const service = new GoogleSheetContactCodeService(prisma as any);
  await assert.rejects(
    () => service.updateContactExternalCode("c-1", { externalCode: "NEW" }),
    ConflictException,
  );
  assert.equal(update.calls.length, 0);
});

test("updateContactExternalCode overwrites when force=true", async () => {
  const update = mockFn(async () => ({ id: "c-1" }));
  const prisma = {
    contact: {
      findUnique: mockFn(async () => ({ id: "c-1", externalCode: "OLD" })),
      update,
    },
  };
  const service = new GoogleSheetContactCodeService(prisma as any);
  await service.updateContactExternalCode("c-1", { externalCode: "NEW", force: true });
  assert.deepEqual(update.calls[0]![0].data, { externalCode: "NEW" });
});

test("updateContactExternalCode throws when contact missing", async () => {
  const prisma = {
    contact: { findUnique: mockFn(async () => null) },
  };
  const service = new GoogleSheetContactCodeService(prisma as any);
  await assert.rejects(
    () => service.updateContactExternalCode("missing", { externalCode: "X" }),
    NotFoundException,
  );
});
