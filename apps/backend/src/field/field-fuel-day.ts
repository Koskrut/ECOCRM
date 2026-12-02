import { formatEntityAddressLine } from "../common/entity-address.util";
import {
  fuelCalendarLabelYmd,
  kyivCalendarDayKey,
  kyivCalendarDayYmd,
  instantToKyivYmd,
} from "../crm-timezone";

export { fuelCalendarLabelYmd, kyivCalendarDayKey, kyivCalendarDayYmd };

/** Payable rows. Draft and rejected are recalculated; these are not overwritten. */
export const FROZEN_FUEL_STATUSES = ["SUBMITTED", "APPROVED", "PAID"] as const;

const STATUS_RANK: Record<string, number> = {
  PAID: 5,
  APPROVED: 4,
  SUBMITTED: 3,
  REJECTED: 2,
  DRAFT: 1,
};

export function isFrozenFuelStatus(status: string): boolean {
  return status === "SUBMITTED" || status === "APPROVED" || status === "PAID";
}

/** One fuel day: Kyiv date of startsAt, otherwise Kyiv date of the real completion. */
export function visitFuelDayYmd(visit: {
  startsAt?: Date | null;
  completedAt?: Date | null;
}): string | null {
  if (visit.startsAt instanceof Date && !Number.isNaN(visit.startsAt.getTime())) {
    return instantToKyivYmd(visit.startsAt);
  }
  if (visit.completedAt instanceof Date && !Number.isNaN(visit.completedAt.getTime())) {
    return instantToKyivYmd(visit.completedAt);
  }
  return null;
}

/**
 * Client completion time. Invalid or more than five minutes in the future is ignored
 * so the server clock is not used when the device already recorded the moment.
 */
export function parseClientCompletedAt(raw: unknown, now = new Date()): Date | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  if (parsed.getTime() > now.getTime() + 5 * 60_000) return null;
  return parsed;
}

export function fuelRecalcDays(visit: {
  startsAt?: Date | null;
  completedAt?: Date | null;
}): { dateStr: string | null; previousDateStr: string | null } {
  const dateStr = visitFuelDayYmd(visit);
  const completedDay =
    visit.completedAt instanceof Date && !Number.isNaN(visit.completedAt.getTime())
      ? instantToKyivYmd(visit.completedAt)
      : null;
  return {
    dateStr,
    previousDateStr: dateStr && completedDay && completedDay !== dateStr ? completedDay : null,
  };
}

export function sameVisitIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((id, index) => id === right[index]);
}

export function sortedVisitKey(ids: readonly string[]): string {
  return [...ids].filter((id) => id.trim() !== "").sort().join(",");
}

export type FuelPointAddress = {
  addressText?: string | null;
  title?: string | null;
  contactAddress?: { city?: string | null; addressText?: string | null } | null;
  companyAddress?: { city?: string | null; addressText?: string | null } | null;
  contact?: { address?: string | null; addressInfo?: string | null } | null;
  company?: { address?: string | null } | null;
};

/** Street line of a fuel point: the visit address, then the linked card address, then the title. */
export function fuelPointAddressLabel(point: FuelPointAddress): string {
  const direct = point.addressText?.trim();
  if (direct) return direct;
  const contactLine = formatEntityAddressLine(
    point.contactAddress?.city,
    point.contactAddress?.addressText,
  );
  if (contactLine) return contactLine;
  const companyLine = formatEntityAddressLine(
    point.companyAddress?.city,
    point.companyAddress?.addressText,
  );
  if (companyLine) return companyLine;
  const contactCard = point.contact?.address?.trim() || point.contact?.addressInfo?.trim();
  if (contactCard) return contactCard;
  const companyCard = point.company?.address?.trim();
  if (companyCard) return companyCard;
  return point.title?.trim() ?? "";
}

/** One cell for the day sheet: points in route order. */
export function fuelDayStreetsCell(labels: readonly string[]): string {
  return labels.map((label) => label.trim()).filter((label) => label !== "").join(" · ");
}

/** Km with no completed visit on that Kyiv day. Not a normal approval. */
export function fuelVisitCountNotes(input: {
  compensationKm: number | null;
  completedVisitCount: number;
  storedVisitCount: number | null;
  frozen: boolean;
}): string[] {
  const notes: string[] = [];
  if (
    input.compensationKm != null &&
    input.compensationKm > 0 &&
    input.completedVisitCount === 0
  ) {
    notes.push("km_without_visits");
  }
  if (
    input.frozen &&
    input.storedVisitCount != null &&
    input.storedVisitCount !== input.completedVisitCount
  ) {
    notes.push("visit_count_stale");
  }
  return notes;
}

export function fuelKmCalculated(compensationKm: number | null | undefined): boolean {
  return compensationKm != null && Number.isFinite(compensationKm) && compensationKm > 0;
}

/**
 * Codes that only mean "there was no route". They are not a review when the
 * day has no completed visits and no kilometres. A refuel does not count.
 * route_anchors_not_configured stays only when kilometres were calculated.
 */
const QUIET_WITHOUT_A_ROUTE = new Set([
  "compensation_review_required",
  "metrics_unavailable",
  "gps_track_unavailable",
  "gps_track_too_short",
  "gps_track_degraded",
  "gps_track_ineligible",
  "fuel_price_missing_for_uah_estimate",
  "plan_without_completed_visits",
  "gps_partial_coverage",
  "gps_low_coverage",
  "gps_low_coverage_partial_payout",
  "gps_ended_early_partial_payout",
  "gps_ended_before_last_visit",
  "gps_implausibly_short_vs_visits",
  "gps_implausibly_long_vs_visits",
]);

/** Warnings the fuel table should show. An empty day and a refuel without a route stay quiet. */
export function visibleFuelWarnings(
  warnings: readonly string[],
  input: {
    completedVisitCount: number;
    compensationKm: number | null;
  },
): string[] {
  const km = fuelKmCalculated(input.compensationKm);
  const noRoute = input.completedVisitCount === 0 && !km;
  return warnings.filter((code) => {
    if (code === "route_anchors_not_configured" && !km) return false;
    if (
      noRoute &&
      (code === "insufficient_completed_visits" ||
        QUIET_WITHOUT_A_ROUTE.has(code) ||
        code.startsWith("visit_no_coordinates:") ||
        code.startsWith("visit_gps_review:"))
    ) {
      return false;
    }
    return true;
  });
}

export function visitIdsFromSnapshot(snapshot: unknown): string[] {
  if (!snapshot || typeof snapshot !== "object") return [];
  const visits = (snapshot as { visits?: unknown }).visits;
  if (!Array.isArray(visits)) return [];
  const ids: string[] = [];
  for (const row of visits) {
    if (row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string") {
      const id = (row as { id: string }).id.trim();
      if (id) ids.push(id);
    }
  }
  return ids;
}

export function withReportStaleWarning<T extends { warnings?: string[] }>(snapshot: T): T {
  const warnings = new Set(snapshot.warnings ?? []);
  warnings.add("report_stale");
  return { ...snapshot, warnings: [...warnings] };
}

/** Visits already frozen on another day must not be copied into this draft. */
export function visitsForDraftSnapshot(
  liveIds: readonly string[],
  frozenElsewhere: ReadonlySet<string>,
): string[] {
  return liveIds.filter((id) => !frozenElsewhere.has(id));
}

export function shouldMarkReportStale(
  status: string,
  storedIds: readonly string[],
  liveIds: readonly string[],
): boolean {
  return isFrozenFuelStatus(status) && !sameVisitIdSet(storedIds, liveIds);
}

/**
 * Whether recalculate may insert a row.
 * A month open (createIfMissing false, no shift, no visits, no refuel, no row) does not.
 * An explicit refuel or a day that already has a visit/shift/refuel does.
 */
export function shouldCreateFuelReport(opts: {
  createIfMissing: boolean;
  hasExisting: boolean;
  hasShift: boolean;
  hasVisits: boolean;
  hasRefuel: boolean;
}): boolean {
  if (opts.hasExisting) return false;
  if (opts.createIfMissing) return true;
  return opts.hasShift || opts.hasVisits || opts.hasRefuel;
}

export type FuelMergeRow = {
  id: string;
  ownerId: string;
  date: Date;
  shiftId: string | null;
  status: string;
  visitIds: string[];
  refuelIds: string[];
  compensationKm: number | null;
  amountEstimated: number | null;
  updatedAt?: Date | null;
  managerNote?: string | null;
};

export type FuelMergePlan = {
  ownerId: string;
  kyivDay: string;
  keepId: string;
  dropIds: string[];
  refuelIdsToMove: string[];
  reason: "same_kyiv_day" | "same_calculation_on_target_day";
};

/**
 * Same calculation: identical visit ids. A conflicting non-null shiftId means two routes.
 * Equal kilometres are not a reason to merge.
 */
export function sameFuelCalculation(
  a: { shiftId: string | null; visitIds: readonly string[] },
  b: { shiftId: string | null; visitIds: readonly string[] },
): boolean {
  if (sortedVisitKey(a.visitIds) !== sortedVisitKey(b.visitIds)) return false;
  if (a.shiftId && b.shiftId && a.shiftId !== b.shiftId) return false;
  return true;
}

export function pickFuelReportKeeper<T extends FuelMergeRow>(rows: T[]): T {
  return [...rows].sort((a, b) => {
    const byStatus = (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0);
    if (byStatus !== 0) return byStatus;
    const aCanon = a.date.getTime() === kyivCalendarDayKey(a.date).getTime() ? 0 : 1;
    const bCanon = b.date.getTime() === kyivCalendarDayKey(b.date).getTime() ? 0 : 1;
    if (aCanon !== bCanon) return aCanon - bCanon;
    const byUpdated = (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0);
    if (byUpdated !== 0) return byUpdated;
    return a.id < b.id ? 1 : -1;
  })[0]!;
}

export function formatFuelDayAuditLine(row: FuelMergeRow): string {
  return [
    "fuel-day-audit",
    `kyiv=${kyivCalendarDayYmd(row.date)}`,
    `id=${row.id}`,
    `ownerId=${row.ownerId}`,
    `shiftId=${row.shiftId ?? ""}`,
    `visitIds=${sortedVisitKey(row.visitIds)}`,
    `amount=${row.amountEstimated ?? ""}`,
    `km=${row.compensationKm ?? ""}`,
    `status=${row.status}`,
    `timestamp=${row.date.toISOString()}`,
  ].join(" ");
}

/** Lines written before any merge for 2 and 3 November 2026 (and the UTC date of the timestamp). */
export function auditNovemberSecondAndThird(rows: readonly FuelMergeRow[]): string[] {
  return rows
    .filter((row) => {
      const kyiv = kyivCalendarDayYmd(row.date);
      const utc = row.date.toISOString().slice(0, 10);
      return (
        kyiv === "2026-11-02" ||
        kyiv === "2026-11-03" ||
        utc === "2026-11-02" ||
        utc === "2026-11-03"
      );
    })
    .map(formatFuelDayAuditLine);
}

function mergePlan(keep: FuelMergeRow, drop: FuelMergeRow[], reason: FuelMergePlan["reason"]): FuelMergePlan {
  return {
    ownerId: keep.ownerId,
    kyivDay: kyivCalendarDayYmd(keep.date),
    keepId: keep.id,
    dropIds: drop.map((row) => row.id),
    refuelIdsToMove: drop.flatMap((row) => row.refuelIds),
    reason,
  };
}

/** Pairs that share a Kyiv day but not the timestamp. Different visit sets stay apart. */
export function planSameKyivDayMerges(rows: readonly FuelMergeRow[]): FuelMergePlan[] {
  const groups = new Map<string, FuelMergeRow[]>();
  for (const row of rows) {
    const key = `${row.ownerId}|${kyivCalendarDayYmd(row.date)}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const plans: FuelMergePlan[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const clusters: FuelMergeRow[][] = [];
    for (const row of group) {
      const cluster = clusters.find((items) => sameFuelCalculation(items[0]!, row));
      if (cluster) cluster.push(row);
      else clusters.push([row]);
    }
    for (const cluster of clusters) {
      if (cluster.length < 2) continue;
      const keep = pickFuelReportKeeper(cluster);
      const drop = cluster.filter((row) => row.id !== keep.id);
      plans.push(mergePlan(keep, drop, "same_kyiv_day"));
    }
  }
  return plans;
}

/**
 * The same shift and the same visit set stored on two dates.
 * Drop the copies only when the highest-status row is already on the visits' startsAt day.
 * Kilometres alone never qualify.
 */
export function planCrossDateSameCalculation(
  rows: readonly FuelMergeRow[],
  visitFuelDayById: Readonly<Record<string, string | null>>,
): FuelMergePlan[] {
  const groups = new Map<string, FuelMergeRow[]>();
  for (const row of rows) {
    if (!row.shiftId || row.visitIds.length === 0) continue;
    const key = `${row.ownerId}|${row.shiftId}|${sortedVisitKey(row.visitIds)}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const plans: FuelMergePlan[] = [];
  for (const group of groups.values()) {
    const days = new Set(group.map((row) => kyivCalendarDayYmd(row.date)));
    if (days.size < 2) continue;
    if (group.some((row) => row.status === "PAID")) continue;

    const counts = new Map<string, number>();
    for (const id of group[0]!.visitIds) {
      const day = visitFuelDayById[id];
      if (!day) continue;
      counts.set(day, (counts.get(day) ?? 0) + 1);
    }
    const targetDay = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    if (!targetDay) continue;

    const keeper = pickFuelReportKeeper(group);
    if (kyivCalendarDayYmd(keeper.date) !== targetDay) continue;
    const drop = group.filter((row) => row.id !== keeper.id);
    if (drop.length === 0) continue;
    plans.push(mergePlan(keeper, drop, "same_calculation_on_target_day"));
  }
  return plans;
}

export type MisplacedFuelAction = "delete" | "clear_compensation" | "skip";

/**
 * Report date is not the visits' startsAt day, and that calendar day had no field shift
 * and no visit that actually belongs to it (call day / offline flush onto 01.12).
 * Paid rows are left untouched. A refuel is kept by clearing compensation instead of deleting.
 */
export function misplacedFuelDayAction(input: {
  status: string;
  visitIds: readonly string[];
  refuelCount: number;
  hasFieldShift: boolean;
  hasVisitBelongingToDay: boolean;
  reportKyivDay: string;
  visitFuelDayById: Readonly<Record<string, string | null>>;
}): MisplacedFuelAction {
  if (input.hasFieldShift || input.hasVisitBelongingToDay) return "skip";
  if (input.visitIds.length === 0) return "skip";
  const allElsewhere = input.visitIds.every((id) => {
    const day = input.visitFuelDayById[id];
    return day != null && day !== input.reportKyivDay;
  });
  if (!allElsewhere) return "skip";
  if (input.status === "PAID") return "skip";
  if (input.refuelCount > 0) return "clear_compensation";
  return "delete";
}

export function isEmptyFuelDraft(input: {
  status: string;
  visitIds: readonly string[];
  refuelCount: number;
  compensationKm: number | null;
  amountEstimated: number | null;
  managerNote?: string | null;
  hasFieldShift: boolean;
  hasVisitBelongingToDay: boolean;
}): boolean {
  return (
    input.status === "DRAFT" &&
    input.visitIds.length === 0 &&
    input.refuelCount === 0 &&
    input.compensationKm == null &&
    input.amountEstimated == null &&
    !(input.managerNote ?? "").trim() &&
    !input.hasFieldShift &&
    !input.hasVisitBelongingToDay
  );
}

export type FuelDeleteDecision =
  | { ok: true; transfer: boolean }
  | { ok: false; code: "frozen" | "forbidden" | "refuels" | "not_empty_or_duplicate" };

export function decideFuelDayDelete(input: {
  isOwner: boolean;
  isSupervisor: boolean;
  status: string;
  refuelCount: number;
  duplicate: boolean;
  empty: boolean;
  transferTo?: string | null;
}): FuelDeleteDecision {
  if (isFrozenFuelStatus(input.status) || (input.status !== "DRAFT" && input.status !== "REJECTED")) {
    return { ok: false, code: "frozen" };
  }
  if (!input.isOwner && !input.isSupervisor) return { ok: false, code: "forbidden" };

  const canAsOwner = input.isOwner;
  const canAsSupervisor = input.isSupervisor && (input.duplicate || input.empty);
  if (!canAsOwner && !canAsSupervisor) return { ok: false, code: "not_empty_or_duplicate" };

  if (input.refuelCount > 0) {
    const transfer = Boolean(input.transferTo?.trim()) && input.isSupervisor;
    if (!transfer) return { ok: false, code: "refuels" };
    return { ok: true, transfer: true };
  }
  return { ok: true, transfer: false };
}
