import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { Prisma } from "@prisma/client";
import { ServiceUnavailableException } from "@nestjs/common";
import { TelegramService } from "../telegram.service";
import type { TelegramUpdate } from "../telegram.types";

type AnyRec = Record<string, unknown>;

function p2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint", {
    code: "P2002",
    clientVersion: "test",
  });
}

/** Mock Prisma with recording + per-test overrides for the handleInboundUpdate path. */
function makePrisma(overrides: AnyRec = {}) {
  const calls: Record<string, AnyRec[]> = {
    leadCreate: [],
    contactCreate: [],
    inboundUpdate: [],
    messageCreate: [],
  };
  const base: AnyRec = {
    telegramInboundUpdate: {
      create: async () => ({ id: "inb1", createdAt: new Date() }),
      findUnique: async () => null,
      update: async (args: AnyRec) => {
        calls.inboundUpdate.push(args);
        return {};
      },
      deleteMany: async () => ({ count: 0 }),
    },
    storeTelegramLinkToken: {
      findUnique: async () => null,
      delete: async () => ({}),
    },
    lead: {
      findFirst: async () => null,
      findUnique: async () => null,
      create: async (args: AnyRec) => {
        calls.leadCreate.push(args);
        return { id: "lead-new" };
      },
      update: async () => ({}),
    },
    contact: {
      findUnique: async () => null,
      create: async (args: AnyRec) => {
        calls.contactCreate.push(args);
        return { id: "contact-new" };
      },
    },
    company: {
      findFirst: async () => null,
    },
    user: {
      findFirst: async () => null,
    },
    telegramAccount: {
      update: async () => ({}),
      updateMany: async () => ({ count: 0 }),
    },
    conversation: {
      findUnique: async () => null,
      create: async () => ({ id: "conv1" }),
      update: async () => ({}),
      updateMany: async () => ({ count: 0 }),
    },
    message: {
      create: async (args: AnyRec) => {
        calls.messageCreate.push(args);
        return {};
      },
      count: async () => 1,
      updateMany: async () => ({ count: 0 }),
    },
    $transaction: async (ops: unknown) => (Array.isArray(ops) ? Promise.all(ops) : ops),
    ...overrides,
  };
  return { prisma: base, calls };
}

function makeService(prisma: AnyRec) {
  const sent: Array<{ chatId: string; text: string }> = [];
  const confirmLinkCalls: AnyRec[] = [];
  const settings = {
    getTelegramSecrets: async () => ({
      botToken: "T",
      webhookSecret: "S",
      publicBaseUrl: "https://api.example.com",
      leadCompanyId: null,
      staffGroupChatId: null as string | null,
    }),
  };
  const contactsService = { findContactByPhone: async () => null };
  const phoneEntityLookup = { findCompanyIdByNormalizedKeys: async () => null };
  const authService = {
    confirmTelegramLink: async (...args: unknown[]) => {
      confirmLinkCalls.push({ args });
      return { email: "user@example.com" };
    },
  };
  const inboxNotifier = { notifyInboundMessage: async () => undefined };

  const clientBot = {
    handleClientTurn: async (params: AnyRec) => {
      const p = params.parsed as AnyRec;
      const text = String(p?.text ?? "").trim().toLowerCase();
      const chatId = String(p.chatId);
      if (p.phone) {
        const msg = params.contactId
          ? "Раді бачити вас знову!"
          : params.leadId
            ? "Номер збережено"
            : "Номер збережено (без CRM)";
        sent.push({ chatId, text: msg });
        return { handled: true, notifyManager: false };
      }
      if (text === "/start" || (text.startsWith("/start") && text.length <= 6)) {
        sent.push({ chatId, text: "Вітаємо! (client-bot)" });
        return { handled: true, notifyManager: false };
      }
      if (text === "/help") {
        sent.push({ chatId, text: "Help" });
        return { handled: true, notifyManager: false };
      }
      return { handled: false, notifyManager: true };
    },
  };

  const service = new TelegramService(
    prisma as never,
    settings as never,
    contactsService as never,
    phoneEntityLookup as never,
    authService as never,
    inboxNotifier as never,
    undefined, // conversations (auto-assign optional in unit harness)
    clientBot as never,
  );

  // Focus tests on orchestration: stub account upsert / send.
  const upsertCalls: AnyRec[] = [];
  (service as unknown as AnyRec).upsertTelegramAccount = async (params: AnyRec) => {
    upsertCalls.push(params);
    return { id: "acc1", contactId: null, leadId: null };
  };
  (service as unknown as AnyRec).sendMessageToChat = async (chatId: string, text: string) => {
    sent.push({ chatId, text });
    return { messageId: 999 };
  };
  (service as unknown as AnyRec).resolveFileUrl = async () => null;

  const leaveCalls: string[] = [];
  (service as unknown as AnyRec).leaveChat = async (chatId: string) => {
    leaveCalls.push(chatId);
  };

  return {
    service,
    sent,
    upsertCalls,
    confirmLinkCalls,
    leaveCalls,
    contactsService,
    phoneEntityLookup,
    settings,
  };
}

function textUpdate(text: string, updateId = 1): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: 100 + updateId,
      date: 1700000000,
      chat: { id: 12345, type: "private" },
      from: { id: 777, first_name: "Тест" },
      text,
    },
  };
}

function contactShareUpdate(phone: string, updateId = 2): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: 200 + updateId,
      date: 1700000000,
      chat: { id: 12345, type: "private" },
      from: { id: 777, first_name: "Тест" },
      contact: { phone_number: phone, user_id: 777 },
    },
  };
}

describe("TelegramService.handleInboundUpdate", () => {
  let harness: ReturnType<typeof makeService>;
  let mock: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    mock = makePrisma();
    harness = makeService(mock.prisma);
  });

  it("is idempotent: already-processed duplicate update is skipped", async () => {
    mock = makePrisma({
      telegramInboundUpdate: {
        create: async () => {
          throw p2002();
        },
        findUnique: async () => ({ id: "inb1", processedAt: new Date(), createdAt: new Date() }),
        update: async () => ({}),
      },
    });
    harness = makeService(mock.prisma);

    await harness.service.handleInboundUpdate(textUpdate("Привіт"));

    assert.equal(harness.upsertCalls.length, 0, "should not process the account");
    assert.equal(harness.sent.length, 0, "should not send any reply");
  });

  it("is idempotent: recent unprocessed duplicate is skipped (no reprocess)", async () => {
    mock = makePrisma({
      telegramInboundUpdate: {
        create: async () => {
          throw p2002();
        },
        findUnique: async () => ({ id: "inb1", processedAt: null, createdAt: new Date() }),
        update: async () => ({}),
      },
    });
    harness = makeService(mock.prisma);

    await assert.rejects(
      () => harness.service.handleInboundUpdate(textUpdate("Привіт")),
      (err: unknown) => err instanceof ServiceUnavailableException,
    );

    assert.equal(harness.upsertCalls.length, 0);
    assert.equal(harness.sent.length, 0);
  });

  it("does not stack request-phone and auto-reply on the first message", async () => {
    await harness.service.handleInboundUpdate(textUpdate("Хочу замовлення"));

    // Client bot owns the first-contact reply. TelegramService must not add a second Start.
    assert.equal(harness.sent.length, 0);
  });

  it("does not replace the menu with the share-phone button on catalog", async () => {
    await harness.service.handleInboundUpdate(textUpdate("🛍 Каталог", 4));

    assert.equal(
      harness.sent.some((message) => /поділіться номером/i.test(message.text)),
      false,
    );
  });

  it("does not ask for a phone when the chat is already linked to a contact", async () => {
    mock = makePrisma({
      conversation: {
        findUnique: async () => ({
          id: "conv1",
          contactId: "c-known",
          leadId: null,
          status: "OPEN",
        }),
        create: async () => ({ id: "conv1" }),
        update: async () => ({}),
        updateMany: async () => ({ count: 0 }),
      },
    });
    harness = makeService(mock.prisma);

    await harness.service.handleInboundUpdate(textUpdate("Привіт", 6));

    assert.equal(
      harness.sent.some((message) => /поділіться номером/i.test(message.text)),
      false,
    );
  });

  it("does not ask for a phone again when the account already has one", async () => {
    (harness.service as unknown as AnyRec).upsertTelegramAccount = async () => ({
      id: "acc1",
      contactId: null,
      leadId: null,
      phone: "+380501112233",
    });

    await harness.service.handleInboundUpdate(textUpdate("Привіт", 5));

    assert.equal(
      harness.sent.some((message) => /поділіться номером/i.test(message.text)),
      false,
    );
  });

  it("sends a single welcome for plain /start without phone", async () => {
    await harness.service.handleInboundUpdate(textUpdate("/start"));

    assert.equal(harness.sent.length, 1);
    assert.match(harness.sent[0].text, /Вітаємо/);
  });

  it("creates a lead in the company the phone already belongs to and shows menu", async () => {
    mock = makePrisma();
    harness = makeService(mock.prisma);
    (harness.phoneEntityLookup as AnyRec).findCompanyIdByNormalizedKeys = async () => "company-42";

    await harness.service.handleInboundUpdate(contactShareUpdate("+380501234567"));

    assert.equal(mock.calls.leadCreate.length, 1);
    const data = mock.calls.leadCreate[0].data as AnyRec;
    assert.equal(data.companyId, "company-42");
    assert.equal(data.phoneNormalized, "380501234567");
    assert.equal(mock.calls.contactCreate.length, 0, "no placeholder contact");
    assert.equal(harness.sent.length, 1);
    assert.match(harness.sent[0].text, /Номер збережено/);
  });

  it("does not create a placeholder contact when no company can be resolved, but still shows menu", async () => {
    await harness.service.handleInboundUpdate(contactShareUpdate("+380501234567"));

    assert.equal(mock.calls.contactCreate.length, 0);
    assert.equal(mock.calls.leadCreate.length, 0);
    assert.equal(harness.sent.length, 1);
    assert.match(harness.sent[0].text, /Номер збережено/);
  });

  it("shows existing-client menu when phone matches a contact", async () => {
    mock = makePrisma();
    harness = makeService(mock.prisma);
    (harness.contactsService as AnyRec).findContactByPhone = async () => ({ id: "contact-9" });

    await harness.service.handleInboundUpdate(contactShareUpdate("+380501234567"));

    assert.equal(mock.calls.leadCreate.length, 0);
    assert.equal(harness.sent.length, 1);
    assert.match(harness.sent[0].text, /Раді бачити/);
  });

  it("links a stored phone to an existing contact and auto-assigns once", async () => {
    const updates: AnyRec[] = [];
    const autoAssign: string[] = [];
    mock = makePrisma({
      conversation: {
        findUnique: async () => ({
          id: "conv1",
          contactId: null,
          leadId: null,
          status: "OPEN",
          assignedToUserId: null,
        }),
        create: async () => ({ id: "conv1" }),
        update: async (args: AnyRec) => {
          updates.push(args);
          return {};
        },
        updateMany: async () => ({ count: 0 }),
      },
    });
    harness = makeService(mock.prisma);
    (harness.service as unknown as AnyRec).upsertTelegramAccount = async () => ({
      id: "acc1",
      contactId: null,
      leadId: null,
      phone: "+380501112233",
    });
    (harness.contactsService as AnyRec).findContactByPhone = async () => ({ id: "contact-9" });
    (harness.service as unknown as AnyRec).conversations = {
      autoAssignByRegion: async (id: string) => {
        autoAssign.push(id);
        return "mgr-1";
      },
    };

    await harness.service.handleInboundUpdate(textUpdate("Привіт", 8));

    assert.equal(updates[0]?.data?.contactId, "contact-9");
    assert.equal(updates[0]?.data?.leadId, null);
    assert.deepEqual(autoAssign, ["conv1"]);
  });

  it("does not auto-assign again on an ordinary inbound after a manual unassign", async () => {
    const autoAssign: string[] = [];
    mock = makePrisma({
      conversation: {
        findUnique: async () => ({
          id: "conv1",
          contactId: "contact-9",
          leadId: null,
          status: "OPEN",
          assignedToUserId: null,
        }),
        create: async () => ({ id: "conv1" }),
        update: async () => ({}),
        updateMany: async () => ({ count: 0 }),
      },
    });
    harness = makeService(mock.prisma);
    (harness.service as unknown as AnyRec).upsertTelegramAccount = async () => ({
      id: "acc1",
      contactId: "contact-9",
      leadId: null,
      phone: "+380501112233",
    });
    (harness.service as unknown as AnyRec).conversations = {
      autoAssignByRegion: async (id: string) => {
        autoAssign.push(id);
        return "mgr-1";
      },
    };

    await harness.service.handleInboundUpdate(textUpdate("Ще одне питання", 9));

    assert.deepEqual(autoAssign, []);
  });

  it("rejects /link in a group, leaves the chat, and does not confirm the link", async () => {
    const update: TelegramUpdate = {
      update_id: 5,
      message: {
        message_id: 500,
        date: 1700000000,
        chat: { id: -100, type: "group" },
        from: { id: 777, first_name: "Тест" },
        text: "/link abc123",
      },
    };

    await harness.service.handleInboundUpdate(update);

    assert.equal(harness.confirmLinkCalls.length, 0);
    assert.equal(harness.upsertCalls.length, 0);
    assert.equal(harness.sent.length, 0);
    assert.deepEqual(harness.leaveCalls, ["-100"]);
  });

  it("keeps the configured staff group and stores the message in Inbox", async () => {
    harness.settings.getTelegramSecrets = async () => ({
      botToken: "T",
      webhookSecret: "S",
      publicBaseUrl: "https://api.example.com",
      leadCompanyId: null,
      staffGroupChatId: "-100555",
    });
    const { prisma, calls } = makePrisma({
      conversation: {
        findUnique: async () => null,
        create: async () => ({ id: "conv-staff", status: "OPEN" }),
        update: async () => ({}),
        updateMany: async () => ({ count: 0 }),
      },
      user: {
        findFirst: async () => ({ id: "user-1", fullName: "Оля" }),
      },
    });
    const staffHarness = makeService(prisma);
    staffHarness.settings.getTelegramSecrets = harness.settings.getTelegramSecrets;

    const update: TelegramUpdate = {
      update_id: 51,
      message: {
        message_id: 510,
        date: 1700000000,
        chat: { id: -100555, type: "supergroup", title: "SUPREX Team" },
        from: { id: 777, first_name: "Оля", username: "olya" },
        text: "Хто на зміні?",
      },
    };

    await staffHarness.service.handleInboundUpdate(update);

    assert.deepEqual(staffHarness.leaveCalls, []);
    assert.equal(staffHarness.confirmLinkCalls.length, 0);
    assert.ok(
      staffHarness.upsertCalls.some((c) => c.telegramUserId === "group:-100555"),
    );
    assert.equal(calls.messageCreate.length, 1);
    assert.match(String(calls.messageCreate[0]?.data?.text ?? ""), /Оля.*Хто на зміні/);
  });

  it("routes staff-group /pack text to manager packing after Inbox mirror", async () => {
    harness.settings.getTelegramSecrets = async () => ({
      botToken: "T",
      webhookSecret: "S",
      publicBaseUrl: "https://api.example.com",
      leadCompanyId: null,
      staffGroupChatId: "-100555",
    });
    const { prisma, calls } = makePrisma({
      conversation: {
        findUnique: async () => null,
        create: async () => ({ id: "conv-staff", status: "OPEN" }),
        update: async () => ({}),
        updateMany: async () => ({ count: 0 }),
      },
      user: {
        findFirst: async () => ({ id: "user-1", fullName: "Оля" }),
      },
    });
    const staffHarness = makeService(prisma);
    staffHarness.settings.getTelegramSecrets = harness.settings.getTelegramSecrets;
    const packCalls: AnyRec[] = [];
    (staffHarness.service as unknown as AnyRec).managerBot = {
      isManagerCallback: () => false,
      handleCallback: async () => false,
      tryHandleStaffPackingInGroup: async (parsed: AnyRec) => {
        packCalls.push(parsed);
        return true;
      },
    };

    await staffHarness.service.handleInboundUpdate({
      update_id: 53,
      message: {
        message_id: 530,
        date: 1700000000,
        chat: { id: -100555, type: "supergroup", title: "SUPREX Team" },
        from: { id: 777, first_name: "Оля" },
        text: "/pack 01-100 2",
      },
    });

    assert.equal(calls.messageCreate.length, 1);
    assert.equal(packCalls.length, 1);
    assert.equal(packCalls[0]?.text, "/pack 01-100 2");
    assert.equal(packCalls[0]?.chatId, "-100555");
  });

  it("leaves a non-staff group even when a staff group is configured", async () => {
    harness.settings.getTelegramSecrets = async () => ({
      botToken: "T",
      webhookSecret: "S",
      publicBaseUrl: "https://api.example.com",
      leadCompanyId: null,
      staffGroupChatId: "-100555",
    });
    const update: TelegramUpdate = {
      update_id: 52,
      message: {
        message_id: 520,
        date: 1700000000,
        chat: { id: -100777, type: "group", title: "Other" },
        from: { id: 777, first_name: "Тест" },
        text: "hello",
      },
    };

    await harness.service.handleInboundUpdate(update);
    assert.deepEqual(harness.leaveCalls, ["-100777"]);
  });

  it("confirms /link in a private chat and replies with the linked account", async () => {
    await harness.service.handleInboundUpdate(textUpdate("/link tok-123", 6));

    assert.equal(harness.confirmLinkCalls.length, 1);
    assert.deepEqual(harness.confirmLinkCalls[0].args, ["tok-123", "777", "12345"]);
    assert.equal(harness.upsertCalls.length, 1);
    assert.equal(harness.sent.length, 1);
    assert.match(harness.sent[0].text, /user@example.com/);
  });

  it("persists media messages with mediaType and fileId", async () => {
    const update: TelegramUpdate = {
      update_id: 7,
      message: {
        message_id: 700,
        date: 1700000000,
        chat: { id: 12345, type: "private" },
        from: { id: 777, first_name: "Тест" },
        photo: [{ file_id: "small" }, { file_id: "large" }],
      },
    };

    await harness.service.handleInboundUpdate(update);

    assert.equal(mock.calls.messageCreate.length, 1);
    const data = mock.calls.messageCreate[0].data as AnyRec;
    assert.equal(data.mediaType, "photo");
    assert.equal(data.fileId, "large");
    assert.equal(data.fileUrl, null);
  });

  it("does not bind a phone shared from a different Telegram user", async () => {
    let lookups = 0;
    harness.contactsService.findContactByPhone = async () => {
      lookups += 1;
      return { id: "contact-9" };
    };
    const update = contactShareUpdate("+380501112233", 8);
    update.message!.contact = {
      phone_number: "+380501112233",
      user_id: 999,
      first_name: "Інша",
    };

    await harness.service.handleInboundUpdate(update);

    assert.equal(lookups, 0);
    assert.equal(mock.calls.leadCreate.length, 0);
    assert.equal(harness.upsertCalls[0]?.phone ?? null, null);
    const saved = mock.calls.messageCreate[0]?.data as AnyRec;
    assert.match(String(saved.text), /380501112233/);
    assert.equal(harness.sent.some((message) => /Раді бачити|Номер збережено/i.test(message.text)), false);
  });

  it("does not create a lead in whichever company happens to be first", async () => {
    mock = makePrisma({
      company: { findFirst: async () => ({ id: "company-random" }) },
    });
    harness = makeService(mock.prisma);

    await harness.service.handleInboundUpdate(contactShareUpdate("+380501234567", 10));

    assert.equal(mock.calls.leadCreate.length, 0);
  });

  it("retries an update that previously failed", async () => {
    mock = makePrisma({
      telegramInboundUpdate: {
        create: async () => {
          throw p2002();
        },
        findUnique: async () => ({
          id: "inb1",
          processedAt: null,
          processingError: "boom",
          createdAt: new Date(),
        }),
        update: async () => ({}),
        deleteMany: async () => ({ count: 0 }),
      },
    });
    harness = makeService(mock.prisma);

    await harness.service.handleInboundUpdate(textUpdate("Привіт", 11));

    assert.equal(harness.upsertCalls.length, 1);
  });

  it("stores the new text of an edited private message and skips the menu", async () => {
    const edits: AnyRec[] = [];
    mock = makePrisma({
      conversation: {
        findUnique: async () => ({ id: "conv1" }),
        create: async () => ({ id: "conv1" }),
        update: async () => ({}),
        updateMany: async () => ({ count: 0 }),
      },
      message: {
        create: async () => ({}),
        count: async () => 0,
        updateMany: async (args: AnyRec) => {
          edits.push(args);
          return { count: 1 };
        },
      },
    });
    harness = makeService(mock.prisma);

    await harness.service.handleInboundUpdate({
      update_id: 12,
      edited_message: {
        message_id: 100,
        date: 1700000000,
        chat: { id: 12345, type: "private" },
        from: { id: 777, first_name: "Тест" },
        text: "Новий текст",
      },
    });

    assert.equal(harness.upsertCalls.length, 0);
    assert.equal(edits.length, 1);
    assert.equal((edits[0].data as AnyRec).text, "Новий текст");
  });
});

describe("TelegramService.upsertTelegramAccount", () => {
  it("does not reassign a chat id that already belongs to another user", async () => {
    let updated = false;
    const prisma = {
      telegramAccount: {
        upsert: async () => {
          throw p2002();
        },
        findUnique: async () => ({
          id: "row",
          telegramUserId: "owner",
          telegramChatId: "-100",
        }),
        update: async () => {
          updated = true;
          return {};
        },
      },
    };
    const service = new TelegramService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await assert.rejects(() =>
      (service as unknown as AnyRec).upsertTelegramAccount({
        telegramUserId: "attacker",
        telegramChatId: "-100",
        username: null,
        firstName: null,
        lastName: null,
        middleName: null,
        phone: null,
        lastMessageAt: new Date(),
      }),
    );
    assert.equal(updated, false);
  });
});
