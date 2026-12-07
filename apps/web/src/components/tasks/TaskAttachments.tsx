"use client";

import { useCallback, useEffect, useState } from "react";
import { interpolate } from "@/lib/task-labels";
import {
  TASK_ATTACHMENT_MAX_BYTES,
  TASK_ATTACHMENT_MAX_FILES,
  tasksApi,
  type TaskAttachment,
} from "@/lib/api/resources/tasks";
import { strings } from "@/locales";

const t = strings.tasks;

const ACCEPT =
  ".jpg,.jpeg,.png,.webp,.gif,.heic,.heif,.pdf,.txt,.csv,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods";

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function extensionLabel(fileName: string): string {
  const ext = fileName.split(".").pop()?.slice(0, 4).toUpperCase();
  return ext && ext !== fileName.toUpperCase() ? ext : "FILE";
}

function isPreviewableImage(mime: string): boolean {
  return mime === "image/jpeg" || mime === "image/png" || mime === "image/webp" || mime === "image/gif";
}

export function attachmentErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : fallback;
  if (/10 MB|file too large/i.test(raw)) return t.attachments.tooLargeGeneric;
  if (/Unsupported file type/i.test(raw)) return t.attachments.unsupported;
  if (/Too many files/i.test(raw)) return t.attachments.tooMany;
  if (/attachment limit/i.test(raw)) return t.attachments.limitReached;
  return raw || fallback;
}

export function TaskFilePicker({
  files,
  onChange,
  disabled,
  onError,
}: {
  files: File[];
  onChange: (files: File[]) => void;
  disabled?: boolean;
  onError?: (message: string | null) => void;
}) {
  return (
    <div className="space-y-2">
      <label
        className={`inline-flex cursor-pointer items-center rounded-lg border border-zinc-200 px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50 ${
          disabled ? "pointer-events-none opacity-50" : ""
        }`}
      >
        {t.attachments.add}
        <input
          type="file"
          multiple
          accept={ACCEPT}
          disabled={disabled}
          className="hidden"
          onChange={(event) => {
            const picked = Array.from(event.target.files ?? []);
            event.target.value = "";
            const next = [...files];
            let message: string | null = null;
            for (const file of picked) {
              if (file.size > TASK_ATTACHMENT_MAX_BYTES) {
                message = interpolate(t.attachments.tooLarge, { name: file.name });
                continue;
              }
              if (next.length >= TASK_ATTACHMENT_MAX_FILES) {
                message = t.attachments.tooMany;
                break;
              }
              next.push(file);
            }
            onChange(next);
            onError?.(message);
          }}
        />
      </label>
      {files.length > 0 ? (
        <ul className="space-y-1">
          {files.map((file, index) => (
            <li
              key={`${file.name}-${file.size}-${index}`}
              className="flex items-center justify-between gap-2 text-xs text-zinc-600"
            >
              <span className="min-w-0 truncate">
                {file.name}{" "}
                <span className="text-zinc-400">{formatBytes(file.size)}</span>
              </span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChange(files.filter((_, itemIndex) => itemIndex !== index))}
                className="shrink-0 font-medium text-zinc-500 hover:text-zinc-800 disabled:opacity-50"
              >
                {t.attachments.remove}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function TaskAttachmentList({ taskId, items }: { taskId: string; items: TaskAttachment[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1.5">
      {items.map((file) => {
        const href = tasksApi.attachmentUrl(taskId, file.id);
        const preview = isPreviewableImage(file.mimeType);
        return (
          <li key={file.id}>
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-2 rounded-md text-sm text-blue-700 hover:underline"
            >
              {preview ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={href}
                  alt={file.fileName}
                  className="h-10 w-10 rounded border border-zinc-200 object-cover"
                />
              ) : (
                <span className="flex h-10 w-10 items-center justify-center rounded border border-zinc-200 bg-zinc-50 text-[10px] font-medium text-zinc-500">
                  {extensionLabel(file.fileName)}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate">{file.fileName}</span>
              <span className="shrink-0 text-xs text-zinc-400">{formatBytes(file.sizeBytes)}</span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}

export function TaskFilesSection({ taskId }: { taskId: string }) {
  const [items, setItems] = useState<TaskAttachment[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await tasksApi.listAttachments(taskId);
      setItems(res.items);
      setError(null);
    } catch (e) {
      setItems([]);
      setError(attachmentErrorMessage(e, t.attachments.loadFailed));
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    void load();
  }, [load]);

  const upload = async () => {
    if (files.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const res = await tasksApi.uploadAttachments(taskId, files);
      setItems((prev) => [...prev, ...res.items]);
      setFiles([]);
    } catch (e) {
      setError(attachmentErrorMessage(e, t.attachments.uploadFailed));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-b border-zinc-100 p-4">
      <p className="text-xs font-medium text-zinc-500">
        {t.attachments.title}
        {items.length > 0 ? ` (${items.length})` : ""}
      </p>
      {loading ? (
        <p className="mt-1 text-xs text-zinc-400">{t.loading}</p>
      ) : items.length === 0 ? (
        <p className="mt-1 text-xs text-zinc-400">{t.attachments.empty}</p>
      ) : (
        <TaskAttachmentList taskId={taskId} items={items} />
      )}
      <div className="mt-3 space-y-2">
        <TaskFilePicker files={files} onChange={setFiles} disabled={saving} onError={setError} />
        <p className="text-[11px] text-zinc-400">{t.attachments.hint}</p>
        {error ? <p className="text-xs text-red-600">{error}</p> : null}
        {files.length > 0 ? (
          <button
            type="button"
            onClick={() => void upload()}
            disabled={saving}
            className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
          >
            {saving ? t.attachments.uploading : t.attachments.upload}
          </button>
        ) : null}
      </div>
    </div>
  );
}
