import { Module } from "@nestjs/common";
import { NotificationsModule } from "../notifications/notifications.module";
import { PrismaModule } from "../prisma/prisma.module";
import { WorkflowsModule } from "../workflows/workflows.module";
import { TaskAttachmentsService } from "./task-attachments.service";
import { TasksController } from "./tasks.controller";
import { TasksService } from "./tasks.service";

@Module({
  imports: [PrismaModule, WorkflowsModule, NotificationsModule],
  controllers: [TasksController],
  providers: [TasksService, TaskAttachmentsService],
  exports: [TasksService],
})
export class TasksModule {}
