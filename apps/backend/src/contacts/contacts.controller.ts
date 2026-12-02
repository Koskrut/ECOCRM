// apps/backend/src/contacts/contacts.controller.ts
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import type { AuthUser } from "../auth/auth.types";
import { IntegrationPortsService } from "../integration-ports/integration-ports.service";
import { ModuleIds } from "../modules/module-ids";
import { RequireModule } from "../modules/gating/require-module.decorator";
import { ContactsService } from "./contacts.service";
import type {
  ContactCardAnalyticsRange,
  ContactCardAnalyticsScope,
} from "./contact-card-summary.types";
import { ContactsWorkQueueService } from "./contacts-work-queue.service";
import { GetWorkQueueDto } from "./dto/get-work-queue.dto";
import { GetWorkQueueSummaryDto } from "./dto/get-work-queue-summary.dto";
import { UpdateContactNextActionDto } from "./dto/update-contact-next-action.dto";
import { UpdateContactStageDto } from "./dto/update-contact-stage.dto";

function parseNullableNumber(value: unknown): number | null {
  if (value == null) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseQueryList(value?: string | string[]): string[] {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : [value];
  return [...new Set(raw.map((v) => v.trim()).filter(Boolean))];
}

@Controller("contacts")
export class ContactsController {
  constructor(
    private readonly contactsService: ContactsService,
    private readonly contactsWorkQueue: ContactsWorkQueueService,
    private readonly integrations: IntegrationPortsService,
  ) {}

  // CREATE
  @Post()
  async create(@Body() body: Record<string, unknown>, @Req() req: Request & { user?: AuthUser }) {
    return this.contactsService.create(
      {
        companyId: (body.companyId as string) ?? null,
        firstName: String(body.firstName ?? ""),
        lastName: String(body.lastName ?? ""),
        middleName: body.middleName != null ? String(body.middleName) : null,
        phone: String(body.phone ?? ""),
        email: (body.email as string) ?? null,
        position: (body.position as string) ?? null,
        address: body.address !== undefined ? (body.address != null ? String(body.address) : null) : undefined,
        lat: body.lat !== undefined ? parseNullableNumber(body.lat) : undefined,
        lng: body.lng !== undefined ? parseNullableNumber(body.lng) : undefined,
        googlePlaceId:
          body.googlePlaceId !== undefined
            ? body.googlePlaceId != null
              ? String(body.googlePlaceId)
              : null
            : undefined,
        ownerId: body.ownerId !== undefined ? (body.ownerId != null ? String(body.ownerId) : null) : undefined,
        isPrimary: Boolean(body.isPrimary ?? false),
        externalCode: body.externalCode !== undefined ? (body.externalCode != null ? String(body.externalCode) : null) : undefined,
        documentDisplayName:
          body.documentDisplayName !== undefined
            ? body.documentDisplayName != null
              ? String(body.documentDisplayName)
              : null
            : undefined,
        region: body.region !== undefined ? (body.region != null ? String(body.region) : null) : undefined,
        addressInfo: body.addressInfo !== undefined ? (body.addressInfo != null ? String(body.addressInfo) : null) : undefined,
        city: body.city !== undefined ? (body.city != null ? String(body.city) : null) : undefined,
        clientType: body.clientType !== undefined ? (body.clientType != null ? String(body.clientType) : null) : undefined,
        status: body.status !== undefined ? (body.status != null ? String(body.status) : null) : undefined,
      },
      req.user,
    );
  }

  // LIST
  @Get()
  async list(
    @Req() req: Request & { user?: AuthUser },
    @Query("companyId") companyId?: string,
    @Query("ownerId") ownerId?: string,
    @Query("hasPhone") hasPhone?: string,
    @Query("hasEmail") hasEmail?: string,
    @Query("hasCallToday") hasCallToday?: string,
    @Query("hasMissedCall") hasMissedCall?: string,
    @Query("region") region?: string | string[],
    @Query("city") city?: string | string[],
    @Query("clientType") clientType?: string,
    @Query("status") status?: string,
    @Query("sortBy") sortBy?: string,
    @Query("sortDir") sortDir?: string,
    @Query("q") q?: string,
    @Query("cf") cf?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.contactsService.list(
      {
        companyId,
        ownerId,
        hasPhone: hasPhone === "yes" ? true : hasPhone === "no" ? false : undefined,
        hasEmail: hasEmail === "yes" ? true : hasEmail === "no" ? false : undefined,
        hasCallToday: hasCallToday === "yes" ? true : hasCallToday === "no" ? false : undefined,
        hasMissedCall: hasMissedCall === "yes" ? true : hasMissedCall === "no" ? false : undefined,
        regions: parseQueryList(region),
        cities: parseQueryList(city),
        clientType: clientType?.trim() || undefined,
        status: status?.trim() || undefined,
        sortBy: sortBy?.trim() || undefined,
        sortDir: sortDir === "asc" ? "asc" : sortDir === "desc" ? "desc" : undefined,
        q,
        cf,
        page: page ? Number(page) : undefined,
        pageSize: pageSize ? Number(pageSize) : undefined,
      },
      req.user,
    );
  }

  @Get("work-queue")
  async getWorkQueue(
    @Query() query: GetWorkQueueDto,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsWorkQueue.getWorkQueue(query, req.user);
  }

  @Get("work-queue/summary")
  async getWorkQueueSummary(
    @Query() query: GetWorkQueueSummaryDto,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsWorkQueue.getWorkQueueSummary(query, req.user);
  }

  @Get(":id/phones")
  async listPhones(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    const contact = await this.contactsService.getById(id, req.user);
    const c = contact as {
      phone: string;
      phoneNormalized?: string | null;
      phones?: { id: string; phone: string; phoneNormalized: string; label: string | null }[];
    };
    return {
      primary: { phone: c.phone, phoneNormalized: c.phoneNormalized ?? null },
      additional: c.phones ?? [],
    };
  }

  @Post(":id/phones")
  async addPhone(
    @Param("id") id: string,
    @Body() body: { phone: string; label?: string },
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.addPhone(
      id,
      { phone: String(body.phone ?? ""), label: body.label ?? null },
      req.user,
    );
  }

  @Delete(":id/phones/:phoneId")
  async deletePhone(
    @Param("id") id: string,
    @Param("phoneId") phoneId: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.deletePhone(id, phoneId, req.user);
  }

  @Post(":id/phones/:phoneId/set-primary")
  async setPrimaryPhone(
    @Param("id") id: string,
    @Param("phoneId") phoneId: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.setPrimaryPhone(id, phoneId, req.user);
  }

  @Get(":id/addresses")
  async listAddresses(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.contactsService.listAddresses(id, req.user);
  }

  @Post(":id/addresses")
  async createAddress(
    @Param("id") id: string,
    @Body()
    body: {
      label?: string;
      city?: string;
      addressText: string;
      lat?: number | null;
      lng?: number | null;
      googlePlaceId?: string | null;
      isDefault?: boolean;
    },
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.createAddress(
      id,
      {
        label: body.label ?? null,
        city: body.city ?? null,
        addressText: String(body.addressText ?? ""),
        lat: body.lat ?? null,
        lng: body.lng ?? null,
        googlePlaceId: body.googlePlaceId ?? null,
        isDefault: body.isDefault,
      },
      req.user,
    );
  }

  @Patch(":id/addresses/:addressId")
  async updateAddress(
    @Param("id") id: string,
    @Param("addressId") addressId: string,
    @Body()
    body: {
      label?: string | null;
      city?: string | null;
      addressText?: string;
      lat?: number | null;
      lng?: number | null;
      googlePlaceId?: string | null;
    },
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.updateAddress(id, addressId, body, req.user);
  }

  @Delete(":id/addresses/:addressId")
  async deleteAddress(
    @Param("id") id: string,
    @Param("addressId") addressId: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.deleteAddress(id, addressId, req.user);
  }

  @Post(":id/addresses/:addressId/set-default")
  async setDefaultAddress(
    @Param("id") id: string,
    @Param("addressId") addressId: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.setDefaultAddress(id, addressId, req.user);
  }

  @Get(":id/shipping-profiles")
  async listShippingProfiles(
    @Param("id") id: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.listShippingProfiles(id, req.user);
  }

  @Post(":id/shipping-profiles/from-bitrix")
  async createShippingProfileFromBitrix(
    @Param("id") id: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.createShippingProfileFromBitrix(id, req.user);
  }

  @Post(":id/shipping-profiles")
  async createShippingProfile(
    @Param("id") id: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.createShippingProfile(id, body, req.user);
  }

  @Patch(":id/shipping-profiles/:profileId")
  async updateShippingProfile(
    @Param("id") id: string,
    @Param("profileId") profileId: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.updateShippingProfile(id, profileId, body, req.user);
  }

  @Delete(":id/shipping-profiles/:profileId")
  async deleteShippingProfile(
    @Param("id") id: string,
    @Param("profileId") profileId: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.deleteShippingProfile(id, profileId, req.user);
  }

  @Get(":id")
  async getOne(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.contactsService.getById(id, req.user);
  }

  @Get(":id/card")
  async getCard(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.contactsService.getCardSummary(id, req.user);
  }

  @Get(":id/telegram-accounts")
  async listTelegramAccounts(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.contactsService.listLinkedTelegramAccounts(id, req.user);
  }

  @Delete(":id/telegram-accounts/:accountId")
  async unlinkTelegramAccount(
    @Param("id") id: string,
    @Param("accountId") accountId: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.unlinkTelegramAccount(id, accountId, req.user);
  }

  @Get(":id/orders-movement")
  async getOrdersMovement(
    @Param("id") id: string,
    @Query("page") pageRaw: string | undefined,
    @Query("pageSize") pageSizeRaw: string | undefined,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.getOrdersMovement(
      id,
      {
        page: pageRaw != null ? Number(pageRaw) : undefined,
        pageSize: pageSizeRaw != null ? Number(pageSizeRaw) : undefined,
      },
      req.user,
    );
  }

  @Get(":id/card/analytics")
  async getCardAnalytics(
    @Param("id") id: string,
    @Query("range") rangeRaw: string | undefined,
    @Query("scope") scopeRaw: string | undefined,
    @Req() req: Request & { user?: AuthUser },
  ) {
    const range: ContactCardAnalyticsRange =
      rangeRaw === "90d" || rangeRaw === "365d" ? rangeRaw : "30d";
    const scope: ContactCardAnalyticsScope = scopeRaw === "company" ? "company" : "contact";
    return this.contactsService.getCardAnalytics(id, { range, scope }, req.user);
  }

  @Get(":id/insights")
  async getInsights(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.contactsWorkQueue.getInsights(id, req.user);
  }

  @Post(":id/reset-store-password")
  async resetStorePassword(
    @Param("id") id: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.resetStorePassword(id, req.user);
  }

  /**
   * Manual push of contact to Google Sheet tab «contacts» (1C counterparty create).
   * Same edit access as PATCH contact + Google Sheet module required.
   */
  @Post(":id/send-to-sheet")
  @RequireModule(ModuleIds.GoogleSheet)
  async sendToSheet(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    await this.contactsService.getById(id, req.user);
    await this.integrations.sendContactToSheet(id);
    return { ok: true };
  }

  @Patch(":id/next-action")
  async updateNextAction(
    @Param("id") id: string,
    @Body() body: UpdateContactNextActionDto,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.updateNextAction(
      id,
      {
        nextActionType:
          body.nextActionType !== undefined
            ? body.nextActionType ?? null
            : undefined,
        nextActionAt:
          body.nextActionAt !== undefined
            ? body.nextActionAt != null
              ? String(body.nextActionAt)
              : null
            : undefined,
        nextActionNote:
          body.nextActionNote !== undefined
            ? body.nextActionNote != null
              ? String(body.nextActionNote)
              : null
            : undefined,
      },
      req.user,
    );
  }

  @Patch(":id/stage")
  async updateStage(
    @Param("id") id: string,
    @Body() body: UpdateContactStageDto,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.updateStage(
      id,
      {
        clientStage:
          body.clientStage !== undefined
            ? body.clientStage ?? null
            : undefined,
      },
      req.user,
    );
  }

  @Patch(":id")
  async update(
    @Param("id") id: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.contactsService.update(
      id,
      {
        companyId: body.companyId !== undefined ? (body.companyId != null ? String(body.companyId) : null) : undefined,
        firstName: body.firstName != null ? String(body.firstName) : undefined,
        lastName: body.lastName != null ? String(body.lastName) : undefined,
        middleName: body.middleName !== undefined ? (body.middleName != null ? String(body.middleName) : null) : undefined,
        phone: body.phone != null ? String(body.phone) : undefined,
        email: body.email !== undefined ? (body.email != null ? String(body.email) : null) : undefined,
        position: body.position !== undefined ? (body.position != null ? String(body.position) : null) : undefined,
        address: body.address !== undefined ? (body.address != null ? String(body.address) : null) : undefined,
        lat: body.lat !== undefined ? parseNullableNumber(body.lat) : undefined,
        lng: body.lng !== undefined ? parseNullableNumber(body.lng) : undefined,
        googlePlaceId:
          body.googlePlaceId !== undefined
            ? body.googlePlaceId != null
              ? String(body.googlePlaceId)
              : null
            : undefined,
        ownerId: body.ownerId !== undefined ? (body.ownerId != null ? String(body.ownerId) : null) : undefined,
        isPrimary: body.isPrimary != null ? Boolean(body.isPrimary) : undefined,
        externalCode: body.externalCode !== undefined ? (body.externalCode != null ? String(body.externalCode) : null) : undefined,
        documentDisplayName:
          body.documentDisplayName !== undefined
            ? body.documentDisplayName != null
              ? String(body.documentDisplayName)
              : null
            : undefined,
        region: body.region !== undefined ? (body.region != null ? String(body.region) : null) : undefined,
        addressInfo: body.addressInfo !== undefined ? (body.addressInfo != null ? String(body.addressInfo) : null) : undefined,
        city: body.city !== undefined ? (body.city != null ? String(body.city) : null) : undefined,
        clientType: body.clientType !== undefined ? (body.clientType != null ? String(body.clientType) : null) : undefined,
        status: body.status !== undefined ? (body.status != null ? String(body.status) : null) : undefined,
        marketingCallOptOut:
          body.marketingCallOptOut !== undefined ? Boolean(body.marketingCallOptOut) : undefined,
        marketingAdsOptOut:
          body.marketingAdsOptOut !== undefined ? Boolean(body.marketingAdsOptOut) : undefined,
      },
      req.user,
    );
  }

  // DELETE
  @Delete(":id")
  async delete(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.contactsService.delete(id, req.user);
  }
}
