import { DateTime } from "luxon";

/** Business calendar and wall-clock time for UA operations. */
export const CRM_TIME_ZONE = "Europe/Kyiv";

/**
 * Interpret YYYY-MM-DD as a calendar day in Kyiv; return UTC instants for DB range queries.
 * @throws If the string is not a real calendar date in that zone (e.g. 2026-02-31).
 */
export function kyivDayBounds(dateYmd: string): { from: Date; to: Date } {
  const start = DateTime.fromISO(dateYmd, { zone: CRM_TIME_ZONE }).startOf("day");
  if (!start.isValid || start.toISODate() !== dateYmd) {
    throw new Error("Invalid date");
  }
  const end = start.endOf("day");
  return { from: start.toJSDate(), to: end.toJSDate() };
}

/** Inclusive createdAt/requestedAt filter from YYYY-MM-DD (Kyiv) or ISO datetime. */
export function kyivInstantRangeFromQuery(
  dateFrom?: string,
  dateTo?: string,
): { gte?: Date; lte?: Date } {
  const out: { gte?: Date; lte?: Date } = {};
  const parseBound = (raw: string, endOfDay: boolean): Date | undefined => {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.includes("T")) {
      const dt = new Date(trimmed);
      return Number.isNaN(dt.getTime()) ? undefined : dt;
    }
    try {
      const bounds = kyivDayBounds(trimmed);
      return endOfDay ? bounds.to : bounds.from;
    } catch {
      const dt = new Date(trimmed);
      return Number.isNaN(dt.getTime()) ? undefined : dt;
    }
  };
  if (dateFrom) {
    const from = parseBound(dateFrom, false);
    if (from) out.gte = from;
  }
  if (dateTo) {
    const to = parseBound(dateTo, true);
    if (to) out.lte = to;
  }
  return out;
}

export function todayYmdKyiv(now = new Date()): string {
  return DateTime.fromJSDate(now).setZone(CRM_TIME_ZONE).toISODate()!;
}

/** True if YYYY-MM-DD is after today's calendar date in Kyiv (today is not future). */
export function isKyivYmdAfterToday(dateYmd: string, now = new Date()): boolean {
  const start = DateTime.fromISO(dateYmd, { zone: CRM_TIME_ZONE }).startOf("day");
  if (!start.isValid || start.toISODate() !== dateYmd) {
    throw new Error("Invalid date");
  }
  return dateYmd > todayYmdKyiv(now);
}

/** Bucket an instant by Kyiv calendar date (for charts / grouping). */
export function instantToKyivYmd(instant: Date): string {
  return DateTime.fromJSDate(instant).setZone(CRM_TIME_ZONE).toISODate()!;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Europe/Kyiv calendar YYYY-MM-DD.
 * A date-only string is that calendar day. An instant is bucketed in Europe/Kyiv.
 * FuelDayReport, FieldShift and FuelRefuelEntry all use this day — never a raw UTC date slice.
 */
export function kyivCalendarDayYmd(input: string | Date): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (YMD_RE.test(trimmed)) {
      kyivDayBounds(trimmed);
      return trimmed;
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error("Invalid date");
    }
    return instantToKyivYmd(parsed);
  }
  if (Number.isNaN(input.getTime())) {
    throw new Error("Invalid date");
  }
  return instantToKyivYmd(input);
}

/**
 * Canonical storage instant for one Kyiv calendar day: `YYYY-MM-DDT00:00:00.000Z`.
 * Uniqueness of a fuel day / shift day is (ownerId, this instant).
 */
export function kyivCalendarDayKey(input: string | Date): Date {
  const ymd = kyivCalendarDayYmd(input);
  return new Date(`${ymd}T00:00:00.000Z`);
}

/**
 * Calendar key printed in fuel UI. The first `YYYY-MM-DD` is the day label.
 * A full instant is not shifted into the next Kyiv date (`…T22:00:00.000Z` stays that UTC day).
 */
export function fuelCalendarLabelYmd(input: string): string {
  const ymd = input.trim().slice(0, 10);
  if (!YMD_RE.test(ymd)) {
    throw new Error("Invalid date");
  }
  kyivDayBounds(ymd);
  return ymd;
}

/** Wall time in Kyiv → absolute Date (UTC instant). */
export function kyivWallToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): Date {
  const dt = DateTime.fromObject(
    { year, month, day, hour, minute, second },
    { zone: CRM_TIME_ZONE },
  );
  if (!dt.isValid) return new Date(NaN);
  return dt.toJSDate();
}

/**
 * Inclusive range from start of (today − fullDaysBackFromToday) through end of today, Kyiv calendar.
 * Matches previous week=6 / month=29 “days back from today” behaviour.
 */
export function kyivStatsRange(fullDaysBackFromToday: number): { from: Date; to: Date } {
  const z = DateTime.now().setZone(CRM_TIME_ZONE);
  const end = z.endOf("day");
  const start = z.startOf("day").minus({ days: fullDaysBackFromToday });
  return { from: start.toJSDate(), to: end.toJSDate() };
}
