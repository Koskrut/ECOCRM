import { ArgumentsHost, Catch, ExceptionFilter } from "@nestjs/common";
import type { Response } from "express";
import { MulterError } from "multer";
import {
  TASK_ATTACHMENT_TOO_LARGE,
  TASK_ATTACHMENT_TOO_MANY,
} from "./task-attachments.util";

@Catch(MulterError)
export class TaskAttachmentUploadFilter implements ExceptionFilter {
  catch(exception: MulterError, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const message =
      exception.code === "LIMIT_FILE_SIZE"
        ? TASK_ATTACHMENT_TOO_LARGE
        : exception.code === "LIMIT_FILE_COUNT" || exception.code === "LIMIT_UNEXPECTED_FILE"
          ? TASK_ATTACHMENT_TOO_MANY
          : "Upload failed";
    res.status(400).json({ statusCode: 400, message });
  }
}
