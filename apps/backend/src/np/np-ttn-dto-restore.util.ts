import type { CreateNpTtnDto } from "./dto/create-np-ttn.dto";

/**
 * ValidationPipe + `import type` on DTO can strip body fields (whitelist).
 * Restore financial fields from the raw request body when missing on the DTO.
 */
export function restoreNpFinancialFieldsFromRaw(
  dto: CreateNpTtnDto,
  raw: Record<string, unknown> | null | undefined,
): void {
  if (!raw || typeof raw !== "object") return;
  const dtoRec = dto as Record<string, unknown>;

  if (
    (!dto.payerType || typeof dto.payerType !== "string" || !dto.payerType.trim()) &&
    typeof raw.payerType === "string" &&
    raw.payerType.trim()
  ) {
    dtoRec.payerType = raw.payerType.trim();
  }

  if (
    (!dto.paymentMethod || typeof dto.paymentMethod !== "string" || !dto.paymentMethod.trim()) &&
    typeof raw.paymentMethod === "string" &&
    raw.paymentMethod.trim()
  ) {
    dtoRec.paymentMethod = raw.paymentMethod.trim();
  }

  const dtoCod =
    dto.afterpaymentOnGoodsCost != null && Number.isFinite(Number(dto.afterpaymentOnGoodsCost))
      ? Number(dto.afterpaymentOnGoodsCost)
      : null;
  const rawCod = raw.afterpaymentOnGoodsCost;
  if (
    (dtoCod == null || dtoCod <= 0) &&
    rawCod != null &&
    Number.isFinite(Number(rawCod)) &&
    Number(rawCod) > 0
  ) {
    dtoRec.afterpaymentOnGoodsCost = Number(rawCod);
  }
}
