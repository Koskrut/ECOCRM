import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DateTime } from "luxon";
import { CRM_TIME_ZONE } from "../../crm-timezone";
import {
  kyivDayKey,
  parseCustomRange,
  previousPeriodOfSameLength,
  resolvePresetPeriod,
} from "../utils/analytics-date.util";

describe("analytics-date.util", () => {
  it("ends week and year presets on the same Kyiv day", () => {
    const now = new Date("2026-06-10T21:30:00.000Z"); // 00:30 on 11 June in Kyiv
    const week = resolvePresetPeriod("week", now);
    const year = resolvePresetPeriod("year", now);
    assert.equal(kyivDayKey(week.to), "2026-06-11");
    assert.equal(kyivDayKey(year.to), "2026-06-11");
    assert.equal(kyivDayKey(week.from), "2026-06-05");
    assert.equal(kyivDayKey(year.from), "2025-06-12");
  });

  it("treats YYYY-MM-DD as a Kyiv calendar day, not UTC midnight", () => {
    const range = parseCustomRange("2026-06-10", "2026-06-10");
    assert.ok(range);
    const from = DateTime.fromJSDate(range!.from).setZone(CRM_TIME_ZONE);
    const to = DateTime.fromJSDate(range!.to).setZone(CRM_TIME_ZONE);
    assert.equal(from.toISO(), "2026-06-10T00:00:00.000+03:00");
    assert.equal(to.toISODate(), "2026-06-10");
    assert.equal(to.hour, 23);
  });

  it("groups a late UTC evening into the next Kyiv day", () => {
    assert.equal(kyivDayKey(new Date("2026-06-10T21:30:00.000Z")), "2026-06-11");
    assert.equal(kyivDayKey(new Date("2026-06-10T20:30:00.000Z")), "2026-06-10");
  });

  it("keeps the previous window on Kyiv day boundaries", () => {
    const current = parseCustomRange("2026-06-05", "2026-06-11")!;
    const prev = previousPeriodOfSameLength(current.from, current.to);
    assert.equal(kyivDayKey(prev.from), "2026-05-29");
    assert.equal(kyivDayKey(prev.to), "2026-06-04");
  });
});
