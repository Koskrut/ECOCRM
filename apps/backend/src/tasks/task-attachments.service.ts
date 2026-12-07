import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createReadStream, existsSync } from "fs";
import { mkdir, rename, unlink, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { randomUUID } from "crypto";
import type { ReadStream } from "fs";
import type { AuthUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { TasksService } from "./tasks.service";
import {
  TASK_ATTACHMENT_LIMIT,
  TASK_ATTACHMENT_MAX_FILES,
  TASK_ATTACHMENT_MAX_PER_TASK,
  TASK_ATTACHMENT_TOO_MANY,
  contentDisposition,
  inspectTaskAttachment,
  resolveAttachmentPath,
  taskAttachmentPublicSelect,
  type IncomingAttachment,
  type PreparedAttachment,
} from "./task-attachments.util";

@Injectable()
export class TaskAttachmentsService {
  private readonly baseDir: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tasks: TasksService,
  ) {
    this.baseDir =
      process.env.TASK_ATTACHMENTS_DIR?.trim() || join(process.cwd(), "data", "task-attachments");
  }

  async listForTask(taskId: string, actor: AuthUser | undefined) {
    await this.tasks.requireAccessibleTask(taskId, actor);
    const items = await this.prisma.taskAttachment.findMany({
      where: { taskId, commentId: null },
      orderBy: { createdAt: "asc" },
      select: taskAttachmentPublicSelect,
    });
    return { items };
  }

  async addToTask(taskId: string, files: IncomingAttachment[], actor: AuthUser | undefined) {
    if (!actor) throw new BadRequestException("User is required");
    const prepared = this.prepareAll(files);
    if (prepared.length === 0) {
      throw new BadRequestException("File is required");
    }
    await this.tasks.requireAccessibleTask(taskId, actor);
    await this.assertCapacity(taskId, prepared.length);
    const items = await this.persistPrepared(taskId, null, actor.id, prepared);
    return { items };
  }

  async addCommentWithFiles(
    taskId: string,
    body: string,
    files: IncomingAttachment[],
    actor: AuthUser | undefined,
  ) {
    if (!actor) throw new BadRequestException("User is required");
    const prepared = this.prepareAll(files);
    if (prepared.length === 0) {
      return this.tasks.addComment(taskId, body, actor);
    }
    await this.tasks.requireAccessibleTask(taskId, actor);
    await this.assertCapacity(taskId, prepared.length);
    const comment = await this.tasks.addComment(taskId, body, actor, { allowEmpty: true });
    try {
      const attachments = await this.persistPrepared(taskId, comment.id, actor.id, prepared);
      return { ...comment, attachments };
    } catch (error) {
      await this.prisma.taskComment.delete({ where: { id: comment.id } }).catch(() => undefined);
      throw error;
    }
  }

  async open(
    taskId: string,
    attachmentId: string,
    actor: AuthUser | undefined,
  ): Promise<{ stream: ReadStream; mimeType: string; disposition: string; sizeBytes: number }> {
    await this.tasks.requireAccessibleTask(taskId, actor);
    const row = await this.prisma.taskAttachment.findFirst({
      where: { id: attachmentId, taskId },
      select: { storageKey: true, mimeType: true, fileName: true, sizeBytes: true },
    });
    if (!row) throw new NotFoundException("File not found");
    const filePath = this.absolutePath(row.storageKey);
    if (!existsSync(filePath)) throw new NotFoundException("File not found");
    return {
      stream: createReadStream(filePath),
      mimeType: row.mimeType,
      disposition: contentDisposition(row.fileName, row.mimeType),
      sizeBytes: row.sizeBytes,
    };
  }

  private prepareAll(files: IncomingAttachment[]): PreparedAttachment[] {
    if (files.length > TASK_ATTACHMENT_MAX_FILES) {
      throw new BadRequestException(TASK_ATTACHMENT_TOO_MANY);
    }
    return files.map((file) => {
      const inspected = inspectTaskAttachment(file);
      if (!inspected.ok) throw new BadRequestException(inspected.message);
      return inspected;
    });
  }

  private async assertCapacity(taskId: string, incoming: number): Promise<void> {
    const existing = await this.prisma.taskAttachment.count({ where: { taskId } });
    if (existing + incoming > TASK_ATTACHMENT_MAX_PER_TASK) {
      throw new BadRequestException(TASK_ATTACHMENT_LIMIT);
    }
  }

  private absolutePath(storageKey: string): string {
    try {
      return resolveAttachmentPath(this.baseDir, storageKey);
    } catch {
      throw new BadRequestException("Invalid storage key");
    }
  }

  private async persistPrepared(
    taskId: string,
    commentId: string | null,
    uploadedById: string,
    prepared: PreparedAttachment[],
  ) {
    await mkdir(this.baseDir, { recursive: true });
    const created: { id: string; finalPath: string; tempPath: string }[] = [];
    let pendingTemp: string | null = null;
    try {
      const items = [];
      for (const file of prepared) {
        const storageKey = `${taskId}/${randomUUID()}${file.ext}`;
        const finalPath = this.absolutePath(storageKey);
        const tempPath = `${finalPath}.tmp`;
        await mkdir(dirname(finalPath), { recursive: true });
        pendingTemp = tempPath;
        await writeFile(tempPath, file.buffer);
        const row = await this.prisma.taskAttachment.create({
          data: {
            taskId,
            commentId,
            uploadedById,
            fileName: file.fileName,
            mimeType: file.mime,
            sizeBytes: file.buffer.length,
            storageKey,
          },
          select: taskAttachmentPublicSelect,
        });
        created.push({ id: row.id, finalPath, tempPath });
        await rename(tempPath, finalPath);
        pendingTemp = null;
        items.push(row);
      }
      return items;
    } catch (error) {
      if (pendingTemp) {
        await unlink(pendingTemp).catch(() => undefined);
      }
      for (const row of created) {
        await unlink(row.finalPath).catch(() => undefined);
        await unlink(row.tempPath).catch(() => undefined);
        await this.prisma.taskAttachment.delete({ where: { id: row.id } }).catch(() => undefined);
      }
      throw error;
    }
  }
}
