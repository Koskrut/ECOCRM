import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";

export type ContactCodeUpdate = {
  externalCode: string;
  force?: boolean;
};

@Injectable()
export class GoogleSheetContactCodeService {
  private readonly logger = new Logger(GoogleSheetContactCodeService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Write Contact.externalCode from 1C / Apps Script push.
   * Idempotent when the same code is re-posted. Rejects overwrite of a different code unless force=true.
   * Does not create contacts.
   */
  async updateContactExternalCode(
    contactId: string,
    data: ContactCodeUpdate,
  ): Promise<{ ok: true }> {
    const externalCode = data.externalCode?.trim() ?? "";
    if (!externalCode) {
      throw new BadRequestException("externalCode is required");
    }

    const contact = await this.prisma.contact.findUnique({
      where: { id: contactId },
      select: { id: true, externalCode: true },
    });
    if (!contact) {
      throw new NotFoundException("Contact not found");
    }

    const current = contact.externalCode?.trim() || null;
    if (current && current === externalCode) {
      return { ok: true };
    }

    if (current && current !== externalCode && !data.force) {
      this.logger.warn(
        `Google Sheet contact-code: refuse overwrite for ${contactId} (have="${current}", got="${externalCode}")`,
      );
      throw new ConflictException(
        "Contact already has a different externalCode; pass force=true to overwrite",
      );
    }

    await this.prisma.contact.update({
      where: { id: contactId },
      data: { externalCode },
    });

    return { ok: true };
  }
}
