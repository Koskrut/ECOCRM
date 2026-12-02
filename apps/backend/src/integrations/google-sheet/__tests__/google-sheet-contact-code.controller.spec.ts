import assert from "node:assert/strict";
import test from "node:test";
import { UnauthorizedException } from "@nestjs/common";
import { GoogleSheetController } from "../google-sheet.controller";

type AnyFn = (...args: any[]) => any;

function mockFn(impl?: AnyFn) {
  const fn = ((...args: any[]) => {
    fn.calls.push(args);
    return impl ? impl(...args) : undefined;
  }) as AnyFn & { calls: any[][] };
  fn.calls = [];
  return fn;
}

test("contact-code rejects invalid webhook secret", async () => {
  const contactCode = { updateContactExternalCode: mockFn(async () => ({ ok: true })) };
  const orderDocuments = { updateOrderDocuments: mockFn() };
  const settings = {
    getGoogleSheetSecrets: async () => ({ webhookSecretIn: "secret-in" }),
  };
  const controller = new GoogleSheetController(
    orderDocuments as never,
    contactCode as never,
    settings as never,
  );
  await assert.rejects(
    () =>
      controller.contactCode("wrong", {
        contactId: "c-1",
        externalCode: "1C-1",
      }),
    UnauthorizedException,
  );
  assert.equal(contactCode.updateContactExternalCode.calls.length, 0);
});

test("contact-code accepts matching webhook secret and writes code", async () => {
  const contactCode = {
    updateContactExternalCode: mockFn(async () => ({ ok: true })),
  };
  const orderDocuments = { updateOrderDocuments: mockFn() };
  const settings = {
    getGoogleSheetSecrets: async () => ({ webhookSecretIn: "secret-in" }),
  };
  const controller = new GoogleSheetController(
    orderDocuments as never,
    contactCode as never,
    settings as never,
  );
  const result = await controller.contactCode("secret-in", {
    contactId: "c-1",
    externalCode: "1C-1",
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(contactCode.updateContactExternalCode.calls.length, 1);
  assert.deepEqual(contactCode.updateContactExternalCode.calls[0], [
    "c-1",
    { externalCode: "1C-1", force: false },
  ]);
});
