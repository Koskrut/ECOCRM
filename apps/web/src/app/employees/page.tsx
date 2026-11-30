"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Employee } from "./EmployeeModal";
import { EmployeeModal } from "./EmployeeModal";
import { ActiveEmployeesTree } from "./ActiveEmployeesTree";
import {
  OrgChartFlow,
  loadAssignments,
  saveAssignments,
  loadRegionAssignments,
  saveRegionAssignments,
  loadExtraSlots,
  saveExtraSlots,
  getSlotLabelForEmployee,
  type OrgAssignments,
  type RegionAssignments,
} from "./OrgChartFlow";
import { apiHttp } from "../../lib/api/client";
import { ErrorPanel, PageLoading, useConfirm, useToast } from "@/components/feedback";
import { formatUserRole } from "@/lib/roleLabels";
import { dayPlanSettingsApi } from "@/lib/api/resources/day-plan-settings";
import { usersApi } from "@/lib/api/resources/users";
import { getUserFriendlyApiError } from "@/lib/api/errors";
import { formatDateTime } from "@/lib/crmDatetime";
import { strings } from "@/locales";

type UsersResponse = {
  items?: Employee[];
};

type Tab = "active" | "dismissed" | "structure";

export default function EmployeesPage() {
  const [tab, setTab] = useState<Tab>("active");
  const [items, setItems] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [assignments, setAssignments] = useState<OrgAssignments>(() => loadAssignments());
  const [regionAssignments, setRegionAssignments] = useState<RegionAssignments>(() =>
    loadRegionAssignments(),
  );
  const [extraSlotIds, setExtraSlotIds] = useState<string[]>(() => loadExtraSlots());

  const [modalOpen, setModalOpen] = useState(false);
  const [structureSaveStatus, setStructureSaveStatus] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [structureSaveError, setStructureSaveError] = useState<string | null>(null);
  const [modalMode, setModalMode] = useState<"create" | "edit">("create");
  const [editing, setEditing] = useState<Employee | null>(null);
  const [dayPlanOverrideUserIds, setDayPlanOverrideUserIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [actorRole, setActorRole] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const t = strings.employees.page;
  const modalT = strings.employees.modal;
  const { confirm } = useConfirm();
  const { pushToast } = useToast();

  const activeItems = useMemo(() => items.filter((u) => u.isActive !== false), [items]);
  const dismissedItems = useMemo(() => items.filter((u) => u.isActive === false), [items]);

  useEffect(() => {
    saveAssignments(assignments);
  }, [assignments]);

  useEffect(() => {
    saveRegionAssignments(regionAssignments);
  }, [regionAssignments]);

  useEffect(() => {
    saveExtraSlots(extraSlotIds);
  }, [extraSlotIds]);

  useEffect(() => {
    if (activeItems.length === 0) return;
    const ids = new Set(activeItems.map((e) => e.id));
    setAssignments((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const slotId of Object.keys(next)) {
        const empId = next[slotId];
        if (empId && !ids.has(empId)) {
          delete next[slotId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeItems]);

  const load = async () => {
    setLoading(true);
    setErr(null);
    try {
      const r = await apiHttp.get<UsersResponse | Employee[]>("/users");
      if (r.status >= 400) throw new Error((r.data as unknown as string) || `HTTP ${r.status}`);
      const data = r.data as UsersResponse | Employee[];
      const list = Array.isArray(data) ? data : (data?.items ?? []);
      setItems(list);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t.loadFailed);
      setItems([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    void apiHttp
      .get<{ user?: { role?: string } }>("/auth/me")
      .then(async (r) => {
        const role = r.data?.user?.role ?? null;
        setActorRole(role);
        if (role !== "ADMIN" && role !== "LEAD") return;
        try {
          const data = await dayPlanSettingsApi.listUsersWithOverrides();
          setDayPlanOverrideUserIds(new Set(data.userIds));
        } catch {
          setDayPlanOverrideUserIds(new Set());
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    apiHttp
      .get<{ assignments: OrgAssignments; extraSlots: string[]; regions: RegionAssignments }>(
        "/settings/org-chart",
      )
      .then((r) => {
        if (r.status >= 400) return;
        const d = r.data;
        if (d?.assignments && typeof d.assignments === "object") {
          setAssignments(d.assignments);
          saveAssignments(d.assignments);
        }
        if (Array.isArray(d?.extraSlots)) {
          setExtraSlotIds(d.extraSlots);
          saveExtraSlots(d.extraSlots);
        }
        if (d?.regions && typeof d.regions === "object") {
          setRegionAssignments(d.regions);
          saveRegionAssignments(d.regions);
        }
      })
      .catch(() => {});
  }, []);

  const saveStructure = useCallback(async () => {
    setStructureSaveStatus("saving");
    setStructureSaveError(null);
    try {
      await apiHttp.patch("/settings/org-chart", {
        assignments,
        extraSlots: extraSlotIds,
        regions: regionAssignments,
      });
      setStructureSaveStatus("saved");
      setTimeout(() => setStructureSaveStatus("idle"), 2000);
    } catch (e) {
      const message =
        (e as { response?: { data?: { message?: string | string[]; error?: string } } })?.response
          ?.data?.message ??
        (e as { response?: { data?: { message?: string | string[]; error?: string } } })?.response
          ?.data?.error ??
        (e instanceof Error ? e.message : "unknown");
      setStructureSaveError(Array.isArray(message) ? message.join(" | ") : String(message));
      setStructureSaveStatus("error");
      setTimeout(() => {
        setStructureSaveStatus("idle");
        setStructureSaveError(null);
      }, 3000);
    }
  }, [assignments, extraSlotIds, regionAssignments]);

  const openCreate = () => {
    setModalMode("create");
    setEditing(null);
    setModalOpen(true);
  };

  const openEdit = (u: Employee) => {
    setModalMode("edit");
    setEditing(u);
    setModalOpen(true);
  };

  const restoreFromList = async (u: Employee) => {
    const name = u.fullName?.trim() || u.email;
    const ok = await confirm({
      title: modalT.restoreTitle,
      message: modalT.restoreConfirm(name),
      confirmText: modalT.restore,
    });
    if (!ok) return;

    setRestoringId(u.id);
    try {
      await usersApi.restore(u.id);
      pushToast(modalT.restoredSaved, "success");
      await load();
    } catch (e) {
      pushToast(getUserFriendlyApiError(e, modalT.failed), "error");
    } finally {
      setRestoringId(null);
    }
  };

  const tabBtn = (id: Tab, label: string) => (
    <button
      type="button"
      onClick={() => setTab(id)}
      className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
        tab === id ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-600 hover:text-zinc-900"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="mx-auto max-w-6xl">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-zinc-900">{t.title}</h1>

        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-zinc-200 bg-zinc-100/80 p-0.5">
            {tabBtn("active", `${t.tabActive} (${activeItems.length})`)}
            {tabBtn("dismissed", `${t.tabDismissed} (${dismissedItems.length})`)}
            {tabBtn("structure", t.tabStructure)}
          </div>
          {tab === "active" && (
            <button type="button" onClick={openCreate} className="btn-primary">
              + {t.addEmployee}
            </button>
          )}
        </div>
      </div>

      {tab === "structure" && (
        <div className="mt-4">
          {structureSaveStatus === "saved" && (
            <div className="mb-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
              {t.structureSaved}
            </div>
          )}
          {structureSaveStatus === "error" && (
            <div className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">
              {structureSaveError ?? t.structureSaveFailed}
            </div>
          )}
          <OrgChartFlow
            employees={activeItems}
            assignments={assignments}
            regionAssignments={regionAssignments}
            extraSlotIds={extraSlotIds}
            onAssignmentChange={(slotId, employeeId) =>
              setAssignments((prev) => ({ ...prev, [slotId]: employeeId }))
            }
            onRegionsChange={(slotId, regions) =>
              setRegionAssignments((prev) => ({ ...prev, [slotId]: regions }))
            }
            onExtraSlotsChange={setExtraSlotIds}
            onRemoveSlot={(slotId) => {
              setAssignments((prev) => {
                const next = { ...prev };
                delete next[slotId];
                return next;
              });
              setRegionAssignments((prev) => {
                const next = { ...prev };
                delete next[slotId];
                return next;
              });
            }}
            onSaveStructure={saveStructure}
            isSavingStructure={structureSaveStatus === "saving"}
          />
        </div>
      )}

      {tab === "active" && (
        <div className="mt-4 rounded-lg border border-zinc-200 bg-white">
          {loading ? (
            <div className="p-4">
              <PageLoading inline />
            </div>
          ) : err ? (
            <div className="p-4">
              <ErrorPanel variant="inline" message={err} onRetry={() => void load()} />
            </div>
          ) : (
            <ActiveEmployeesTree
              employees={activeItems}
              getSlotLabel={(id) => getSlotLabelForEmployee(assignments, id)}
              dayPlanOverrideUserIds={dayPlanOverrideUserIds}
              onEdit={openEdit}
            />
          )}
        </div>
      )}

      {tab === "dismissed" && (
        <div className="mt-4 rounded-lg border border-zinc-200 bg-white">
          {loading ? (
            <div className="p-4">
              <PageLoading inline />
            </div>
          ) : err ? (
            <div className="p-4">
              <ErrorPanel variant="inline" message={err} onRetry={() => void load()} />
            </div>
          ) : dismissedItems.length === 0 ? (
            <div className="p-4 text-sm text-zinc-500">{t.emptyDismissed}</div>
          ) : (
            <table className="w-full text-left text-sm">
              <thead className="border-b border-zinc-200 text-xs text-zinc-500">
                <tr>
                  <th className="px-4 py-3">{t.colName}</th>
                  <th className="px-4 py-3">{t.colEmail}</th>
                  <th className="px-4 py-3">{t.colRole}</th>
                  <th className="px-4 py-3">{t.colDismissedAt}</th>
                  <th className="px-4 py-3"></th>
                </tr>
              </thead>
              <tbody>
                {dismissedItems.map((u) => (
                  <tr key={u.id} className="border-b border-zinc-100 last:border-b-0">
                    <td className="px-4 py-3 text-zinc-900">{u.fullName ?? "—"}</td>
                    <td className="px-4 py-3 text-zinc-700">{u.email}</td>
                    <td className="px-4 py-3">
                      <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-1 text-xs text-zinc-700">
                        {formatUserRole(u.role)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-zinc-600">
                      {u.dismissedAt ? formatDateTime(u.dismissedAt) : "—"}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => openEdit(u)}
                          className="rounded-md border border-zinc-200 px-3 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50"
                        >
                          {t.edit}
                        </button>
                        {actorRole === "ADMIN" ? (
                          <button
                            type="button"
                            onClick={() => void restoreFromList(u)}
                            disabled={restoringId === u.id}
                            className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
                          >
                            {t.restore}
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <EmployeeModal
        open={modalOpen}
        mode={modalMode}
        initial={editing}
        allEmployees={activeItems}
        onClose={() => setModalOpen(false)}
        onSaved={load}
      />
    </div>
  );
}
