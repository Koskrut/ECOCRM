import { DateTime } from "luxon";
import { CRM_TIME_ZONE } from "../../crm-timezone";

export type ResolvedPeriod = { from: Date; to: Date };

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Period boundaries follow the Kyiv calendar, not the process time zone. */
function kyiv(d: Date): DateTime {
  return DateTime.fromJSDate(d).setZone(CRM_TIME_ZONE);
}

/** `YYYY-MM-DD` is a Kyiv calendar day; other inputs are instants. */
function parseKyivInput(raw: string): DateTime {
  if (YMD_RE.test(raw)) return DateTime.fromISO(raw, { zone: CRM_TIME_ZONE });
  return kyiv(new Date(raw));
}

export function resolvePresetPeriod(
  preset: "week" | "month" | "quarter" | "year",
  now = new Date(),
): ResolvedPeriod {
  const today = kyiv(now).startOf("day");
  const to = today.endOf("day");
  let from = today;
  switch (preset) {
    case "week":
      from = today.minus({ days: 6 });
      break;
    case "month":
      from = today.minus({ days: 29 });
      break;
    case "quarter":
      from = today.minus({ months: 2 }).set({ day: 1 });
      break;
    case "year":
      from = today.minus({ years: 1 }).plus({ days: 1 });
      break;
  }
  return { from: from.toJSDate(), to: to.toJSDate() };
}

export function defaultLast30Days(): ResolvedPeriod {
  return resolvePresetPeriod("month");
}

export function parseCustomRange(dateFrom?: string, dateTo?: string): ResolvedPeriod | null {
  if (!dateFrom || !dateTo) return null;
  const from = parseKyivInput(dateFrom);
  const to = parseKyivInput(dateTo);
  if (!from.isValid || !to.isValid) return null;
  const fromDate = from.startOf("day").toJSDate();
  const toDate = to.endOf("day").toJSDate();
  if (fromDate > toDate) return null;
  return { from: fromDate, to: toDate };
}

export function resolveAnalyticsRange(q: {
  dateFrom?: string;
  dateTo?: string;
  period?: "week" | "month" | "quarter" | "year" | "custom";
}): ResolvedPeriod {
  if (q.period === "custom" || (q.dateFrom && q.dateTo)) {
    const custom = parseCustomRange(q.dateFrom, q.dateTo);
    if (custom) return custom;
  }
  if (q.period && q.period !== "custom") return resolvePresetPeriod(q.period);
  return defaultLast30Days();
}

export function previousPeriodOfSameLength(from: Date, to: Date): ResolvedPeriod {
  const fromDay = kyiv(from).startOf("day");
  const toDay = kyiv(to).startOf("day");
  const days = Math.round(toDay.diff(fromDay, "days").days) + 1;
  const prevTo = fromDay.minus({ days: 1 });
  const prevFrom = prevTo.minus({ days: days - 1 });
  return { from: prevFrom.startOf("day").toJSDate(), to: prevTo.endOf("day").toJSDate() };
}

/** Kyiv calendar day (`YYYY-MM-DD`) for day-level chart buckets. */
export function kyivDayKey(d: Date): string {
  return kyiv(d).toISODate()!;
}
