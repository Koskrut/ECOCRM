import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFiles,
  UseFilters,
  UseInterceptors,
} from "@nestjs/common";
import { FilesInterceptor } from "@nestjs/platform-express";
import type { TaskStatus } from "@prisma/client";
import type { Request, Response } from "express";
import type { AuthUser } from "../auth/auth.types";
import { TaskAttachmentUploadFilter } from "./task-attachments.filter";
import { TaskAttachmentsService } from "./task-attachments.service";
import {
  TASK_ATTACHMENT_MAX_BYTES,
  TASK_ATTACHMENT_MAX_FILES,
  type IncomingAttachment,
} from "./task-attachments.util";
import { TasksService } from "./tasks.service";

const attachmentUpload = FilesInterceptor("files", TASK_ATTACHMENT_MAX_FILES, {
  limits: { fileSize: TASK_ATTACHMENT_MAX_BYTES },
});

@Controller("tasks")
@UseFilters(TaskAttachmentUploadFilter)
export class TasksController {
  constructor(
    private readonly tasks: TasksService,
    private readonly attachments: TaskAttachmentsService,
  ) {}

  @Get()
  async list(
    @Query("assigneeId") assigneeId?: string,
    @Query("createdById") createdById?: string,
    @Query("delegated") delegated?: string,
    @Query("contactId") contactId?: string,
    @Query("companyId") companyId?: string,
    @Query("leadId") leadId?: string,
    @Query("orderId") orderId?: string,
    @Query("status") status?: string,
    @Query("dueFrom") dueFrom?: string,
    @Query("dueTo") dueTo?: string,
    @Query("attention") attention?: string,
    @Query("ids") ids?: string,
    @Query("q") q?: string,
    @Query("sortBy") sortBy?: string,
    @Query("sortDir") sortDir?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
    @Req() req?: Request & { user?: AuthUser },
  ) {
    const statusParsed =
      status != null && status !== ""
        ? (status.includes(",") ? status.split(",") : status) as TaskStatus | TaskStatus[]
        : undefined;
    const sortByValid =
      sortBy === "priority" || sortBy === "dueAt" || sortBy === "createdAt" || sortBy === "updatedAt"
        ? sortBy
        : undefined;
    const sortDirValid = sortDir === "asc" || sortDir === "desc" ? sortDir : undefined;
    return this.tasks.list(
      {
        assigneeId: assigneeId ?? undefined,
        createdById: createdById ?? undefined,
        delegated: delegated === "1" || delegated === "true",
        contactId: contactId ?? undefined,
        companyId: companyId ?? undefined,
        leadId: leadId ?? undefined,
        orderId: orderId ?? undefined,
        status: statusParsed,
        dueFrom: dueFrom ?? undefined,
        dueTo: dueTo ?? undefined,
        attention: attention === "overdue" ? "overdue" : undefined,
        ids: ids ?? undefined,
        q: q ?? undefined,
        sortBy: sortByValid,
        sortDir: sortDirValid,
        page: page != null ? Number(page) : undefined,
        pageSize: pageSize != null ? Number(pageSize) : undefined,
      },
      req?.user,
    );
  }

  @Post()
  async create(
    @Body() body: Record<string, unknown>,
    @Req() req: Request & { user?: AuthUser },
  ) {
    if (!req.user) {
      throw new BadRequestException("User is required");
    }
    const dueAt = body.dueAt != null ? String(body.dueAt) : undefined;
    return this.tasks.create(
      {
        title: String(body.title ?? ""),
        body: body.body != null ? String(body.body) : undefined,
        dueAt: dueAt && dueAt !== "" ? dueAt : undefined,
        contactId: body.contactId != null ? (body.contactId as string) : undefined,
        companyId: body.companyId != null ? (body.companyId as string) : undefined,
        leadId: body.leadId != null ? (body.leadId as string) : undefined,
        orderId: body.orderId != null ? (body.orderId as string) : undefined,
        assigneeId: body.assigneeId != null ? (body.assigneeId as string) : undefined,
        collaboratorIds: Array.isArray(body.collaboratorIds)
          ? (body.collaboratorIds as string[])
          : undefined,
      },
      req.user,
    );
  }

  @Get(":id")
  async getOne(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.tasks.getOne(id, req?.user);
  }

  @Patch(":id")
  async update(
    @Param("id") id: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request & { user?: AuthUser },
  ) {
    if (!req.user) {
      throw new BadRequestException("User is required");
    }
    const dueAt = body.dueAt !== undefined ? (body.dueAt != null ? String(body.dueAt) : null) : undefined;
    const nullableId = (key: string): string | null | undefined => {
      if (body[key] === undefined) return undefined;
      return body[key] != null && String(body[key]) !== "" ? String(body[key]) : null;
    };
    return this.tasks.update(
      id,
      {
        title: body.title !== undefined ? String(body.title) : undefined,
        body: body.body !== undefined ? (body.body != null ? String(body.body) : null) : undefined,
        dueAt,
        status: body.status !== undefined ? (body.status as TaskStatus) : undefined,
        assigneeId: nullableId("assigneeId"),
        collaboratorIds: Array.isArray(body.collaboratorIds)
          ? (body.collaboratorIds as string[])
          : undefined,
        contactId: nullableId("contactId"),
        companyId: nullableId("companyId"),
        leadId: nullableId("leadId"),
        orderId: nullableId("orderId"),
      },
      req.user,
    );
  }

  @Post(":id/complete")
  async complete(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.tasks.complete(id, req?.user);
  }

  @Post(":id/cancel")
  async cancel(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.tasks.cancel(id, req?.user);
  }

  @Get(":id/comments")
  async listComments(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.tasks.listComments(id, req?.user);
  }

  @Post(":id/comments")
  @UseInterceptors(attachmentUpload)
  async addComment(
    @Param("id") id: string,
    @Body() body: Record<string, unknown>,
    @UploadedFiles() files: IncomingAttachment[] | undefined,
    @Req() req: Request & { user?: AuthUser },
  ) {
    if (!req.user) {
      throw new BadRequestException("User is required");
    }
    const uploaded = files ?? [];
    if (uploaded.length > 0) {
      return this.attachments.addCommentWithFiles(id, String(body.body ?? ""), uploaded, req.user);
    }
    return this.tasks.addComment(id, String(body.body ?? ""), req.user);
  }

  @Get(":id/attachments")
  async listAttachments(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    return this.attachments.listForTask(id, req?.user);
  }

  @Post(":id/attachments")
  @UseInterceptors(attachmentUpload)
  async addAttachments(
    @Param("id") id: string,
    @UploadedFiles() files: IncomingAttachment[] | undefined,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.attachments.addToTask(id, files ?? [], req?.user);
  }

  @Get(":id/attachments/:attachmentId")
  async downloadAttachment(
    @Param("id") id: string,
    @Param("attachmentId") attachmentId: string,
    @Req() req: Request & { user?: AuthUser },
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.attachments.open(id, attachmentId, req?.user);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=3600");
    return new StreamableFile(file.stream, {
      type: file.mimeType,
      disposition: file.disposition,
      length: file.sizeBytes,
    });
  }
}
