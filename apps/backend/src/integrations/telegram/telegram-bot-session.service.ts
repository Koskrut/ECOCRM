import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import type { BotSessionState } from "./telegram-client.constants";

export type BotSessionPayload = {
  catalogPage?: number;
  catalogSearch?: string;
  /** SKU prefix of the open catalog system, e.g. "01". */
  catalogGroup?: string;
  /** category_name open in the catalog tree. */
  catalogCategory?: string;
  /** subcategory_name open under catalogCategory. */
  catalogSubcategory?: string;
  /** catalogCategory is itself a subcategory with no parent category. */
  catalogCategoryOnlySub?: boolean;
  /** Categories of the open system, so a button index stays valid. */
  catalogBranches?: Array<{ name: string; subcategoryOnly?: boolean; children: string[] }>;
  /** Subcategories of the open category. */
  catalogSubHits?: string[];
  productId?: string;
  ordersPage?: number;
  /** New-client onboarding (no CRM contact yet). */
  onboardingFirstName?: string;
  onboardingLastName?: string;
  /** CRM Contact.clientType: "Врач" | "Техник". */
  onboardingClientType?: string;
  /** Gap-fill for an existing CRM contact missing role/region. */
  onboardingContactId?: string;
  /**
   * Phone was new: a draft contact exists, but name/role/region are not finished.
   * Commerce stays closed until onboarding completes. Distinct from gap-fill.
   */
  onboardingDraft?: boolean;
  /**
   * First /start already showed «Натисніть Старт». Android often sends /start
   * again when the user taps 🏠 Старт — the next /start must ask for the phone.
   */
  startOffered?: boolean;
  /** Checkout draft */
  region?: string;
  deliveryMethod?: "PICKUP" | "NOVA_POSHTA";
  paymentMethod?: string;
  paymentType?: string;
  profileId?: string;
  deliveryType?: "WAREHOUSE" | "POSTOMAT" | "ADDRESS";
  cityRef?: string;
  cityName?: string;
  warehouseRef?: string;
  warehouseName?: string;
  streetRef?: string;
  streetName?: string;
  building?: string;
  flat?: string;
  comment?: string;
  /** Cash on delivery (Nova Poshta), not CRM credit terms. */
  cod?: boolean;
  /** Short-lived search result lists for callback indices */
  cityHits?: Array<{ ref: string; name: string }>;
  warehouseHits?: Array<{ ref: string; name: string }>;
  streetHits?: Array<{ ref: string; name: string }>;
  catalogHits?: Array<{ id: string; name: string }>;
  /** Manager document wizard hits (callback indices). */
  mgrContactHits?: Array<{ id: string; label: string; hasTelegram: boolean }>;
  mgrOrderHits?: Array<{ id: string; label: string }>;
  mgrContactId?: string;
  mgrOrderId?: string;
  /** Client Telegram chat for «надіслати клієнту». */
  mgrClientChatId?: string | null;
  /** Linked CRM staff temporarily using the client shop on the same bot. */
  staffShopMode?: boolean;
  /** Manager packing wizard: kit search hits (callback indices). */
  mgrPackHits?: Array<{ id: string; label: string; sku: string }>;
  /** Selected kit product id for qty step. */
  mgrPackKitId?: string;
  /** Selected kit label for confirm messages. */
  mgrPackKitLabel?: string;
  /** One-shot `/pack … qty` when several kits matched — apply after kit pick. */
  mgrPackPendingQty?: number;
};

@Injectable()
export class TelegramBotSessionService {
  constructor(private readonly prisma: PrismaService) {}

  async get(telegramUserId: string): Promise<{
    state: BotSessionState;
    payload: BotSessionPayload;
  }> {
    const row = await this.prisma.telegramBotSession.findUnique({
      where: { telegramUserId },
    });
    return {
      state: (row?.state as BotSessionState) || "idle",
      payload: (row?.payload as BotSessionPayload) ?? {},
    };
  }

  async set(
    telegramUserId: string,
    state: BotSessionState,
    payload: BotSessionPayload = {},
  ): Promise<void> {
    // Client FSM often replaces the whole payload (`set(..., {})`); keep staff shop
    // mode unless the caller explicitly clears it (`staffShopMode: false`).
    let nextPayload = payload;
    if (!Object.prototype.hasOwnProperty.call(payload, "staffShopMode")) {
      const current = await this.get(telegramUserId);
      if (current.payload.staffShopMode) {
        nextPayload = { ...payload, staffShopMode: true };
      }
    } else if (payload.staffShopMode === false) {
      const { staffShopMode: _drop, ...rest } = payload;
      nextPayload = rest;
    }

    await this.prisma.telegramBotSession.upsert({
      where: { telegramUserId },
      create: {
        telegramUserId,
        state,
        payload: nextPayload as Prisma.InputJsonValue,
      },
      update: {
        state,
        payload: nextPayload as Prisma.InputJsonValue,
      },
    });
  }

  async patchPayload(
    telegramUserId: string,
    state: BotSessionState,
    patch: Partial<BotSessionPayload>,
  ): Promise<BotSessionPayload> {
    const current = await this.get(telegramUserId);
    const next = { ...current.payload, ...patch };
    await this.set(telegramUserId, state, next);
    return next;
  }

  async resetIdle(telegramUserId: string): Promise<void> {
    // Keep staff shop mode across client catalog/cart resets until «Меню» clears it.
    const current = await this.get(telegramUserId);
    await this.set(
      telegramUserId,
      "idle",
      current.payload.staffShopMode ? { staffShopMode: true } : {},
    );
  }
}
