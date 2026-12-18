"use client";

import { useEffect, useState } from "react";
import { EntitySection } from "@/components/sections/EntitySection";
import { useToast } from "@/components/feedback";
import { getUserFriendlyApiError } from "@/lib/api/errors";
import { usersApi, type UserEquipmentItem } from "@/lib/api/resources/users";
import { strings } from "@/locales";

const t = strings.employees.modal;

const controlClass =
  "w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm outline-none transition-colors focus:border-zinc-400 disabled:bg-zinc-100";

type Draft = { name: string; serial: string };

function draftsFrom(items: UserEquipmentItem[]): Record<string, Draft> {
  return Object.fromEntries(
    items.map((item) => [item.id, { name: item.name, serial: item.serialNumber ?? "" }]),
  );
}

export function EmployeeEquipmentSection({
  userId,
  canEdit,
}: {
  userId: string;
  canEdit: boolean;
}) {
  const { pushToast } = useToast();
  const [items, setItems] = useState<UserEquipmentItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [serial, setSerial] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void usersApi
      .get(userId)
      .then((user) => {
        if (cancelled) return;
        const list = user.equipment ?? [];
        setItems(list);
        setDrafts(draftsFrom(list));
      })
      .catch((e) => {
        if (!cancelled) pushToast(getUserFriendlyApiError(e), "error");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, pushToast]);

  const addItem = async () => {
    const nextName = name.trim();
    if (!nextName) {
      pushToast(t.equipmentNameRequired, "error");
      return;
    }
    setBusy(true);
    try {
      const item = await usersApi.createEquipment(userId, {
        name: nextName,
        serialNumber: serial.trim() || null,
      });
      setItems((prev) => [...prev, item]);
      setDrafts((prev) => ({ ...prev, [item.id]: { name: item.name, serial: item.serialNumber ?? "" } }));
      setName("");
      setSerial("");
      pushToast(t.equipmentAdded, "success");
    } catch (e) {
      pushToast(getUserFriendlyApiError(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const saveItem = async (item: UserEquipmentItem) => {
    const draft = drafts[item.id] ?? { name: item.name, serial: item.serialNumber ?? "" };
    const nextName = draft.name.trim();
    if (!nextName) {
      pushToast(t.equipmentNameRequired, "error");
      return;
    }
    setBusy(true);
    try {
      const updated = await usersApi.updateEquipment(userId, item.id, {
        name: nextName,
        serialNumber: draft.serial.trim() || null,
      });
      setItems((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      setDrafts((prev) => ({
        ...prev,
        [updated.id]: { name: updated.name, serial: updated.serialNumber ?? "" },
      }));
      pushToast(t.equipmentUpdated, "success");
    } catch (e) {
      pushToast(getUserFriendlyApiError(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const removeItem = async (itemId: string) => {
    setBusy(true);
    try {
      await usersApi.removeEquipment(userId, itemId);
      setItems((prev) => prev.filter((row) => row.id !== itemId));
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[itemId];
        return next;
      });
      pushToast(t.equipmentRemoved, "success");
    } catch (e) {
      pushToast(getUserFriendlyApiError(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <EntitySection title={t.equipmentTitle}>
      {loading ? (
        <p className="text-sm text-zinc-500">{strings.common.loading}</p>
      ) : items.length === 0 && !canEdit ? (
        <p className="text-sm text-zinc-500">{t.equipmentEmpty}</p>
      ) : (
        <div className="space-y-3">
          {items.length === 0 ? <p className="text-sm text-zinc-500">{t.equipmentEmpty}</p> : null}
          {items.map((item) => {
            const draft = drafts[item.id] ?? { name: item.name, serial: item.serialNumber ?? "" };
            if (!canEdit) {
              return (
                <div key={item.id} className="text-sm text-zinc-800">
                  <span className="font-medium">{item.name}</span>
                  {item.serialNumber ? (
                    <span className="text-zinc-500"> · {item.serialNumber}</span>
                  ) : null}
                </div>
              );
            }
            const dirty =
              draft.name.trim() !== item.name || (draft.serial.trim() || "") !== (item.serialNumber ?? "");
            return (
              <div key={item.id} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <input
                  className={controlClass}
                  value={draft.name}
                  aria-label={t.equipmentName}
                  disabled={busy}
                  onChange={(e) => {
                    const value = e.target.value;
                    setDrafts((prev) => ({
                      ...prev,
                      [item.id]: { name: value, serial: prev[item.id]?.serial ?? draft.serial },
                    }));
                  }}
                />
                <input
                  className={controlClass}
                  value={draft.serial}
                  aria-label={t.equipmentSerial}
                  placeholder={t.equipmentSerial}
                  disabled={busy}
                  onChange={(e) => {
                    const value = e.target.value;
                    setDrafts((prev) => ({
                      ...prev,
                      [item.id]: { name: prev[item.id]?.name ?? draft.name, serial: value },
                    }));
                  }}
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="rounded-md border border-zinc-200 px-3 py-2 text-sm text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
                    disabled={busy || !dirty}
                    onClick={() => void saveItem(item)}
                  >
                    {t.equipmentSave}
                  </button>
                  <button
                    type="button"
                    className="rounded-md border border-red-200 px-3 py-2 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50"
                    disabled={busy}
                    onClick={() => void removeItem(item.id)}
                  >
                    {t.equipmentRemove}
                  </button>
                </div>
              </div>
            );
          })}
          {canEdit ? (
            <div className="grid gap-2 border-t border-zinc-100 pt-3 sm:grid-cols-[1fr_1fr_auto]">
              <input
                className={controlClass}
                value={name}
                aria-label={t.equipmentName}
                placeholder={t.equipmentNamePlaceholder}
                disabled={busy}
                onChange={(e) => setName(e.target.value)}
              />
              <input
                className={controlClass}
                value={serial}
                aria-label={t.equipmentSerial}
                placeholder={t.equipmentSerial}
                disabled={busy}
                onChange={(e) => setSerial(e.target.value)}
              />
              <button
                type="button"
                className="rounded-md border border-zinc-200 bg-zinc-900 px-3 py-2 text-sm text-white hover:bg-zinc-800 disabled:opacity-50"
                disabled={busy}
                onClick={() => void addItem()}
              >
                {t.equipmentAdd}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </EntitySection>
  );
}
