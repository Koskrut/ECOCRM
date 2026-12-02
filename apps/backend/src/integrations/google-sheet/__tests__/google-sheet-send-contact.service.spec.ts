import assert from "node:assert/strict";
import test from "node:test";
import { BadRequestException } from "@nestjs/common";
import { GoogleSheetSendContactService } from "../google-sheet-send-contact.service";

function contactRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "c-1",
    firstName: "Іван",
    lastName: "Петренко",
    documentDisplayName: "ФОП Петренко",
    region: "Київська",
    externalCode: "SHOULD-NOT-SEND",
    owner: { id: "u1", fullName: "Менеджер Тест" },
    ...overrides,
  };
}

test("buildPayload maps columns 1–5; externalCode always null", async () => {
  const prisma = { contact: { findUnique: async () => contactRow() } };
  const settings = { getGoogleSheetSecrets: async () => ({}) };
  const svc = new GoogleSheetSendContactService(prisma as never, settings as never);
  const payload = await svc.buildPayload("c-1");
  assert.ok(payload);
  assert.deepEqual(
    {
      type: payload!.type,
      contactId: payload!.contactId,
      name: payload!.name,
      region: payload!.region,
      responsibleFullName: payload!.responsibleFullName,
      externalCode: payload!.externalCode,
    },
    {
      type: "contact",
      contactId: "c-1",
      name: "ФОП Петренко",
      region: "Київська",
      responsibleFullName: "Менеджер Тест",
      externalCode: null,
    },
  );
  assert.ok(typeof payload!.date === "string" && payload!.date.includes("T"));
});

test("buildPayload name falls back to lastName firstName when no documentDisplayName", async () => {
  const prisma = {
    contact: {
      findUnique: async () => contactRow({ documentDisplayName: null }),
    },
  };
  const settings = { getGoogleSheetSecrets: async () => ({}) };
  const svc = new GoogleSheetSendContactService(prisma as never, settings as never);
  const payload = await svc.buildPayload("c-1");
  assert.equal(payload!.name, "Петренко Іван");
});

test("buildPayload returns null when contact missing", async () => {
  const prisma = { contact: { findUnique: async () => null } };
  const settings = { getGoogleSheetSecrets: async () => ({}) };
  const svc = new GoogleSheetSendContactService(prisma as never, settings as never);
  assert.equal(await svc.buildPayload("missing"), null);
});

test("sendContactToSheet rejects when webhookUrl is not configured", async () => {
  const prisma = { contact: { findUnique: async () => contactRow() } };
  const settings = {
    getGoogleSheetSecrets: async () => ({ webhookUrl: "", webhookSecretOut: null }),
  };
  const svc = new GoogleSheetSendContactService(prisma as never, settings as never);
  await assert.rejects(() => svc.sendContactToSheet("c-1"), BadRequestException);
});
