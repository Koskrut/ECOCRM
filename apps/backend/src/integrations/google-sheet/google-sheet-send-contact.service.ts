import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { SettingsService } from "../../settings/settings.service";

/**
 * Payload sent to Google Apps Script (POST JSON) for contacts → 1C.
 *
 * Apps Script / 1C contract — sheet tab «contacts», column order exactly:
 * 1. дата (date)
 * 2. contactId
 * 3. название (name)
 * 4. область (region)
 * 5. ответственный (responsibleFullName)
 * 6. код 1С (externalCode) — empty from CRM; filled by 1C after counterparty create
 *
 * CRM append/upsert by contactId. Do not create a duplicate 1C counterparty for the same contactId.
 * After 1C creates the counterparty: write column 6, then POST back to CRM:
 *   POST /integrations/google-sheet/contact-code
 *   Header: X-Webhook-Secret (= google_sheet.webhookSecretIn)
 *   Body: { contactId, externalCode }
 *
 * Outbound uses the same webhookUrl as orders; discriminate by type: "contact".
 */
export type GoogleSheetContactPayload = {
  type: "contact";
  /** Column 1 — send moment (ISO). */
  date: string;
  /** Column 2 — CRM Contact.id */
  contactId: string;
  /** Column 3 — documentDisplayName, else "lastName firstName" */
  name: string;
  /** Column 4 — contact.region */
  region: string | null;
  /** Column 5 — contact.owner.fullName */
  responsibleFullName: string | null;
  /** Column 6 — always null from CRM; 1C fills after create */
  externalCode: null;
};

const SEND_CONTACT_INCLUDE = {
  owner: { select: { id: true, fullName: true } },
} as const;

function buildContactSheetName(contact: {
  documentDisplayName?: string | null;
  firstName: string;
  lastName: string;
}): string {
  const display = contact.documentDisplayName?.trim();
  if (display) return display;
  return `${contact.lastName} ${contact.firstName}`.trim();
}

@Injectable()
export class GoogleSheetSendContactService {
  private readonly logger = new Logger(GoogleSheetSendContactService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Build payload for Apps Script webhook (contacts tab, columns 1–6).
   */
  async buildPayload(contactId: string): Promise<GoogleSheetContactPayload | null> {
    const contact = await this.prisma.contact.findUnique({
      where: { id: contactId },
      include: SEND_CONTACT_INCLUDE,
    });
    if (!contact) return null;

    return {
      type: "contact",
      date: new Date().toISOString(),
      contactId: contact.id,
      name: buildContactSheetName(contact),
      region: contact.region ?? null,
      responsibleFullName: contact.owner?.fullName ?? null,
      externalCode: null,
    };
  }

  /**
   * Send contact payload to Google Sheet webhook.
   * Throws if webhookUrl is not configured or the remote call fails.
   */
  async sendContactToSheet(contactId: string): Promise<{ ok: true }> {
    const { webhookUrl, webhookSecretOut } = await this.settings.getGoogleSheetSecrets();
    if (!webhookUrl || !webhookUrl.trim()) {
      throw new BadRequestException("Google Sheet webhook URL не налаштовано");
    }

    const payload = await this.buildPayload(contactId);
    if (!payload) {
      throw new NotFoundException("Contact not found");
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (webhookSecretOut) {
      headers["X-Webhook-Secret"] = webhookSecretOut;
    }

    let res: Response;
    try {
      res = await fetch(webhookUrl.trim(), {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Google Sheet contact webhook network error for ${contactId}: ${message}`);
      throw new BadGatewayException("Не вдалося з’єднатися з Google Sheet webhook");
    }

    if (!res.ok) {
      const text = await res.text();
      this.logger.error(
        `Google Sheet contact webhook failed ${res.status} for contact ${contactId}: ${text}`,
      );
      throw new BadGatewayException(`Google Sheet webhook failed: ${res.status}`);
    }

    this.logger.log(`Sent contact ${contactId} to Google Sheet`);
    return { ok: true };
  }
}
