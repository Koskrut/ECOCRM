import { join, sep } from "path";

export const TASK_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const TASK_ATTACHMENT_MAX_FILES = 5;
export const TASK_ATTACHMENT_MAX_PER_TASK = 20;

export const TASK_ATTACHMENT_TOO_LARGE = "File exceeds 10 MB limit";
export const TASK_ATTACHMENT_UNSUPPORTED = "Unsupported file type";
export const TASK_ATTACHMENT_TOO_MANY = "Too many files";
export const TASK_ATTACHMENT_LIMIT = "Task attachment limit reached";
export const TASK_ATTACHMENT_EMPTY = "File is empty";

export const taskAttachmentPublicSelect = {
  id: true,
  taskId: true,
  commentId: true,
  fileName: true,
  mimeType: true,
  sizeBytes: true,
  createdAt: true,
  uploadedBy: { select: { id: true, fullName: true } },
} as const;

/** Keep in sync with the web file picker. */
const MIME_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "application/zip": ".zip",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.oasis.opendocument.text": ".odt",
  "application/vnd.oasis.opendocument.spreadsheet": ".ods",
};

const MIME_ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "application/x-zip-compressed": "application/zip",
  "application/x-zip": "application/zip",
  "application/csv": "text/csv",
  "text/comma-separated-values": "text/csv",
};

const EXT_MIME: Record<string, string> = {};
for (const [mime, ext] of Object.entries(MIME_EXT)) {
  EXT_MIME[ext.slice(1)] = mime;
}
EXT_MIME.jpeg = "image/jpeg";

export type IncomingAttachment = {
  buffer?: Buffer;
  originalname?: string;
  mimetype?: string;
  size?: number;
};

export type PreparedAttachment = {
  mime: string;
  ext: string;
  fileName: string;
  buffer: Buffer;
};

export type AttachmentInspectResult =
  | ({ ok: true } & PreparedAttachment)
  | { ok: false; message: string };

function normalizeMime(raw: string | undefined): string {
  return (raw ?? "").toLowerCase().split(";")[0].trim();
}

function extensionOf(name: string | undefined): string {
  const base = (name ?? "").split(/[/\\]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function sanitizeAttachmentFileName(original: string | undefined, ext: string): string {
  const base =
    (original ?? "")
      .split(/[/\\]/)
      .pop()
      ?.replace(/[\u0000-\u001f\u007f]/g, "")
      .trim() ?? "";
  const clipped = base.slice(0, 180);
  if (!clipped || clipped === "." || clipped === "..") return `file${ext}`;
  return clipped;
}

export function inspectTaskAttachment(file: IncomingAttachment): AttachmentInspectResult {
  const buffer = file.buffer;
  if (!buffer || buffer.length === 0) {
    return { ok: false, message: TASK_ATTACHMENT_EMPTY };
  }
  if (buffer.length > TASK_ATTACHMENT_MAX_BYTES) {
    return { ok: false, message: TASK_ATTACHMENT_TOO_LARGE };
  }

  const normalized = normalizeMime(file.mimetype);
  let mime = MIME_ALIASES[normalized] ?? normalized;
  if (!MIME_EXT[mime] && (mime === "" || mime === "application/octet-stream")) {
    const mapped = EXT_MIME[extensionOf(file.originalname)];
    if (mapped) mime = mapped;
  }
  const ext = MIME_EXT[mime];
  if (!ext) {
    return { ok: false, message: TASK_ATTACHMENT_UNSUPPORTED };
  }

  return {
    ok: true,
    mime,
    ext,
    fileName: sanitizeAttachmentFileName(file.originalname, ext),
    buffer,
  };
}

export function contentDisposition(fileName: string, mimeType: string): string {
  const inline = mimeType.startsWith("image/") || mimeType === "application/pdf";
  const kind = inline ? "inline" : "attachment";
  const cleaned = fileName.replace(/[\r\n"]/g, "").trim() || "file";
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, "_") || "file";
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`;
}

export function resolveAttachmentPath(baseDir: string, storageKey: string): string {
  const normalized = storageKey.replace(/^\/+/, "");
  if (!normalized || normalized.includes("..") || normalized.includes("\\")) {
    throw new Error("Invalid storage key");
  }
  const full = join(baseDir, normalized);
  const root = baseDir.endsWith(sep) ? baseDir : baseDir + sep;
  if (!full.startsWith(root)) {
    throw new Error("Invalid storage key");
  }
  return full;
}
