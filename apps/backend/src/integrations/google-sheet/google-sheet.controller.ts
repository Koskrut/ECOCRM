import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { Public } from "../../auth/public.decorator";
import type { OrderDocumentsUpdate } from "./google-sheet-order-documents.service";
import { GoogleSheetOrderDocumentsService } from "./google-sheet-order-documents.service";
import { GoogleSheetContactCodeService } from "./google-sheet-contact-code.service";
import { SettingsService } from "../../settings/settings.service";
import { RequireModule } from "../../modules/gating/require-module.decorator";
import { ModuleIds } from "../../modules/module-ids";

const WEBHOOK_SECRET_HEADER = "x-webhook-secret";

@Controller("integrations/google-sheet")
@RequireModule(ModuleIds.GoogleSheet)
export class GoogleSheetController {
  private readonly logger = new Logger(GoogleSheetController.name);

  constructor(
    private readonly orderDocumentsService: GoogleSheetOrderDocumentsService,
    private readonly contactCodeService: GoogleSheetContactCodeService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Incoming push: 1C/Apps Script sends document numbers and dates for an order.
   * Secured by X-Webhook-Secret matching google_sheet.webhookSecretIn.
   */
  @Public()
  @Post("order-documents")
  @HttpCode(HttpStatus.OK)
  async orderDocuments(
    @Headers(WEBHOOK_SECRET_HEADER) secret: string | undefined,
    @Body() body: { orderId: string; invoiceNumber?: string; invoiceDate?: string; waybillNumber?: string; waybillDate?: string },
  ): Promise<{ ok: true }> {
    await this.assertWebhookSecret(secret, "order-documents");

    const orderId = body?.orderId;
    if (!orderId || typeof orderId !== "string" || !orderId.trim()) {
      throw new BadRequestException("orderId is required");
    }

    const data: OrderDocumentsUpdate = {};
    if (body.invoiceNumber !== undefined) {
      data.invoiceNumber = String(body.invoiceNumber).trim();
    }
    if (body.invoiceDate !== undefined) {
      data.invoiceDate = String(body.invoiceDate).trim();
    }
    if (body.waybillNumber !== undefined) {
      data.waybillNumber = String(body.waybillNumber).trim();
    }
    if (body.waybillDate !== undefined) {
      data.waybillDate = String(body.waybillDate).trim();
    }

    return this.orderDocumentsService.updateOrderDocuments(orderId.trim(), data);
  }

  /**
   * Incoming push: 1C/Apps Script returns Contact.externalCode (КОД 1С) after creating counterparty.
   * Secured by X-Webhook-Secret matching google_sheet.webhookSecretIn.
   */
  @Public()
  @Post("contact-code")
  @HttpCode(HttpStatus.OK)
  async contactCode(
    @Headers(WEBHOOK_SECRET_HEADER) secret: string | undefined,
    @Body()
    body: {
      contactId: string;
      externalCode?: string;
      force?: boolean;
      error?: string;
      message?: string;
    },
  ): Promise<{ ok: true }> {
    await this.assertWebhookSecret(secret, "contact-code");

    const contactId = body?.contactId;
    if (!contactId || typeof contactId !== "string" || !contactId.trim()) {
      throw new BadRequestException("contactId is required");
    }

    if (body.error) {
      this.logger.warn(
        `Google Sheet contact-code error for ${contactId.trim()}: ${body.error}${
          body.message ? ` (${body.message})` : ""
        }`,
      );
      const code = body.externalCode != null ? String(body.externalCode).trim() : "";
      if (!code) {
        return { ok: true };
      }
    }

    const externalCode = body.externalCode != null ? String(body.externalCode).trim() : "";
    if (!externalCode) {
      throw new BadRequestException("externalCode is required");
    }

    return this.contactCodeService.updateContactExternalCode(contactId.trim(), {
      externalCode,
      force: body.force === true,
    });
  }

  private async assertWebhookSecret(
    secret: string | undefined,
    route: string,
  ): Promise<void> {
    const { webhookSecretIn } = await this.settings.getGoogleSheetSecrets();
    if (webhookSecretIn && secret !== webhookSecretIn) {
      this.logger.warn(`Google Sheet ${route} webhook: invalid or missing secret`);
      throw new UnauthorizedException("Invalid webhook secret");
    }
  }
}
