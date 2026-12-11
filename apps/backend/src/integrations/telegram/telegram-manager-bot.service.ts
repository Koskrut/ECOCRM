import {
  BadRequestException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, ProductKind, UserRole } from "@prisma/client";
import type { AuthUser } from "../../auth/auth.types";
import {
  getPhoneCandidatesForLookup,
  getPhoneNormalizedDigits,
} from "../../common/phone.utils";
import { instantToKyivYmd } from "../../crm-timezone";
import { OrdersTelegramDocumentsService } from "../../orders/orders-telegram-documents.service";
import {
  PackingListService,
  type KitPackBrief,
} from "../../production-planning/packing-list.service";
import { PrismaService } from "../../prisma/prisma.service";
import { SettingsService } from "../../settings/settings.service";
import {
  CLIENT_MENU_KEYBOARD,
  MENU_STAFF_CANCEL,
  MENU_STAFF_CLIENT,
  MENU_STAFF_DOCS,
  MENU_STAFF_HOME,
  MENU_STAFF_PACK,
  MENU_STAFF_SHOP,
  STAFF_FLOW_KEYBOARD,
  STAFF_MENU_BUTTONS,
  STAFF_MENU_KEYBOARD,
  TELEGRAM_STAFF_ASK_CLIENT,
  TELEGRAM_STAFF_ASK_ORDER,
  TELEGRAM_STAFF_ASK_PACK,
  TELEGRAM_STAFF_ASK_PACK_GROUP,
  TELEGRAM_STAFF_ASK_PACK_QTY,
  TELEGRAM_STAFF_SHOP_ON,
  TELEGRAM_STAFF_SHORT,
  TELEGRAM_STAFF_WELCOME,
} from "./telegram-client.constants";
import {
  TelegramBotSessionService,
  type BotSessionPayload,
} from "./telegram-bot-session.service";
import { ConversationsService } from "./conversations.service";
import { TelegramInboxNotifierService } from "./telegram-inbox-notifier.service";
import { TelegramService } from "./telegram.service";
import type { ParsedInbound, TelegramInlineButton } from "./telegram.types";

const CONTACT_HIT_LIMIT = 8;
const ORDER_HIT_LIMIT = 10;
const PACK_KIT_HIT_LIMIT = 8;
const PACK_QTY_PRESETS = [30, 50, 100, 150] as const;

/**
 * Lightweight staff actions on the shared client bot.
 * Callbacks use the `mgr:` namespace and never enter the shop FSM.
 */
@Injectable()
export class TelegramManagerBotService {
  private readonly logger = new Logger(TelegramManagerBotService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly sessions: TelegramBotSessionService,
    @Inject(forwardRef(() => ConversationsService))
    private readonly conversations: ConversationsService,
    private readonly inboxNotifier: TelegramInboxNotifierService,
    private readonly orderTelegramDocuments: OrdersTelegramDocumentsService,
    private readonly packingLists: PackingListService,
    @Inject(forwardRef(() => TelegramService)) private readonly telegram: TelegramService,
  ) {}

  isManagerCallback(data: string | null | undefined): boolean {
    return Boolean(data?.startsWith("mgr:"));
  }

  isDocsCommand(text: string | null | undefined): boolean {
    const t = text?.trim() ?? "";
    return t === MENU_STAFF_DOCS || /^\/docs(?:@\w+)?(?:\s|$)/i.test(t);
  }

  isClientCommand(text: string | null | undefined): boolean {
    const t = text?.trim() ?? "";
    return t === MENU_STAFF_CLIENT || /^\/(?:client|find)(?:@\w+)?(?:\s|$)/i.test(t);
  }

  isPackCommand(text: string | null | undefined): boolean {
    const t = text?.trim() ?? "";
    return (
      t === MENU_STAFF_PACK ||
      /^\/(?:pack|упаковка)(?:@\w+)?(?:\s|$)/i.test(t)
    );
  }

  isStaffMenuButton(text: string | null | undefined): boolean {
    const t = text?.trim() ?? "";
    return (STAFF_MENU_BUTTONS as readonly string[]).includes(t);
  }

  private isPrivateChat(parsed: ParsedInbound): boolean {
    return parsed.chatType === "private" || (!parsed.chatType && !parsed.chatId.startsWith("-"));
  }

  /** Groups/channels never get sticky reply keyboards (staff/client menus). */
  private isGroupChatId(chatId: string): boolean {
    return chatId.startsWith("-");
  }

  /**
   * Reply-keyboard opts for a target chat. Non-private chats get remove_keyboard
   * instead of STAFF_* / CLIENT_* menus (clears sticky menus left by old alerts).
   */
  private replyKeyboardOpts(
    chatId: string,
    keyboard: string[][],
  ): { menuKeyboard?: string[][]; removeKeyboard?: boolean } {
    if (this.isGroupChatId(chatId)) {
      return { removeKeyboard: true };
    }
    return { menuKeyboard: keyboard };
  }

  /** Prefer the private DM when a mgr callback fires in a group. */
  private async resolveManagerDmChatId(
    parsed: ParsedInbound,
    actor: AuthUser,
  ): Promise<string | null> {
    if (this.isPrivateChat(parsed)) return parsed.chatId;
    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { telegramChatId: true },
    });
    const dm = user?.telegramChatId?.trim();
    return dm || null;
  }

  /** Linked staff temporarily shopping as a client on this bot. */
  async isStaffShopMode(telegramUserId: string): Promise<boolean> {
    const session = await this.sessions.get(telegramUserId);
    return Boolean(session.payload.staffShopMode);
  }

  /** Short nudge when staff sends media / empty payload with no menu tap. */
  async nudgeStaffMenu(chatId: string): Promise<void> {
    await this.showStaffMenu(chatId, TELEGRAM_STAFF_SHORT, "short");
  }

  /**
   * Explicit staff-only intents (never shared client labels like «Скасувати» or /start).
   * Non-staff tapping these get a short link hint; everything else falls through to the shop.
   */
  private isExplicitStaffIntent(text: string): boolean {
    return (
      this.isDocsCommand(text) ||
      this.isClientCommand(text) ||
      this.isPackCommand(text) ||
      text === MENU_STAFF_CLIENT ||
      text === MENU_STAFF_DOCS ||
      text === MENU_STAFF_PACK ||
      text === MENU_STAFF_SHOP ||
      text === MENU_STAFF_HOME ||
      /^\/shop(?:@\w+)?$/i.test(text)
    );
  }

  /**
   * Staff text before the client shop pipeline: menu buttons, /client, /docs,
   * mgr_search / mgr_docs queries, cancel.
   */
  async tryHandleStaffText(parsed: ParsedInbound): Promise<boolean> {
    if (parsed.isCallback) return false;
    const text = parsed.text?.trim() ?? "";
    if (!text) return false;

    const user = await this.findStaffUser(parsed.userId);

    // Clients must never see «прив'яжіть як менеджер» on /start, Старт, Скасувати, Каталог…
    if (!user) {
      if (this.isExplicitStaffIntent(text)) {
        await this.telegram.sendMessageToChat(
          parsed.chatId,
          "Це меню менеджера CRM. Якщо ви співробітник — прив'яжіть Telegram у Налаштуваннях CRM (/link).",
        );
        return true;
      }
      return false;
    }

    const session = await this.sessions.get(parsed.userId);
    const inShop = Boolean(session.payload.staffShopMode);

    // Leave client-shop mode → staff tools.
    // «✖️ Скасувати» stays with the client FSM (checkout/onboarding); only «🏠 Меню»
    // / /menu / /start / /help return to the manager keyboard.
    if (
      inShop &&
      (text === MENU_STAFF_HOME || /^\/(?:menu|start|help)(?:@\w+)?$/i.test(text))
    ) {
      await this.sessions.set(parsed.userId, "idle", { staffShopMode: false });
      await this.showStaffMenu(parsed.chatId, "Режим менеджера.", "full");
      return true;
    }

    // While in shop mode, only staff tool buttons reclaim the chat; else client pipeline.
    if (inShop) {
      if (
        this.isClientCommand(text) ||
        this.isDocsCommand(text) ||
        this.isPackCommand(text) ||
        text === MENU_STAFF_DOCS ||
        text === MENU_STAFF_CLIENT ||
        text === MENU_STAFF_PACK
      ) {
        await this.sessions.set(parsed.userId, "idle", { staffShopMode: false });
        // fall through to staff handlers below
      } else if (text === MENU_STAFF_SHOP || /^\/shop(?:@\w+)?$/i.test(text)) {
        await this.enterStaffShopMode(parsed);
        return true;
      } else {
        return false;
      }
    }

    if (text === MENU_STAFF_SHOP || /^\/shop(?:@\w+)?$/i.test(text)) {
      await this.enterStaffShopMode(parsed);
      return true;
    }

    if (text === MENU_STAFF_CANCEL || /^\/cancel(?:@\w+)?$/i.test(text)) {
      await this.sessions.resetIdle(parsed.userId);
      await this.showStaffMenu(parsed.chatId, "Скасовано.", "short");
      return true;
    }

    if (
      text === MENU_STAFF_HOME ||
      /^\/(?:menu|start|help)(?:@\w+)?$/i.test(text)
    ) {
      await this.sessions.resetIdle(parsed.userId);
      await this.showStaffMenu(parsed.chatId, undefined, "full");
      return true;
    }

    if (await this.handlePackingText(parsed, user, text)) {
      return true;
    }

    if (this.isClientCommand(text)) {
      await this.startClientSearch(parsed, user);
      return true;
    }

    if (text === MENU_STAFF_DOCS || /^\/docs(?:@\w+)?$/i.test(text)) {
      await this.startDocsPrompt(parsed);
      return true;
    }

    if (/^\/docs(?:@\w+)?\s+\S+/i.test(text)) {
      const match = text.match(/^\/docs(?:@\w+)?\s+(.+)$/i);
      await this.resolveDocsByOrderNumber(parsed, user, match?.[1]?.trim() ?? "");
      return true;
    }

    if (session.state === "mgr_search") {
      if (this.isStaffMenuButton(text)) {
        await this.showStaffMenu(
          parsed.chatId,
          "Спочатку завершіть пошук або натисніть «Скасувати».",
          "short",
        );
        return true;
      }
      await this.runClientSearch(parsed, user, text);
      return true;
    }
    if (session.state === "mgr_docs") {
      if (this.isStaffMenuButton(text)) {
        await this.showStaffMenu(
          parsed.chatId,
          "Введіть номер замовлення або натисніть «Скасувати».",
          "short",
        );
        return true;
      }
      await this.resolveDocsByOrderNumber(parsed, user, text);
      return true;
    }

    // Idle free text: do not hijack ordinary chat — staff use menu buttons / commands.
    return false;
  }

  /**
   * Staff-group packing only (no client/docs/shop). Returns true when handled.
   * Call after mirroring the group message into CRM Inbox.
   */
  async tryHandleStaffPackingInGroup(parsed: ParsedInbound): Promise<boolean> {
    if (parsed.isCallback) {
      const data = parsed.text?.trim() ?? "";
      if (!data.startsWith("mgr:pack")) return false;
      return this.handleCallback(parsed);
    }
    if (parsed.isEdit) return false;
    const text = parsed.text?.trim() ?? "";
    if (!text) return false;

    const user = await this.findStaffUser(parsed.userId);
    if (!user) {
      if (this.isPackCommand(text)) {
        await this.telegram.sendMessageToChat(
          parsed.chatId,
          "Упаковка доступна лише співробітникам з прив'язаним Telegram (/link у CRM).",
        );
        return true;
      }
      return false;
    }

    return this.handlePackingText(parsed, user, text, { group: true });
  }

  /** After /link — show the persistent staff reply keyboard. */
  async greetLinkedStaff(chatId: string, email: string): Promise<void> {
    await this.showStaffMenu(
      chatId,
      `Telegram прив'язано до акаунта CRM (${email}).`,
      "full",
    );
  }

  private async enterStaffShopMode(parsed: ParsedInbound): Promise<void> {
    await this.sessions.set(parsed.userId, "idle", { staffShopMode: true });
    // Client commerce rows + «Меню» to return to staff tools.
    await this.telegram.sendMessageToChat(parsed.chatId, TELEGRAM_STAFF_SHOP_ON, {
      ...this.replyKeyboardOpts(parsed.chatId, [
        ...CLIENT_MENU_KEYBOARD,
        [MENU_STAFF_HOME],
      ]),
    });
  }

  private async showStaffMenu(
    chatId: string,
    preface?: string,
    mode: "full" | "short" = "full",
  ): Promise<void> {
    const intro = preface?.trim();
    let body: string;
    if (mode === "short") {
      body = intro || TELEGRAM_STAFF_SHORT;
    } else if (intro) {
      body = intro.includes(TELEGRAM_STAFF_WELCOME)
        ? intro
        : `${intro}\n\n${TELEGRAM_STAFF_WELCOME}`;
    } else {
      body = TELEGRAM_STAFF_WELCOME;
    }
    await this.telegram.sendMessageToChat(chatId, body, {
      ...this.replyKeyboardOpts(chatId, STAFF_MENU_KEYBOARD),
    });
  }

  private async startDocsPrompt(parsed: ParsedInbound): Promise<void> {
    await this.sessions.set(parsed.userId, "mgr_docs", {});
    await this.telegram.sendMessageToChat(parsed.chatId, TELEGRAM_STAFF_ASK_ORDER, {
      ...this.replyKeyboardOpts(parsed.chatId, STAFF_FLOW_KEYBOARD),
    });
  }

  private async resolveDocsByOrderNumber(
    parsed: ParsedInbound,
    user: AuthUser,
    query: string,
  ): Promise<void> {
    const q = query.trim().replace(/^№\s*/u, "");
    if (!q) {
      await this.startDocsPrompt(parsed);
      return;
    }

    const order = await this.findOrderByNumber(q, user);
    if (!order) {
      await this.telegram.sendMessageToChat(
        parsed.chatId,
        `Замовлення «${q}» не знайдено. Спробуйте інший номер або «Скасувати».`,
        this.replyKeyboardOpts(parsed.chatId, STAFF_FLOW_KEYBOARD),
      );
      return;
    }

    const clientChatId = await this.resolveClientTelegramChatId(
      order.contactId,
      order.clientId,
    );
    await this.sessions.set(parsed.userId, "idle", {
      mgrOrderId: order.id,
      mgrContactId: order.contactId ?? order.clientId ?? undefined,
      mgrClientChatId: clientChatId,
    });
    await this.replyOrderDocMenu(parsed.chatId, order.orderNumber, Boolean(clientChatId));
  }

  async handleCallback(parsed: ParsedInbound): Promise<boolean> {
    const data = parsed.text?.trim() ?? "";
    if (!this.isManagerCallback(data)) return false;

    if (parsed.callbackQueryId) {
      try {
        await this.telegram.answerCallbackQuery(parsed.callbackQueryId);
      } catch {
        /* expired */
      }
    }

    const user = await this.findStaffUser(parsed.userId);
    if (!user) {
      await this.telegram.sendMessageToChat(
        parsed.chatId,
        "Ця кнопка для менеджерів CRM. Прив'яжіть акаунт: Налаштування → Telegram → /link.",
      );
      return true;
    }

    const parts = data.split(":");
    const action = parts[1];
    const entityId = parts[2];
    if (!action) {
      await this.telegram.sendMessageToChat(parsed.chatId, "Невідома дія.");
      return true;
    }

    const actor = this.toActor(user);
    const groupSafe =
      this.isPrivateChat(parsed) ? {} : ({ removeKeyboard: true } as const);

    try {
      if (action === "claim" && entityId) {
        await this.conversations.assign(entityId, user.id, actor);
        await this.telegram.sendMessageToChat(
          parsed.chatId,
          "✅ Чат закріплено за вами. Відповідь — у CRM Inbox.",
          groupSafe,
        );
        return true;
      }
      if (action === "mute" && entityId) {
        this.inboxNotifier.muteConversation(user.id, entityId, 30 * 60 * 1000);
        await this.telegram.sendMessageToChat(
          parsed.chatId,
          "🔕 Сповіщення по цьому чату вимкнено на 30 хвилин.",
          groupSafe,
        );
        return true;
      }
      if (action === "open" && entityId) {
        const url = await this.inboxUrl(entityId);
        await this.telegram.sendMessageToChat(
          parsed.chatId,
          url ? `Відкрити в CRM:\n${url}` : "Відкрийте Inbox у CRM (веб).",
          groupSafe,
        );
        return true;
      }
      if (action === "c" && entityId != null) {
        await this.pickContact(parsed, actor, Number(entityId));
        return true;
      }
      if (action === "o" && entityId != null) {
        await this.pickOrder(parsed, actor, Number(entityId));
        return true;
      }
      if ((action === "inv" || action === "way") && entityId) {
        // Alert buttons: always to manager.
        await this.sendOrderDocument(parsed, entityId, action, actor, "me");
        return true;
      }
      if ((action === "invc" || action === "wayc") && entityId) {
        await this.sendOrderDocument(
          parsed,
          entityId,
          action === "invc" ? "inv" : "way",
          actor,
          "client",
        );
        return true;
      }
      if (action === "invme" || action === "wayme" || action === "invcl" || action === "waycl") {
        const session = await this.sessions.get(parsed.userId);
        const orderId = session.payload.mgrOrderId;
        if (!orderId) {
          await this.telegram.sendMessageToChat(
            parsed.chatId,
            "Спочатку оберіть замовлення кнопкою «Клієнт» або «За номером».",
          );
          return true;
        }
        const kind = action.startsWith("inv") ? "inv" : "way";
        const dest = action.endsWith("cl") ? "client" : "me";
        await this.sendOrderDocument(parsed, orderId, kind, actor, dest);
        return true;
      }
      if (action === "pack") {
        await this.handlePackCallback(parsed, user, parts);
        return true;
      }
    } catch (err) {
      this.logger.warn(
        `mgr callback ${action}: ${err instanceof Error ? err.message : String(err)}`,
      );
      const msg =
        err instanceof ForbiddenException
          ? "Немає доступу."
          : err instanceof NotFoundException
            ? "Не знайдено."
            : "Не вдалося виконати дію. Спробуйте в CRM.";
      await this.telegram.sendMessageToChat(parsed.chatId, msg);
      return true;
    }

    await this.telegram.sendMessageToChat(parsed.chatId, "Невідома дія.");
    return true;
  }

  /**
   * Packing wizard + one-shot `/pack SKU qty` + `/pack SKU` lookup.
   * Returns true when the text belongs to packing.
   * In groups, never keep a sticky free-text wizard — only /pack… and qty digits/buttons.
   */
  private async handlePackingText(
    parsed: ParsedInbound,
    user: AuthUser,
    text: string,
    opts?: { group?: boolean },
  ): Promise<boolean> {
    void user;
    const group = Boolean(opts?.group);
    const session = await this.sessions.get(parsed.userId);
    const oneShot = this.parsePackOneShot(text);
    if (oneShot) {
      await this.applyPackQty(parsed, oneShot.query, oneShot.qty);
      return true;
    }

    const packLookup = this.parsePackLookup(text);
    if (packLookup) {
      await this.runPackKitSearch(parsed, packLookup);
      return true;
    }

    if (this.isPackCommand(text) || text === MENU_STAFF_PACK) {
      if (group) {
        // Do not enter mgr_pack_search in groups — free chat would be treated as SKU search.
        await this.sessions.resetIdle(parsed.userId);
        await this.replyPackNav(parsed, TELEGRAM_STAFF_ASK_PACK_GROUP, {
          inlineKeyboard: [
            [{ text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" }],
          ],
        });
        return true;
      }
      await this.startPackSearch(parsed);
      return true;
    }

    if (session.state === "mgr_pack_search") {
      if (group) {
        // Leftover private/wizard state must not hijack group chat.
        await this.sessions.resetIdle(parsed.userId);
        return false;
      }
      if (this.isStaffMenuButton(text) && text !== MENU_STAFF_PACK) {
        await this.replyPackNav(
          parsed,
          "Спочатку оберіть комплект або натисніть «Скасувати».",
        );
        return true;
      }
      await this.runPackKitSearch(parsed, text);
      return true;
    }

    if (session.state === "mgr_pack_qty") {
      if (this.isStaffMenuButton(text) && text !== MENU_STAFF_PACK) {
        if (group) {
          await this.sessions.resetIdle(parsed.userId);
          return false;
        }
        await this.replyPackNav(
          parsed,
          "Введіть кількість або оберіть кнопку / «Скасувати».",
        );
        return true;
      }
      const qty = Number.parseInt(text.replace(/\s+/g, ""), 10);
      if (!Number.isFinite(qty) || qty <= 0) {
        // Ordinary chat ends the qty prompt instead of looping forever.
        await this.sessions.resetIdle(parsed.userId);
        if (group) return false;
        await this.replyPackNav(parsed, "Упаковку скасовано.");
        return true;
      }
      const kitId = session.payload.mgrPackKitId;
      if (!kitId) {
        if (group) {
          await this.sessions.resetIdle(parsed.userId);
          await this.replyPackNav(parsed, TELEGRAM_STAFF_ASK_PACK_GROUP, {
            inlineKeyboard: [
              [{ text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" }],
            ],
          });
          return true;
        }
        await this.startPackSearch(parsed);
        return true;
      }
      await this.commitPackQty(parsed, kitId, qty, session.payload.mgrPackKitLabel);
      return true;
    }

    return false;
  }

  /** `/pack SKU 10` or `/упаковка name 5` — last token is qty when numeric. */
  parsePackOneShot(text: string): { query: string; qty: number } | null {
    const match = text.trim().match(/^\/(?:pack|упаковка)(?:@\w+)?\s+(.+)$/i);
    if (!match) return null;
    const rest = match[1]?.trim() ?? "";
    if (!rest) return null;
    const parts = rest.split(/\s+/);
    if (parts.length < 2) return null;
    const qtyRaw = parts[parts.length - 1]!;
    const qty = Number.parseInt(qtyRaw, 10);
    if (!Number.isFinite(qty) || qty <= 0) return null;
    const query = parts.slice(0, -1).join(" ").trim();
    if (!query) return null;
    return { query, qty };
  }

  /** `/pack SKU` / `/упаковка name` without trailing qty — look up kit + stock brief. */
  parsePackLookup(text: string): string | null {
    if (this.parsePackOneShot(text)) return null;
    const match = text.trim().match(/^\/(?:pack|упаковка)(?:@\w+)?\s+(.+)$/i);
    const query = match?.[1]?.trim() ?? "";
    return query || null;
  }

  private formatUaShortDate(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    const ymd = instantToKyivYmd(date);
    const [, m, d] = ymd.split("-");
    if (!m || !d) return null;
    return `${d}.${m}`;
  }

  private formatKitPackBrief(brief: KitPackBrief): string {
    const packingDue = this.formatUaShortDate(brief.packingDueAt);
    const inRequest =
      brief.alreadyInRequest > 0
        ? packingDue
          ? `У заявці на упаковку: ${brief.alreadyInRequest} · орієнтир ${packingDue}`
          : `У заявці на упаковку: ${brief.alreadyInRequest}`
        : "У заявці на упаковку: немає";
    return [`На складі (готові): ${brief.stockFinished}`, inRequest].join("\n");
  }

  private async startPackSearch(parsed: ParsedInbound): Promise<void> {
    await this.sessions.set(parsed.userId, "mgr_pack_search", {});
    await this.replyPackNav(parsed, TELEGRAM_STAFF_ASK_PACK, {
      inlineKeyboard: [
        [
          { text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" },
        ],
      ],
    });
  }

  private async runPackKitSearch(parsed: ParsedInbound, query: string): Promise<void> {
    const hits = await this.searchKits(query);
    if (hits.length === 0) {
      await this.replyPackNav(
        parsed,
        `Комплектів за «${query}» не знайдено. Спробуйте SKU або назву.`,
        {
          inlineKeyboard: [
            [{ text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" }],
          ],
        },
      );
      return;
    }

    if (hits.length === 1) {
      const kit = hits[0]!;
      await this.sessions.set(parsed.userId, "mgr_pack_qty", {
        mgrPackKitId: kit.id,
        mgrPackKitLabel: kit.label,
      });
      await this.askPackQty(parsed, kit.label, kit.id);
      return;
    }

    const mgrPackHits = hits.map((h) => ({
      id: h.id,
      label: h.label,
      sku: h.sku,
    }));
    await this.sessions.set(parsed.userId, "mgr_pack_search", { mgrPackHits });

    const rows: TelegramInlineButton[][] = mgrPackHits.map((h, index) => [
      {
        text: h.label.slice(0, 64),
        callback_data: `mgr:pack:kit:${index}`,
      },
    ]);
    rows.push([
      { text: "⬅️ Назад", callback_data: "mgr:pack:back" },
      { text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" },
    ]);
    await this.replyPackNav(
      parsed,
      `Знайдено ${hits.length}. Оберіть комплект або уточніть пошук:`,
      { inlineKeyboard: rows },
    );
  }

  private async askPackQty(
    parsed: ParsedInbound,
    kitLabel: string,
    kitProductId?: string | null,
  ): Promise<void> {
    const rows: TelegramInlineButton[][] = [
      PACK_QTY_PRESETS.map((q) => ({
        text: String(q),
        callback_data: `mgr:pack:qty:${q}`,
      })),
      [
        { text: "⬅️ Назад", callback_data: "mgr:pack:back" },
        { text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" },
      ],
    ];
    let statusBlock = "";
    if (kitProductId) {
      try {
        const brief = await this.packingLists.getKitPackBrief(kitProductId);
        statusBlock = `\n\n${this.formatKitPackBrief(brief)}`;
      } catch (err) {
        this.logger.warn(
          `kit pack brief failed for ${kitProductId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await this.replyPackNav(
      parsed,
      `${kitLabel}${statusBlock}\n\n${TELEGRAM_STAFF_ASK_PACK_QTY}`,
      { inlineKeyboard: rows },
    );
  }

  private async handlePackCallback(
    parsed: ParsedInbound,
    user: AuthUser,
    parts: string[],
  ): Promise<void> {
    void user;
    const sub = parts[2];
    if (sub === "cancel") {
      await this.sessions.resetIdle(parsed.userId);
      if (this.isPrivateChat(parsed)) {
        await this.showStaffMenu(parsed.chatId, "Упаковку скасовано.", "short");
      } else {
        await this.telegram.sendMessageToChat(parsed.chatId, "Упаковку скасовано.", {
          removeKeyboard: true,
        });
      }
      return;
    }
    if (sub === "again" || sub === "start") {
      if (!this.isPrivateChat(parsed)) {
        await this.sessions.resetIdle(parsed.userId);
        await this.replyPackNav(parsed, TELEGRAM_STAFF_ASK_PACK_GROUP, {
          inlineKeyboard: [
            [{ text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" }],
          ],
        });
        return;
      }
      await this.startPackSearch(parsed);
      return;
    }
    if (sub === "back") {
      const session = await this.sessions.get(parsed.userId);
      if (session.state === "mgr_pack_qty") {
        await this.sessions.set(parsed.userId, "mgr_pack_search", {
          mgrPackHits: session.payload.mgrPackHits,
        });
        await this.replyPackNav(
          parsed,
          session.payload.mgrPackHits?.length
            ? "Оберіть комплект або напишіть новий пошук:"
            : TELEGRAM_STAFF_ASK_PACK,
          {
            inlineKeyboard: [
              ...(session.payload.mgrPackHits ?? []).map((h, index) => [
                {
                  text: h.label.slice(0, 64),
                  callback_data: `mgr:pack:kit:${index}`,
                },
              ]),
              [
                { text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" },
              ],
            ],
          },
        );
        return;
      }
      await this.startPackSearch(parsed);
      return;
    }
    if (sub === "kit") {
      const index = Number(parts[3]);
      const session = await this.sessions.get(parsed.userId);
      const hit = session.payload.mgrPackHits?.[index];
      if (!hit) {
        await this.replyPackNav(
          parsed,
          "Список застарів. Напишіть SKU або назву комплекту знову.",
          {
            inlineKeyboard: [
              [{ text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" }],
            ],
          },
        );
        await this.sessions.set(parsed.userId, "mgr_pack_search", {});
        return;
      }
      const pendingQty = session.payload.mgrPackPendingQty;
      if (pendingQty && pendingQty > 0) {
        await this.commitPackQty(parsed, hit.id, pendingQty, hit.label);
        return;
      }
      await this.sessions.set(parsed.userId, "mgr_pack_qty", {
        mgrPackHits: session.payload.mgrPackHits,
        mgrPackKitId: hit.id,
        mgrPackKitLabel: hit.label,
      });
      await this.askPackQty(parsed, hit.label, hit.id);
      return;
    }
    if (sub === "qty") {
      const qty = Number(parts[3]);
      const session = await this.sessions.get(parsed.userId);
      const kitId = session.payload.mgrPackKitId;
      if (!kitId || !Number.isFinite(qty) || qty <= 0) {
        await this.startPackSearch(parsed);
        return;
      }
      await this.commitPackQty(parsed, kitId, qty, session.payload.mgrPackKitLabel);
      return;
    }
    await this.telegram.sendMessageToChat(parsed.chatId, "Невідома дія упаковки.");
  }

  private async applyPackQty(
    parsed: ParsedInbound,
    query: string,
    qty: number,
  ): Promise<void> {
    const hits = await this.searchKits(query);
    if (hits.length === 0) {
      await this.sessions.set(parsed.userId, "mgr_pack_search", {});
      await this.replyPackNav(
        parsed,
        `Комплект «${query}» не знайдено. Уточніть SKU або назву:`,
        {
          inlineKeyboard: [
            [{ text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" }],
          ],
        },
      );
      return;
    }
    if (hits.length > 1) {
      const mgrPackHits = hits.map((h) => ({
        id: h.id,
        label: h.label,
        sku: h.sku,
      }));
      await this.sessions.set(parsed.userId, "mgr_pack_search", {
        mgrPackHits,
        mgrPackPendingQty: qty,
      });
      const rows: TelegramInlineButton[][] = mgrPackHits.map((h, index) => [
        {
          text: h.label.slice(0, 64),
          callback_data: `mgr:pack:kit:${index}`,
        },
      ]);
      rows.push([{ text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" }]);
      await this.replyPackNav(
        parsed,
        `Знайдено кілька комплектів для «${query}». Оберіть потрібний — додамо +${qty}:`,
        { inlineKeyboard: rows },
      );
      return;
    }
    const kit = hits[0]!;
    await this.commitPackQty(parsed, kit.id, qty, kit.label);
  }

  private async commitPackQty(
    parsed: ParsedInbound,
    kitProductId: string,
    qty: number,
    kitLabel?: string | null,
  ): Promise<void> {
    try {
      const weekly = await this.packingLists.ensureWeeklyPackRequest();
      const updated = await this.packingLists.addKitQtyDelta(weekly.id, kitProductId, qty);
      const line = updated.lines.find((l) => l.kitProductId === kitProductId);
      const label =
        kitLabel?.trim() ||
        (line
          ? `${line.kitProduct?.sku ?? ""} ${line.kitProduct?.name ?? ""}`.trim()
          : kitProductId);
      let statusBlock = "";
      try {
        const brief = await this.packingLists.getKitPackBrief(kitProductId);
        statusBlock = `\n${this.formatKitPackBrief(brief)}`;
      } catch (err) {
        const total = line?.qtyApproved ?? qty;
        statusBlock = `\nУ заявці зараз: ${total}`;
        this.logger.warn(
          `kit pack brief failed for ${kitProductId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await this.sessions.resetIdle(parsed.userId);
      await this.replyPackNav(
        parsed,
        `✅ Додано +${qty} → ${label}${statusBlock}\nЗаповнення циклу: ${updated.capacityUsed}/${updated.capacityLimit}`,
        {
          inlineKeyboard: [
            [
              { text: "➕ Ще комплект", callback_data: "mgr:pack:again" },
              { text: "✖️ Готово", callback_data: "mgr:pack:cancel" },
            ],
          ],
        },
      );
    } catch (err) {
      const msg =
        err instanceof BadRequestException
          ? err.message
          : err instanceof Error
            ? err.message
            : "Не вдалося додати до заявки.";
      await this.replyPackNav(parsed, `❌ ${msg}`, {
        inlineKeyboard: [
          [
            { text: "🔍 Інший пошук", callback_data: "mgr:pack:again" },
            { text: "✖️ Скасувати", callback_data: "mgr:pack:cancel" },
          ],
        ],
      });
    }
  }

  private async searchKits(
    query: string,
  ): Promise<Array<{ id: string; sku: string; label: string }>> {
    const q = query.trim();
    if (!q) return [];
    const rows = await this.prisma.product.findMany({
      where: {
        kind: ProductKind.KIT,
        isActive: true,
        OR: [
          { sku: { equals: q, mode: "insensitive" } },
          { sku: { contains: q, mode: "insensitive" } },
          { name: { contains: q, mode: "insensitive" } },
        ],
      },
      take: PACK_KIT_HIT_LIMIT,
      orderBy: { sku: "asc" },
      select: { id: true, sku: true, name: true },
    });
    return rows.map((r) => ({
      id: r.id,
      sku: r.sku,
      label: `${r.sku} · ${r.name}`.slice(0, 60),
    }));
  }

  private async replyPackNav(
    parsed: ParsedInbound,
    text: string,
    options?: { inlineKeyboard?: TelegramInlineButton[][] },
  ): Promise<void> {
    const privateChat = this.isPrivateChat(parsed);
    const keyboard =
      (await this.sessions.get(parsed.userId)).state === "idle"
        ? STAFF_MENU_KEYBOARD
        : STAFF_FLOW_KEYBOARD;
    await this.telegram.sendMessageToChat(parsed.chatId, text, {
      inlineKeyboard: options?.inlineKeyboard,
      ...(privateChat
        ? { menuKeyboard: keyboard }
        : options?.inlineKeyboard?.length
          ? {}
          : { removeKeyboard: true }),
    });
  }

  private async startClientSearch(parsed: ParsedInbound, user: AuthUser): Promise<void> {
    void user;
    await this.sessions.set(parsed.userId, "mgr_search", {});
    await this.telegram.sendMessageToChat(parsed.chatId, TELEGRAM_STAFF_ASK_CLIENT, {
      ...this.replyKeyboardOpts(parsed.chatId, STAFF_FLOW_KEYBOARD),
    });
  }

  private async runClientSearch(
    parsed: ParsedInbound,
    user: AuthUser,
    query: string,
  ): Promise<void> {
    const hits = await this.searchContacts(query, user);
    if (hits.length === 0) {
      await this.telegram.sendMessageToChat(
        parsed.chatId,
        `Нічого не знайдено за «${query}». Спробуйте інший запит або «Скасувати».`,
        this.replyKeyboardOpts(parsed.chatId, STAFF_FLOW_KEYBOARD),
      );
      return;
    }

    const mgrContactHits = hits.map((h) => ({
      id: h.id,
      label: h.label,
      hasTelegram: h.hasTelegram,
    }));
    // Stay in mgr_search so another query refines the list (until pick / cancel / Меню).
    await this.sessions.set(parsed.userId, "mgr_search", { mgrContactHits });

    const rows: TelegramInlineButton[][] = mgrContactHits.map((h, index) => [
      {
        text: `${h.hasTelegram ? "📲" : "👤"} ${h.label}`.slice(0, 64),
        callback_data: `mgr:c:${index}`,
      },
    ]);
    await this.telegram.sendMessageToChat(
      parsed.chatId,
      `Знайдено ${hits.length}. Оберіть клієнта або напишіть інший запит:`,
      {
        inlineKeyboard: rows,
        ...this.replyKeyboardOpts(parsed.chatId, STAFF_FLOW_KEYBOARD),
      },
    );
  }

  private async pickContact(
    parsed: ParsedInbound,
    actor: AuthUser,
    index: number,
  ): Promise<void> {
    const session = await this.sessions.get(parsed.userId);
    const hit = session.payload.mgrContactHits?.[index];
    if (!hit) {
      await this.telegram.sendMessageToChat(
        parsed.chatId,
        "Список застарів. Натисніть «Клієнт» і пошукайте знову.",
      );
      return;
    }

    const clientChatId = await this.resolveClientTelegramChatId(hit.id, hit.id);
    const orders = await this.listOrdersForContact(hit.id, actor);
    if (orders.length === 0) {
      await this.sessions.set(parsed.userId, "idle", {
        mgrContactId: hit.id,
        mgrClientChatId: clientChatId,
      });
      await this.telegram.sendMessageToChat(
        parsed.chatId,
        `У клієнта «${hit.label}» немає доступних замовлень.`,
      );
      return;
    }

    const mgrOrderHits = orders.map((o) => ({
      id: o.id,
      label: `№${o.orderNumber} · ${o.totalLabel}`,
    }));
    await this.sessions.set(parsed.userId, "idle", {
      mgrContactId: hit.id,
      mgrClientChatId: clientChatId,
      mgrOrderHits,
    });

    const rows: TelegramInlineButton[][] = mgrOrderHits.map((o, i) => [
      { text: o.label.slice(0, 64), callback_data: `mgr:o:${i}` },
    ]);
    const tgNote = clientChatId
      ? "Telegram клієнта підключено — можна надіслати PDF у його чат."
      : "Telegram клієнта немає — документи лише собі.";
    await this.telegram.sendMessageToChat(
      parsed.chatId,
      `${hit.label}\n${tgNote}\n\nОберіть замовлення:`,
      { inlineKeyboard: rows },
    );
  }

  private async pickOrder(
    parsed: ParsedInbound,
    actor: AuthUser,
    index: number,
  ): Promise<void> {
    void actor;
    const session = await this.sessions.get(parsed.userId);
    const hit = session.payload.mgrOrderHits?.[index];
    if (!hit) {
      await this.telegram.sendMessageToChat(
        parsed.chatId,
        "Список замовлень застарів. Почніть з кнопки «Клієнт».",
      );
      return;
    }
    const next: BotSessionPayload = {
      ...session.payload,
      mgrOrderId: hit.id,
    };
    await this.sessions.set(parsed.userId, "idle", next);
    const orderNumber = hit.label.replace(/^№/, "").split("·")[0]?.trim() ?? hit.label;
    await this.replyOrderDocMenu(
      parsed.chatId,
      orderNumber,
      Boolean(session.payload.mgrClientChatId),
    );
  }

  private async replyOrderDocMenu(
    chatId: string,
    orderNumber: string,
    hasClientTelegram: boolean,
  ): Promise<void> {
    const rows: TelegramInlineButton[][] = [
      [
        { text: "📄 Рахунок → мені", callback_data: "mgr:invme" },
        { text: "📄 РН → мені", callback_data: "mgr:wayme" },
      ],
    ];
    if (hasClientTelegram) {
      rows.push([
        { text: "📤 Рахунок → клієнту", callback_data: "mgr:invcl" },
        { text: "📤 РН → клієнту", callback_data: "mgr:waycl" },
      ]);
    }
    await this.telegram.sendMessageToChat(
      chatId,
      `Замовлення №${orderNumber} — куди надіслати PDF?`,
      { inlineKeyboard: rows },
    );
  }

  private async sendOrderDocument(
    parsed: ParsedInbound,
    orderId: string,
    kind: "inv" | "way",
    actor: AuthUser,
    dest: "me" | "client",
  ): Promise<void> {
    // Alert buttons may still sit in the staff group; never put PDFs / staff menus there.
    const managerChatId = await this.resolveManagerDmChatId(parsed, actor);
    if (!managerChatId) {
      await this.telegram.sendMessageToChat(
        parsed.chatId,
        "PDF у групу не надсилаю. Прив'яжіть Telegram у CRM (/link), щоб отримати документ у особисті.",
        { removeKeyboard: true },
      );
      return;
    }

    const staffMenu = this.replyKeyboardOpts(managerChatId, STAFF_MENU_KEYBOARD);
    await this.telegram.sendMessageToChat(managerChatId, "Готую PDF…");
    const docKind = kind === "inv" ? "invoice" : "waybill";
    const label = kind === "inv" ? "Рахунок" : "Видаткова накладна (РН)";

    const session = await this.sessions.get(parsed.userId);
    const sessionClientChatId = session.payload.mgrClientChatId ?? null;

    try {
      await this.orderTelegramDocuments.sendDocument(orderId, docKind, dest, actor, {
        managerChatId,
        clientChatId: dest === "client" ? sessionClientChatId : null,
      });
      if (dest === "client") {
        await this.telegram.sendMessageToChat(
          managerChatId,
          `✅ ${label} надіслано клієнту в Telegram.`,
          staffMenu,
        );
      } else {
        await this.telegram.sendMessageToChat(managerChatId, "✅ Готово.", staffMenu);
      }
    } catch (err) {
      if (dest === "client" && err instanceof BadRequestException) {
        await this.telegram.sendMessageToChat(
          managerChatId,
          "У клієнта немає прив'язаного Telegram. Надсилаю вам.",
        );
        await this.orderTelegramDocuments.sendDocument(orderId, docKind, "me", actor, {
          managerChatId,
        });
        await this.telegram.sendMessageToChat(managerChatId, "✅ Надіслано вам.", staffMenu);
        return;
      }
      throw err;
    }
  }

  private async searchContacts(
    query: string,
    actor: AuthUser,
  ): Promise<Array<{ id: string; label: string; hasTelegram: boolean }>> {
    const digits = getPhoneNormalizedDigits(query);
    const ownerFilter: Prisma.ContactWhereInput =
      actor.role === UserRole.MANAGER ? { ownerId: actor.id } : {};

    let where: Prisma.ContactWhereInput;
    if (digits && digits.length >= 6) {
      const candidates = getPhoneCandidatesForLookup(digits);
      where = {
        ...ownerFilter,
        OR: [
          ...candidates.map((c) => ({ phoneNormalized: { contains: c } })),
          ...candidates.map((c) => ({
            phones: { some: { phoneNormalized: { contains: c } } },
          })),
        ],
      };
    } else {
      const q = query.trim();
      where = {
        ...ownerFilter,
        OR: [
          { firstName: { contains: q, mode: "insensitive" } },
          { lastName: { contains: q, mode: "insensitive" } },
          { documentDisplayName: { contains: q, mode: "insensitive" } },
          { phone: { contains: q, mode: "insensitive" } },
        ],
      };
    }

    const rows = await this.prisma.contact.findMany({
      where,
      take: CONTACT_HIT_LIMIT,
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        phone: true,
        documentDisplayName: true,
        telegramAccounts: { select: { telegramChatId: true }, take: 1 },
      },
    });

    return rows.map((r) => {
      const name =
        r.documentDisplayName?.trim() ||
        [r.lastName, r.firstName].filter(Boolean).join(" ").trim() ||
        "Без імені";
      const phone = r.phone?.trim() ? ` · ${r.phone.trim()}` : "";
      return {
        id: r.id,
        label: `${name}${phone}`.slice(0, 60),
        hasTelegram: Boolean(r.telegramAccounts[0]?.telegramChatId),
      };
    });
  }

  private async listOrdersForContact(
    contactId: string,
    actor: AuthUser,
  ): Promise<Array<{ id: string; orderNumber: string; totalLabel: string }>> {
    const ownerFilter =
      actor.role === UserRole.MANAGER ? { ownerId: actor.id } : {};
    const rows = await this.prisma.order.findMany({
      where: {
        ...ownerFilter,
        OR: [{ contactId }, { clientId: contactId }],
      },
      take: ORDER_HIT_LIMIT,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        orderNumber: true,
        totalAmount: true,
        currency: true,
        createdAt: true,
      },
    });
    return rows.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      totalLabel: `${Math.round(o.totalAmount)} ${o.currency || "UAH"}`,
    }));
  }

  private async resolveClientTelegramChatId(
    contactId: string | null | undefined,
    clientId: string | null | undefined,
  ): Promise<string | null> {
    const ids = [...new Set([contactId, clientId].filter(Boolean))] as string[];
    if (ids.length === 0) return null;

    const account = await this.prisma.telegramAccount.findFirst({
      where: { contactId: { in: ids } },
      select: { telegramChatId: true },
    });
    if (account?.telegramChatId) return account.telegramChatId;

    const conversation = await this.prisma.conversation.findFirst({
      where: {
        contactId: { in: ids },
        telegramChatId: { not: null },
      },
      select: { telegramChatId: true },
      orderBy: { lastMessageAt: "desc" },
    });
    return conversation?.telegramChatId ?? null;
  }

  private async findOrderByNumber(
    query: string,
    actor: AuthUser,
  ): Promise<{
    id: string;
    orderNumber: string;
    contactId: string | null;
    clientId: string | null;
  } | null> {
    const raw = query.trim().replace(/^№\s*/u, "");
    if (!raw) return null;
    const ownerFilter =
      actor.role === UserRole.MANAGER ? { ownerId: actor.id } : {};
    const select = {
      id: true,
      orderNumber: true,
      contactId: true,
      clientId: true,
    } as const;
    const byExact = await this.prisma.order.findFirst({
      where: { orderNumber: raw, ...ownerFilter },
      select,
    });
    if (byExact) return byExact;
    return this.prisma.order.findFirst({
      where: { orderNumber: { equals: raw, mode: "insensitive" }, ...ownerFilter },
      select,
    });
  }

  private async findStaffUser(telegramUserId: string): Promise<AuthUser | null> {
    const user = await this.prisma.user.findFirst({
      where: {
        telegramUserId,
        isActive: true,
        role: { in: [UserRole.ADMIN, UserRole.LEAD, UserRole.MANAGER] },
      },
      select: { id: true, role: true, fullName: true, email: true },
    });
    return user ? this.toActor(user) : null;
  }

  async resolveCrmWebBase(): Promise<string | null> {
    try {
      const store = await this.settings.getStoreConfig();
      const fromStore = (store.crmPayPageUrl ?? "").trim().replace(/\/+$/, "");
      if (/^https:\/\//i.test(fromStore)) return fromStore;
    } catch {
      /* ignore */
    }
    const fromEnv = (process.env.CRM_WEB_URL ?? process.env.WEB_ORIGIN ?? "")
      .trim()
      .replace(/\/+$/, "");
    return /^https:\/\//i.test(fromEnv) ? fromEnv : null;
  }

  async inboxUrl(conversationId: string): Promise<string | null> {
    const base = await this.resolveCrmWebBase();
    if (!base) return null;
    return `${base}/inbox?channel=TELEGRAM&conversationId=${encodeURIComponent(conversationId)}`;
  }

  private toActor(user: {
    id: string;
    role: UserRole;
    fullName: string | null;
    email: string;
  }): AuthUser {
    return {
      id: user.id,
      role: user.role,
      email: user.email,
      fullName: user.fullName?.trim() || user.email,
    };
  }
}
