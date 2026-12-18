import assert from "node:assert/strict";
import test from "node:test";
import { parseOptionalBirthDate } from "../user-profile.util";

const today = "2026-12-18";

test("omitted birth date stays unchanged", () => {
  assert.deepEqual(parseOptionalBirthDate(undefined, today), { ok: true, date: undefined });
});

test("empty birth date clears the field", () => {
  assert.deepEqual(parseOptionalBirthDate("", today), { ok: true, date: null });
  assert.deepEqual(parseOptionalBirthDate(null, today), { ok: true, date: null });
});

test("accepts today and stores a date-only instant", () => {
  const parsed = parseOptionalBirthDate("2026-12-18", today);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.date?.toISOString(), "2026-12-18T00:00:00.000Z");
});

test("rejects a future birth date and an impossible calendar day", () => {
  assert.equal(parseOptionalBirthDate("2026-12-19", today).ok, false);
  assert.equal(parseOptionalBirthDate("2026-02-31", today).ok, false);
  assert.equal(parseOptionalBirthDate("18.12.2026", today).ok, false);
});
