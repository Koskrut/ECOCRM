import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UserRole } from "@prisma/client";
import { TelegramManagerBotService } from "../telegram-manager-bot.service";
import type { ParsedInbound } from "../telegram.types";

type AnyRec = Record<string, unknown>;

function parsed(overrides: Partial<ParsedInbound> = {}): ParsedInbound {
  return {
    chatId: "mgr-chat",
    chatType: "private",
    chatTitle: null,
    userId: "tg-mgr-1",
    username: null,
    firstName: "Mgr",
    lastName: null,
    phone: null,
    messageId: 1,
    date: new Date(),
    text: "mgr:claim:conv-1",
    mediaType: null,
    fileId: null,
    isCallback: true,
    isEdit: false,
    callbackQueryId: "cb1",
    ...overrides,
  };
}

function makeSessions(initial: { state?: string; payload?: AnyRec } = {}) {
  const sessions = {
    state: initial.state ?? "idle",
    payload: { ...(initial.payload ?? {}) } as AnyRec,
    get: async () => ({ state: sessions.state, payload: sessions.payload }),
    set: async (_id: string, state: string, payload: AnyRec = {}) => {
      sessions.state = state;
      // Mirror TelegramBotSessionService: preserve staffShopMode unless explicitly cleared.
      if (!Object.prototype.hasOwnProperty.call(payload, "staffShopMode")) {
        sessions.payload = sessions.payload.staffShopMode
          ? { ...payload, staffShopMode: true }
          : { ...payload };
        return;
      }
      if (payload.staffShopMode === false) {
        const { staffShopMode: _drop, ...rest } = payload;
        sessions.payload = rest;
        return;
      }
      sessions.payload = { ...payload };
    },
    resetIdle: async () => {
      sessions.state = "idle";
      sessions.payload = sessions.payload.staffShopMode ? { staffShopMode: true } : {};
    },
  };
  return sessions;
}


const defaultPackBrief = {
  stockFinished: 12,
  canPackNow: 40,
  alreadyInRequest: 5,
  packingDueAt: new Date("2026-03-15T12:00:00.000Z"),
  factoryWaitingQty: 100,
  factoryWaitingDueAt: new Date("2026-03-20T12:00:00.000Z"),
};

const defaultPackingLists = {
  ensureWeeklyPackRequest: async () => ({
    id: "pl1",
    capacityUsed: 0,
    capacityLimit: 2000,
    lines: [],
  }),
  getKitPackBrief: async () => ({ ...defaultPackBrief }),
  addKitQtyDelta: async (_id: string, kitProductId: string, delta: number) => ({
    id: "pl1",
    capacityUsed: delta,
    capacityLimit: 2000,
    lines: [
      {
        kitProductId,
        qtyApproved: delta,
        kitProduct: { sku: "01-100", name: "Kit A", kind: "KIT" },
      },
    ],
  }),
};

const staffUser = {
  id: "user-1",
  role: UserRole.MANAGER,
  fullName: "Оля",
  email: "o@ex.com",
};

describe("TelegramManagerBotService", () => {
  it("claims a conversation for the linked manager", async () => {
    const sent: string[] = [];
    const assignCalls: AnyRec[] = [];
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      makeSessions() as never,
      {
        assign: async (conversationId: string, userId: string, actor: AnyRec) => {
          assignCalls.push({ conversationId, userId, actorId: actor.id });
          return {};
        },
      } as never,
      { muteConversation: () => undefined, isMuted: () => false } as never,
      {} as never,
      defaultPackingLists as never,
      {
        answerCallbackQuery: async () => undefined,
        sendMessageToChat: async (_chat: string, text: string) => {
          sent.push(text);
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.handleCallback(parsed());
    assert.equal(handled, true);
    assert.equal(assignCalls[0]?.userId, "user-1");
    assert.ok(sent.some((t) => /закріплено/i.test(t)));
  });

  it("does not pitch /link to clients on /start or Скасувати", async () => {
    const sent: string[] = [];
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => null } } as never,
      { getStoreConfig: async () => ({}) } as never,
      makeSessions() as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string) => {
          sent.push(text);
          return { messageId: 1 };
        },
      } as never,
    );

    assert.equal(
      await svc.tryHandleStaffText(
        parsed({ text: "/start", isCallback: false, callbackQueryId: null }),
      ),
      false,
    );
    assert.equal(
      await svc.tryHandleStaffText(
        parsed({ text: "✖️ Скасувати", isCallback: false, callbackQueryId: null }),
      ),
      false,
    );
    assert.equal(
      await svc.tryHandleStaffText(
        parsed({ text: "🛍 Каталог", isCallback: false, callbackQueryId: null }),
      ),
      false,
    );
    assert.equal(sent.length, 0);

    assert.equal(
      await svc.tryHandleStaffText(
        parsed({ text: "👤 Клієнт", isCallback: false, callbackQueryId: null }),
      ),
      true,
    );
    assert.ok(sent.some((t) => /менеджера CRM/i.test(t)));
  });

  it("starts client search from menu button", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const sessions = makeSessions();
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffText(
      parsed({ text: "👤 Клієнт", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(handled, true);
    assert.equal(sessions.state, "mgr_search");
    assert.ok(sent.some((s) => /телефон або прізвище/i.test(s.text)));
    assert.ok(
      sent.some((s) =>
        JSON.stringify(s.options?.menuKeyboard ?? []).includes("Скасувати"),
      ),
    );
  });

  it("asks for order number from docs menu button", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const sessions = makeSessions();
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffText(
      parsed({ text: "📄 За номером", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(handled, true);
    assert.equal(sessions.state, "mgr_docs");
    assert.ok(sent.some((s) => /номер замовлення/i.test(s.text)));
  });

  it("shows staff menu keyboard on Меню", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const sessions = makeSessions({ state: "mgr_search" });
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffText(
      parsed({ text: "🏠 Меню", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(handled, true);
    assert.equal(sessions.state, "idle");
    assert.ok(sent.some((s) => /Меню менеджера/i.test(s.text)));
    assert.ok(
      sent.some((s) => JSON.stringify(s.options?.menuKeyboard ?? []).includes("Клієнт")),
    );
  });

  it("lists contacts after search query", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const sessions = makeSessions({ state: "mgr_search" });
    const svc = new TelegramManagerBotService(
      {
        user: { findFirst: async () => staffUser },
        contact: {
          findMany: async () => [
            {
              id: "c1",
              firstName: "Іван",
              lastName: "Петренко",
              phone: "+380501112233",
              documentDisplayName: null,
              telegramAccounts: [{ telegramChatId: "client-chat" }],
            },
          ],
        },
      } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffText(
      parsed({ text: "Петренко", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(handled, true);
    assert.equal(sessions.state, "mgr_search", "stay in search so another query can refine");
    assert.equal(sessions.payload.mgrContactHits?.[0]?.id, "c1");
    const buttons = (sent.find((s) => s.options?.inlineKeyboard)?.options
      ?.inlineKeyboard as Array<Array<AnyRec>>)!.flat();
    assert.equal(buttons[0]?.callback_data, "mgr:c:0");
  });

  it("idle free text is ignored so ordinary chat is not hijacked", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      makeSessions() as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffText(
      parsed({ text: "привіт", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(handled, false);
    assert.equal(sent.length, 0);
  });

  it("group /pack does not stick a free-text search session", async () => {
    const sent: Array<{ text: string }> = [];
    const sessions = makeSessions();
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string) => {
          sent.push({ text });
          return { messageId: 1 };
        },
      } as never,
    );

    const started = await svc.tryHandleStaffPackingInGroup(
      parsed({
        chatId: "-100555",
        chatType: "supergroup",
        text: "/pack",
        isCallback: false,
        callbackQueryId: null,
      }),
    );
    assert.equal(started, true);
    assert.equal(sessions.state, "idle");
    assert.ok(sent.some((s) => /\/pack SKU/i.test(s.text)));

    sent.length = 0;
    const chatter = await svc.tryHandleStaffPackingInGroup(
      parsed({
        chatId: "-100555",
        chatType: "supergroup",
        text: "привіт усім",
        isCallback: false,
        callbackQueryId: null,
      }),
    );
    assert.equal(chatter, false);
    assert.equal(sent.length, 0);
  });

  it("group pack qty prompt ignores non-numeric chat and clears session", async () => {
    const sent: Array<{ text: string }> = [];
    const sessions = makeSessions({
      state: "mgr_pack_qty",
      payload: { mgrPackKitId: "kit-1", mgrPackKitLabel: "01-100 · Kit A" },
    });
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string) => {
          sent.push({ text });
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffPackingInGroup(
      parsed({
        chatId: "-100555",
        chatType: "supergroup",
        text: "ок, дякую",
        isCallback: false,
        callbackQueryId: null,
      }),
    );
    assert.equal(handled, false);
    assert.equal(sessions.state, "idle");
    assert.equal(sent.length, 0);
  });

  it("Магазин enters staff shop mode and Меню leaves it", async () => {
    const sent: Array<{ text: string }> = [];
    const sessions = makeSessions();
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string) => {
          sent.push({ text });
          return { messageId: 1 };
        },
      } as never,
    );

    assert.equal(await svc.isStaffShopMode("tg-mgr-1"), false);
    await svc.tryHandleStaffText(
      parsed({ text: "🛍 Магазин", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(sessions.payload.staffShopMode, true);
    assert.equal(await svc.isStaffShopMode("tg-mgr-1"), true);
    assert.ok(sent.some((s) => /Режим клієнта/i.test(s.text)));

    // Catalog tap must fall through to the client pipeline.
    const catalogHandled = await svc.tryHandleStaffText(
      parsed({ text: "🛍 Каталог", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(catalogHandled, false);

    await svc.tryHandleStaffText(
      parsed({ text: "🏠 Меню", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(sessions.payload.staffShopMode, undefined);
    assert.ok(sent.some((s) => /Режим менеджера/i.test(s.text)));
  });

  it("in shop mode, Скасувати falls through to the client FSM", async () => {
    const sessions = makeSessions({ payload: { staffShopMode: true } });
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      { sendMessageToChat: async () => ({ messageId: 1 }) } as never,
    );

    const handled = await svc.tryHandleStaffText(
      parsed({ text: "✖️ Скасувати", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(handled, false);
    assert.equal(sessions.payload.staffShopMode, true);
  });

  it("shows orders then destination menu including client send", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const sessions = makeSessions({
      payload: {
        mgrContactHits: [{ id: "c1", label: "Петренко", hasTelegram: true }],
      },
    });
    const svc = new TelegramManagerBotService(
      {
        user: { findFirst: async () => staffUser },
        telegramAccount: {
          findFirst: async () => ({ telegramChatId: "client-chat" }),
        },
        conversation: { findFirst: async () => null },
        order: {
          findMany: async () => [
            {
              id: "o1",
              orderNumber: "121",
              totalAmount: 1500,
              currency: "UAH",
              createdAt: new Date(),
            },
          ],
        },
      } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        answerCallbackQuery: async () => undefined,
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    await svc.handleCallback(parsed({ text: "mgr:c:0" }));
    assert.equal(sessions.payload.mgrOrderHits?.[0]?.id, "o1");
    assert.equal(sessions.payload.mgrClientChatId, "client-chat");

    await svc.handleCallback(parsed({ text: "mgr:o:0", callbackQueryId: "cb-o" }));
    assert.equal(sessions.payload.mgrOrderId, "o1");
    const menu = sent.find((s) => /куди надіслати/i.test(s.text));
    const flat = (menu?.options?.inlineKeyboard as Array<Array<AnyRec>>)?.flat() ?? [];
    assert.ok(flat.some((b) => b.callback_data === "mgr:invme"));
    assert.ok(flat.some((b) => b.callback_data === "mgr:invcl"));
  });

  it("sends PDF to client chat on mgr:invcl", async () => {
    const sent: string[] = [];
    const calls: Array<{ orderId: string; kind: string; dest: string; clientChatId?: string | null }> = [];
    const sessions = makeSessions({
      payload: { mgrOrderId: "o1", mgrClientChatId: "client-chat" },
    });
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {
        sendDocument: async (
          orderId: string,
          kind: string,
          dest: string,
          _actor: unknown,
          overrides?: { clientChatId?: string | null },
        ) => {
          calls.push({ orderId, kind, dest, clientChatId: overrides?.clientChatId });
          return { ok: true, dest, kind };
        },
      } as never,
      defaultPackingLists as never,
      {
        answerCallbackQuery: async () => undefined,
        sendMessageToChat: async (_chat: string, text: string) => {
          sent.push(text);
          return { messageId: 1 };
        },
      } as never,
    );

    await svc.handleCallback(parsed({ text: "mgr:invcl", callbackQueryId: "cb" }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.orderId, "o1");
    assert.equal(calls[0]?.kind, "invoice");
    assert.equal(calls[0]?.dest, "client");
    assert.equal(calls[0]?.clientChatId, "client-chat");
    assert.ok(sent.some((t) => /надіслано клієнту/i.test(t)));
  });

  it("sends invoice PDF to manager on mgr:inv", async () => {
    const calls: Array<{ orderId: string; kind: string; dest: string; managerChatId?: string | null }> = [];
    const sessions = makeSessions();
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {
        sendDocument: async (
          orderId: string,
          kind: string,
          dest: string,
          _actor: unknown,
          overrides?: { managerChatId?: string | null },
        ) => {
          calls.push({ orderId, kind, dest, managerChatId: overrides?.managerChatId });
          return { ok: true, dest, kind };
        },
      } as never,
      defaultPackingLists as never,
      {
        answerCallbackQuery: async () => undefined,
        sendMessageToChat: async () => ({ messageId: 1 }),
      } as never,
    );

    await svc.handleCallback(parsed({ text: "mgr:inv:o1", callbackQueryId: "cb-inv" }));
    assert.equal(calls[0]?.orderId, "o1");
    assert.equal(calls[0]?.kind, "invoice");
    assert.equal(calls[0]?.dest, "me");
    assert.equal(calls[0]?.managerChatId, "mgr-chat");
  });

  it("routes mgr:inv from staff group to private DM without group menuKeyboard", async () => {
    const calls: Array<{ managerChatId?: string | null }> = [];
    const sent: Array<{ chatId: string; text: string; options?: AnyRec }> = [];
    const sessions = makeSessions();
    const svc = new TelegramManagerBotService(
      {
        user: {
          findFirst: async () => staffUser,
          findUnique: async () => ({ telegramChatId: "mgr-dm" }),
        },
      } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {
        sendDocument: async (
          _orderId: string,
          _kind: string,
          _dest: string,
          _actor: unknown,
          overrides?: { managerChatId?: string | null },
        ) => {
          calls.push({ managerChatId: overrides?.managerChatId });
          return { ok: true, dest: "me", kind: "invoice" };
        },
      } as never,
      defaultPackingLists as never,
      {
        answerCallbackQuery: async () => undefined,
        sendMessageToChat: async (chatId: string, text: string, options?: AnyRec) => {
          sent.push({ chatId, text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    await svc.handleCallback(
      parsed({
        chatId: "-100555",
        chatType: "supergroup",
        text: "mgr:inv:o1",
        callbackQueryId: "cb-inv-g",
      }),
    );

    assert.equal(calls[0]?.managerChatId, "mgr-dm");
    assert.ok(sent.every((s) => s.chatId === "mgr-dm"));
    assert.ok(sent.some((s) => /Готую PDF/i.test(s.text)));
    assert.ok(sent.some((s) => /Готово/i.test(s.text)));
    assert.ok(
      sent
        .filter((s) => /Готово/i.test(s.text))
        .every((s) => s.options?.menuKeyboard != null && !s.options?.removeKeyboard),
    );
    assert.ok(sent.every((s) => s.chatId !== "-100555"));
  });

  it("mgr:inv from group without private chat replies briefly without menuKeyboard", async () => {
    const sent: Array<{ chatId: string; text: string; options?: AnyRec }> = [];
    const docCalls: unknown[] = [];
    const svc = new TelegramManagerBotService(
      {
        user: {
          findFirst: async () => staffUser,
          findUnique: async () => ({ telegramChatId: null }),
        },
      } as never,
      { getStoreConfig: async () => ({}) } as never,
      makeSessions() as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {
        sendDocument: async () => {
          docCalls.push(1);
          return { ok: true, dest: "me", kind: "invoice" };
        },
      } as never,
      defaultPackingLists as never,
      {
        answerCallbackQuery: async () => undefined,
        sendMessageToChat: async (chatId: string, text: string, options?: AnyRec) => {
          sent.push({ chatId, text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    await svc.handleCallback(
      parsed({
        chatId: "-100555",
        chatType: "supergroup",
        text: "mgr:inv:o1",
        callbackQueryId: "cb-inv-no-dm",
      }),
    );

    assert.equal(docCalls.length, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.chatId, "-100555");
    assert.ok(/особисті/i.test(sent[0]?.text ?? ""));
    assert.equal(sent[0]?.options?.menuKeyboard, undefined);
    assert.equal(sent[0]?.options?.removeKeyboard, true);
  });

  it("parsePackOneShot extracts sku/name and qty", () => {
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      makeSessions() as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      { sendMessageToChat: async () => ({ messageId: 1 }) } as never,
    );
    assert.deepEqual(svc.parsePackOneShot("/pack 01-100 10"), {
      query: "01-100",
      qty: 10,
    });
    assert.deepEqual(svc.parsePackOneShot("/упаковка Kit Name 5"), {
      query: "Kit Name",
      qty: 5,
    });
    assert.equal(svc.parsePackOneShot("/pack only"), null);
    assert.equal(svc.parsePackOneShot("📦 Упаковка"), null);
    assert.equal(svc.parsePackLookup("/pack 01-100"), "01-100");
    assert.equal(svc.parsePackLookup("/pack 01-100 10"), null);
  });

  it("starts packing wizard from menu button in private chat", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const sessions = makeSessions();
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffText(
      parsed({ text: "📦 Упаковка", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(handled, true);
    assert.equal(sessions.state, "mgr_pack_search");
    assert.ok(sent.some((s) => /SKU або назву комплекту/i.test(s.text)));
    assert.ok(
      sent.some((s) =>
        JSON.stringify(s.options?.inlineKeyboard ?? []).includes("mgr:pack:cancel"),
      ),
    );
  });

  it("one-shot /pack adds kit qty via packing list service", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const deltaCalls: AnyRec[] = [];
    const sessions = makeSessions();
    const svc = new TelegramManagerBotService(
      {
        user: { findFirst: async () => staffUser },
        product: {
          findMany: async () => [{ id: "kit-1", sku: "01-100", name: "Kit A" }],
        },
      } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      {
        ensureWeeklyPackRequest: async () => ({ id: "pl-week", status: "APPROVED" }),
        getKitPackBrief: async () => ({
          stockFinished: 12,
          canPackNow: 40,
          alreadyInRequest: 15,
          packingDueAt: new Date("2026-03-15T12:00:00.000Z"),
          factoryWaitingQty: 100,
          factoryWaitingDueAt: new Date("2026-03-20T12:00:00.000Z"),
        }),
        addKitQtyDelta: async (id: string, kitProductId: string, delta: number) => {
          deltaCalls.push({ id, kitProductId, delta });
          return {
            id: "pl-week",
            capacityUsed: 15,
            capacityLimit: 2000,
            lines: [
              {
                kitProductId,
                qtyApproved: 15,
                kitProduct: { sku: "01-100", name: "Kit A" },
              },
            ],
          };
        },
      } as never,
      {
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffText(
      parsed({ text: "/pack 01-100 10", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(handled, true);
    assert.equal(deltaCalls[0]?.id, "pl-week");
    assert.equal(deltaCalls[0]?.kitProductId, "kit-1");
    assert.equal(deltaCalls[0]?.delta, 10);
    const ok = sent.find((s) => /\+10/i.test(s.text));
    assert.ok(ok);
    assert.match(ok!.text, /На складі \(готові\): 12/);
    assert.match(ok!.text, /У заявці на упаковку: 15/);
    assert.doesNotMatch(ok!.text, /Можемо зібрати з деталей/);
    assert.doesNotMatch(ok!.text, /Чекаємо з цеху/);
    assert.equal(sessions.state, "idle");
  });

  it("/pack SKU without qty shows stock brief and asks qty", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const sessions = makeSessions();
    const svc = new TelegramManagerBotService(
      {
        user: { findFirst: async () => staffUser },
        product: {
          findMany: async () => [{ id: "kit-1", sku: "01-100", name: "Kit A" }],
        },
      } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffText(
      parsed({ text: "/pack 01-100", isCallback: false, callbackQueryId: null }),
    );
    assert.equal(handled, true);
    assert.equal(sessions.state, "mgr_pack_qty");
    assert.equal(sessions.payload.mgrPackKitId, "kit-1");
    const msg = sent[0]?.text ?? "";
    assert.match(msg, /На складі \(готові\): 12/);
    assert.match(msg, /У заявці на упаковку: 5/);
    assert.doesNotMatch(msg, /Можемо зібрати з деталей/);
    assert.doesNotMatch(msg, /Чекаємо з цеху/);
    assert.match(msg, /Скільки одиниць додати/i);
    assert.ok(
      JSON.stringify(sent[0]?.options?.inlineKeyboard ?? []).includes('"30"'),
    );
    assert.ok(
      JSON.stringify(sent[0]?.options?.inlineKeyboard ?? []).includes('"150"'),
    );
  });

  it("rejects packing in group for unlinked users", async () => {
    const sent: string[] = [];
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => null } } as never,
      { getStoreConfig: async () => ({}) } as never,
      makeSessions() as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      defaultPackingLists as never,
      {
        sendMessageToChat: async (_chat: string, text: string) => {
          sent.push(text);
          return { messageId: 1 };
        },
      } as never,
    );

    const handled = await svc.tryHandleStaffPackingInGroup(
      parsed({
        chatId: "-100555",
        chatType: "supergroup",
        text: "/pack",
        isCallback: false,
        callbackQueryId: null,
      }),
    );
    assert.equal(handled, true);
    assert.ok(sent.some((t) => /прив'язаним Telegram/i.test(t)));
  });

  it("qty preset callback commits packing without reply keyboard in group", async () => {
    const sent: Array<{ text: string; options?: AnyRec }> = [];
    const sessions = makeSessions({
      state: "mgr_pack_qty",
      payload: {
        mgrPackKitId: "kit-1",
        mgrPackKitLabel: "01-100 · Kit A",
      },
    });
    const svc = new TelegramManagerBotService(
      { user: { findFirst: async () => staffUser } } as never,
      { getStoreConfig: async () => ({}) } as never,
      sessions as never,
      { assign: async () => ({}) } as never,
      { muteConversation: () => undefined } as never,
      {} as never,
      {
        ensureWeeklyPackRequest: async () => ({ id: "pl1" }),
        getKitPackBrief: async () => ({
          stockFinished: 3,
          canPackNow: 8,
          alreadyInRequest: 5,
          packingDueAt: null,
          factoryWaitingQty: 0,
          factoryWaitingDueAt: null,
        }),
        addKitQtyDelta: async () => ({
          id: "pl1",
          capacityUsed: 5,
          capacityLimit: 2000,
          lines: [
            {
              kitProductId: "kit-1",
              qtyApproved: 5,
              kitProduct: { sku: "01-100", name: "Kit A" },
            },
          ],
        }),
      } as never,
      {
        answerCallbackQuery: async () => undefined,
        sendMessageToChat: async (_chat: string, text: string, options?: AnyRec) => {
          sent.push({ text, options });
          return { messageId: 1 };
        },
      } as never,
    );

    await svc.handleCallback(
      parsed({
        chatId: "-100555",
        chatType: "supergroup",
        text: "mgr:pack:qty:5",
        callbackQueryId: "cb-q",
      }),
    );
    assert.ok(sent.some((s) => /\+5/i.test(s.text)));
    assert.ok(sent.every((s) => s.options?.menuKeyboard == null));
    assert.ok(
      sent.some((s) =>
        JSON.stringify(s.options?.inlineKeyboard ?? []).includes("mgr:pack:again"),
      ),
    );
  });
});
