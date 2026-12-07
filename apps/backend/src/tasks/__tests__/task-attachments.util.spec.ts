import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  TASK_ATTACHMENT_EMPTY,
  TASK_ATTACHMENT_TOO_LARGE,
  TASK_ATTACHMENT_UNSUPPORTED,
  contentDisposition,
  inspectTaskAttachment,
  resolveAttachmentPath,
  sanitizeAttachmentFileName,
} from "../task-attachments.util";

describe("task attachment files", () => {
  it("accepts a pdf and keeps a safe display name", () => {
    const result = inspectTaskAttachment({
      buffer: Buffer.from("%PDF-1.4"),
      mimetype: "application/pdf",
      originalname: "../../etc/passwd.pdf",
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.mime, "application/pdf");
    assert.equal(result.ext, ".pdf");
    assert.equal(result.fileName, "passwd.pdf");
  });

  it("maps an octet-stream docx by extension", () => {
    const result = inspectTaskAttachment({
      buffer: Buffer.from("PK"),
      mimetype: "application/octet-stream",
      originalname: "brief.docx",
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.mime, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    assert.equal(result.ext, ".docx");
    assert.equal(result.fileName, "brief.docx");
  });

  it("rejects svg, executables, empty files, and files over 10 MB", () => {
    const svg = inspectTaskAttachment({
      buffer: Buffer.from("<svg></svg>"),
      mimetype: "image/svg+xml",
      originalname: "pic.svg",
    });
    assert.equal(svg.ok, false);
    if (!svg.ok) assert.equal(svg.message, TASK_ATTACHMENT_UNSUPPORTED);

    const exe = inspectTaskAttachment({
      buffer: Buffer.from("MZ"),
      mimetype: "application/octet-stream",
      originalname: "run.exe",
    });
    assert.equal(exe.ok, false);
    if (!exe.ok) assert.equal(exe.message, TASK_ATTACHMENT_UNSUPPORTED);

    const empty = inspectTaskAttachment({ buffer: Buffer.alloc(0), mimetype: "application/pdf" });
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.message, TASK_ATTACHMENT_EMPTY);

    const huge = inspectTaskAttachment({
      buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
      mimetype: "application/pdf",
      originalname: "big.pdf",
    });
    assert.equal(huge.ok, false);
    if (!huge.ok) assert.equal(huge.message, TASK_ATTACHMENT_TOO_LARGE);
  });

  it("falls back when the original name is empty or unsafe", () => {
    assert.equal(sanitizeAttachmentFileName("../..", ".png"), "file.png");
    assert.equal(sanitizeAttachmentFileName(undefined, ".txt"), "file.txt");
  });

  it("builds a download header that keeps unicode names and strips quotes", () => {
    const header = contentDisposition('звіт "1".pdf', "application/pdf");
    assert.match(header, /^inline; filename="____ 1.pdf"/);
    assert.match(header, /filename\*=UTF-8''%D0%B7%D0%B2%D1%96%D1%82%201\.pdf/);
    assert.equal(header.includes('"1"'), false);
    const download = contentDisposition("notes.txt", "text/plain");
    assert.match(download, /^attachment; filename="notes.txt"/);
  });

  it("refuses a storage key that leaves the attachments directory", () => {
    const root = join("/data", "task-attachments");
    assert.throws(() => resolveAttachmentPath(root, "../secret"));
    assert.equal(resolveAttachmentPath(root, "task/file.pdf"), join(root, "task", "file.pdf"));
  });
});
