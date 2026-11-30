"use client";

import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { formatUserRole } from "@/lib/roleLabels";
import { strings } from "@/locales";
import type { Employee } from "./EmployeeModal";

const t = strings.employees.page;

type TreeNode = {
  employee: Employee;
  children: TreeNode[];
};

function buildActiveTree(employees: Employee[]): TreeNode[] {
  const active = employees.filter((e) => e.isActive !== false);
  const byId = new Map(active.map((e) => [e.id, e]));
  const childrenOf = new Map<string, Employee[]>();
  const roots: Employee[] = [];

  for (const emp of active) {
    const leadId = emp.leadId?.trim() || null;
    const leadActive = leadId != null && byId.has(leadId);
    if (!leadActive) {
      roots.push(emp);
      continue;
    }
    const list = childrenOf.get(leadId!) ?? [];
    list.push(emp);
    childrenOf.set(leadId!, list);
  }

  const visiting = new Set<string>();

  const buildNode = (emp: Employee): TreeNode => {
    if (visiting.has(emp.id)) {
      return { employee: emp, children: [] };
    }
    visiting.add(emp.id);
    const kids = (childrenOf.get(emp.id) ?? [])
      .slice()
      .sort((a, b) => (a.fullName ?? a.email).localeCompare(b.fullName ?? b.email, "uk"))
      .map(buildNode);
    visiting.delete(emp.id);
    return { employee: emp, children: kids };
  };

  return roots
    .slice()
    .sort((a, b) => (a.fullName ?? a.email).localeCompare(b.fullName ?? b.email, "uk"))
    .map(buildNode);
}

function TreeRow({
  node,
  depth,
  getSlotLabel,
  dayPlanOverrideUserIds,
  onEdit,
}: {
  node: TreeNode;
  depth: number;
  getSlotLabel: (employeeId: string) => string | null;
  dayPlanOverrideUserIds: Set<string>;
  onEdit: (u: Employee) => void;
}) {
  const [open, setOpen] = useState(true);
  const hasChildren = node.children.length > 0;
  const name = node.employee.fullName?.trim() || node.employee.email;
  const slotLabel = getSlotLabel(node.employee.id);
  const dayPlanBadge = dayPlanOverrideUserIds.has(node.employee.id);

  return (
    <div>
      <div
        className="flex items-center gap-2 border-b border-zinc-100 py-2.5 pr-3 hover:bg-zinc-50"
        style={{ paddingLeft: 12 + depth * 20 }}
      >
        {hasChildren ? (
          <button
            type="button"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-zinc-500 hover:bg-zinc-100"
            aria-label={open ? "Collapse" : "Expand"}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
        ) : (
          <span className="inline-block h-6 w-6 shrink-0" />
        )}

        <button
          type="button"
          onClick={() => onEdit(node.employee)}
          className="min-w-0 flex-1 text-left"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-medium text-zinc-900">{name}</span>
            <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] text-zinc-600">
              {formatUserRole(node.employee.role)}
            </span>
            {slotLabel ? <span className="text-xs text-zinc-500">{slotLabel}</span> : null}
            {dayPlanBadge ? (
              <span
                title={strings.dayPlan.customPlanBadge}
                className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-800"
              >
                {strings.dayPlan.customPlanShort}
              </span>
            ) : null}
          </div>
          <div className="truncate text-xs text-zinc-500">{node.employee.email}</div>
        </button>
      </div>

      {hasChildren && open
        ? node.children.map((child) => (
            <TreeRow
              key={child.employee.id}
              node={child}
              depth={depth + 1}
              getSlotLabel={getSlotLabel}
              dayPlanOverrideUserIds={dayPlanOverrideUserIds}
              onEdit={onEdit}
            />
          ))
        : null}
    </div>
  );
}

export function ActiveEmployeesTree({
  employees,
  getSlotLabel,
  dayPlanOverrideUserIds,
  onEdit,
}: {
  employees: Employee[];
  getSlotLabel: (employeeId: string) => string | null;
  dayPlanOverrideUserIds: Set<string>;
  onEdit: (u: Employee) => void;
}) {
  const tree = useMemo(() => buildActiveTree(employees), [employees]);

  if (tree.length === 0) {
    return <div className="p-4 text-sm text-zinc-500">{t.emptyActive}</div>;
  }

  return (
    <div>
      {tree.map((node) => (
        <TreeRow
          key={node.employee.id}
          node={node}
          depth={0}
          getSlotLabel={getSlotLabel}
          dayPlanOverrideUserIds={dayPlanOverrideUserIds}
          onEdit={onEdit}
        />
      ))}
    </div>
  );
}
