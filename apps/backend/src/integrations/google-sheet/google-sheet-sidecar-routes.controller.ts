import {
  Controller,
  ForbiddenException,
  NotFoundException,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import type { AuthUser } from "../../auth/auth.types";
import { UserRole } from "@prisma/client";
import { RequireModule } from "../../modules/gating/require-module.decorator";
import { ModuleIds } from "../../modules/module-ids";
import { PrismaService } from "../../prisma/prisma.service";
import { GoogleSheetSendContactService } from "./google-sheet-send-contact.service";
import { GoogleSheetSendOrderService } from "./google-sheet-send-order.service";

/**
 * Sidecar-only HTTP surface for proxied core paths (`GOOGLE_SHEET_UPSTREAM_URL`).
 * Imported from `google-sheet-main.ts`, not from in-process `GoogleSheetModule` in AppModule
 * (avoids duplicate Nest routes with OrdersController / ContactsController).
 */
@Controller("orders")
@RequireModule(ModuleIds.GoogleSheet)
export class GoogleSheetSidecarOrdersController {
  constructor(private readonly sendOrder: GoogleSheetSendOrderService) {}

  @Post(":id/send-to-sheet")
  async sendToSheet(@Param("id") id: string): Promise<{ ok: true }> {
    await this.sendOrder.sendOrderToSheet(id, { exportDate: new Date() });
    return { ok: true };
  }
}

@Controller("contacts")
@RequireModule(ModuleIds.GoogleSheet)
export class GoogleSheetSidecarContactsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sendContact: GoogleSheetSendContactService,
  ) {}

  @Post(":id/send-to-sheet")
  async sendToSheet(
    @Param("id") id: string,
    @Req() req: Request & { user?: AuthUser },
  ): Promise<{ ok: true }> {
    const contact = await this.prisma.contact.findUnique({
      where: { id },
      select: { id: true, ownerId: true },
    });
    if (!contact) {
      throw new NotFoundException("Contact not found");
    }
    const actor = req.user;
    if (
      actor?.role === UserRole.MANAGER &&
      contact.ownerId &&
      contact.ownerId !== actor.id
    ) {
      throw new ForbiddenException("You can only access contacts assigned to you");
    }
    await this.sendContact.sendContactToSheet(id);
    return { ok: true };
  }
}
