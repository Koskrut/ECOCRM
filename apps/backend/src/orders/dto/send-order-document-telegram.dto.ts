import { IsIn, IsOptional, IsString } from "class-validator";

export class SendOrderDocumentTelegramDto {
  @IsIn(["invoice", "waybill"])
  kind!: "invoice" | "waybill";

  @IsIn(["me", "client"])
  dest!: "me" | "client";

  /** Print-only date for PDF header (YYYY-MM-DD). Does not update 1C fields on the order. */
  @IsOptional()
  @IsString()
  documentDate?: string | null;
}
