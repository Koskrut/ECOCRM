/** Mirrors apps/backend/src/analytics/utils/analytics-date.util.ts resolvePresetPeriod for UI date pickers. */

import { DateTime } from "luxon";
import { CRM_TIME_ZONE } from "@/lib/crmDatetime";

export type RangePreset = "custom" | "week" | "month" | "quarter";

/** Kyiv calendar YYYY-MM-DD for `<input type="date">`. */
export function toInputDate(d: Date): string {
  return DateTime.fromJSDate(d).setZone(CRM_TIME_ZONE).toISODate()!;
}

/** Same rules as backend resolvePresetPeriod("week" | "month" | "quarter"). */
export function getDatesForPreset(preset: Exclude<RangePreset, "custom">): {
  dateFrom: string;
  dateTo: string;
} {
  const today = DateTime.now().setZone(CRM_TIME_ZONE).startOf("day");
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
    default:
      break;
  }
  return { dateFrom: from.toISODate()!, dateTo: today.toISODate()! };
}

export function getDefaultCustomRange(): { dateFrom: string; dateTo: string } {
  return getDatesForPreset("month");
}
