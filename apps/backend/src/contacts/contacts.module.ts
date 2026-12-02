import { Module, forwardRef } from "@nestjs/common";
import { ContactsController } from "./contacts.controller";
import { ContactsService } from "./contacts.service";
import { CustomFieldsModule } from "../custom-fields/custom-fields.module";
import { IntegrationPortsModule } from "../integration-ports/integration-ports.module";
import { PrismaModule } from "../prisma/prisma.module";
import { SettingsModule } from "../settings/settings.module";
import { WorkflowsModule } from "../workflows/workflows.module";
import { ContactsInsightsService } from "./contacts-insights.service";
import { ContactsPriorityService } from "./contacts-priority.service";
import { ContactsWorkQueueService } from "./contacts-work-queue.service";

@Module({
  imports: [
    PrismaModule,
    WorkflowsModule,
    CustomFieldsModule,
    SettingsModule,
    IntegrationPortsModule,
    forwardRef(() => require("../integrations/office-tools/office-tools.module").OfficeToolsModule),
  ],
  controllers: [ContactsController],
  providers: [
    ContactsService,
    ContactsInsightsService,
    ContactsPriorityService,
    ContactsWorkQueueService,
  ],
  exports: [ContactsService, ContactsInsightsService, ContactsWorkQueueService],
})
export class ContactsModule {}
