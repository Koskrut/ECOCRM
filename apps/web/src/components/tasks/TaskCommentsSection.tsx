"use client";

import { useCallback, useEffect, useState } from "react";
import { tasksApi, type TaskComment } from "@/lib/api/resources/tasks";
import { formatDateTime } from "@/lib/crmDatetime";
import { strings } from "@/locales";
import { ErrorPanel } from "@/components/feedback";
import { TaskAttachmentList, TaskFilePicker, attachmentErrorMessage } from "./TaskAttachments";

const t = strings.tasks;

type Props = {
  taskId: string;
  initialCount?: number;
  onChanged?: () => void;
};

export function TaskCommentsSection({ taskId, initialCount = 0, onChanged }: Props) {
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await tasksApi.listComments(taskId);
      setComments(res.items);
    } catch (e) {
      setComments([]);
      setLoadError(e instanceof Error ? e.message : t.comments.loadFailed);
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = async () => {
    const text = reply.trim();
    if (!text && files.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const created =
        files.length > 0
          ? await tasksApi.addCommentWithFiles(taskId, text, files)
          : await tasksApi.addComment(taskId, text);
      setComments((prev) => [...prev, created]);
      setReply("");
      setFiles([]);
      onChanged?.();
    } catch (e) {
      setError(attachmentErrorMessage(e, t.errors.actionFailed));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-b border-zinc-100 p-4">
      <p className="text-xs font-medium text-zinc-500">
        {t.comments.title}
        {comments.length > 0 || initialCount > 0 ? ` (${comments.length || initialCount})` : ""}
      </p>
      <div className="mt-2 max-h-48 space-y-2 overflow-y-auto">
        {loading ? (
          <p className="text-xs text-zinc-400">{t.loading}</p>
        ) : loadError ? (
          <ErrorPanel variant="inline" message={loadError} onRetry={() => void load()} />
        ) : comments.length === 0 ? (
          <p className="text-xs text-zinc-400">{t.comments.empty}</p>
        ) : (
          comments.map((comment) => (
            <div key={comment.id} className="rounded-lg bg-zinc-50 px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-zinc-700">
                  {comment.author?.fullName ?? "—"}
                </span>
                <span className="text-[11px] text-zinc-400">{formatDateTime(comment.createdAt)}</span>
              </div>
              {comment.body.trim() ? (
                <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-700">{comment.body}</p>
              ) : null}
              <TaskAttachmentList taskId={taskId} items={comment.attachments ?? []} />
            </div>
          ))
        )}
      </div>
      <div className="mt-3 space-y-2">
        <textarea
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          rows={2}
          placeholder={t.comments.placeholder}
          className="w-full rounded border border-zinc-200 px-2 py-1.5 text-sm"
        />
        <TaskFilePicker files={files} onChange={setFiles} disabled={saving} onError={setError} />
        {error ? <p className="text-xs text-red-600">{error}</p> : null}
        <button
          type="button"
          onClick={() => void submit()}
          disabled={saving || (!reply.trim() && files.length === 0)}
          className="rounded-lg border border-zinc-200 px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
        >
          {saving ? t.comments.sending : t.comments.send}
        </button>
      </div>
    </div>
  );
}
