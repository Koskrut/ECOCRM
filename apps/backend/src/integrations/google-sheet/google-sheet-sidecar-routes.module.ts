import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { SettingsModule } from "../../settings/settings.module";
import {
  GoogleSheetSidecarContactsController,
  GoogleSheetSidecarOrdersController,
} from "./google-sheet-sidecar-routes.controller";
import { GoogleSheetSendContactService } from "./google-sheet-send-contact.service";
import { GoogleSheetSendOrderService } from "./google-sheet-send-order.service";

/**
 * Extra controllers for google-sheet worker only (see google-sheet-main.ts).
 * Keeps proxied `/orders|contacts/:id/send-to-sheet` working without duplicating
 * routes inside the monolithic AppModule.
 */
@Module({
  imports: [PrismaModule, SettingsModule],
  controllers: [GoogleSheetSidecarOrdersController, GoogleSheetSidecarContactsController],
  providers: [GoogleSheetSendOrderService, GoogleSheetSendContactService],
})
export class GoogleSheetSidecarRoutesModule {}
