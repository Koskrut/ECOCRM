/**
 * Inbound push from 1C / Google Apps Script → CRM (contact КОД 1С).
 *
 * POST /integrations/google-sheet/contact-code
 * Header: X-Webhook-Secret (= settings google_sheet.webhookSecretIn)
 *
 * Body:
 * {
 *   "contactId": "<Contact.id>",
 *   "externalCode": "<код 1С>",
 *   "force"?: boolean  // default false — do not overwrite a different existing code
 * }
 *
 * Sheet tab «contacts» columns: дата | contactId | название | область | ответственный | код 1С.
 * After 1C creates counterparty: set column 6, then POST here.
 * Re-posting the same externalCode is idempotent. Missing contact → 404 (never auto-create).
 */
export class ContactCodeWebhookDto {
  contactId!: string;
  externalCode!: string;
  force?: boolean;
}
