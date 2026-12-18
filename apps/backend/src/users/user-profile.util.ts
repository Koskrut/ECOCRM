import { DateTime } from "luxon";
import { CRM_TIME_ZONE } from "../crm-timezone";

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

export function kyivTodayYmd(now: Date = new Date()): string {
  const ymd = DateTime.fromJSDate(now).setZone(CRM_TIME_ZONE).toISODate();
  if (!ymd) throw new Error("Cannot resolve today's date");
  return ymd;
}

/** `undefined` means the field was omitted. `null` clears the date. */
export function parseOptionalBirthDate(
  value: unknown,
  todayYmd: string,
): { ok: true; date: Date | null | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, date: undefined };
  if (value === null || value === "") return { ok: true, date: null };
  const raw = String(value).trim().slice(0, 10);
  const parsed = DateTime.fromISO(raw, { zone: CRM_TIME_ZONE }).startOf("day");
  if (!YMD_RE.test(raw) || !parsed.isValid || parsed.toISODate() !== raw) {
    return { ok: false, error: "birthDate must be YYYY-MM-DD" };
  }
  if (raw > todayYmd) {
    return { ok: false, error: "birthDate cannot be in the future" };
  }
  return { ok: true, date: new Date(`${raw}T00:00:00.000Z`) };
}
