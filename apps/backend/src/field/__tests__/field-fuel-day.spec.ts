import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DateTime } from "luxon";

import { CRM_TIME_ZONE } from "../../crm-timezone";
import {
  auditNovemberSecondAndThird,
  decideFuelDayDelete,
  fuelCalendarLabelYmd,
  fuelDayStreetsCell,
  fuelPointAddressLabel,
  fuelRecalcDays,
  fuelVisitCountNotes,
  visibleFuelWarnings,
  isEmptyFuelDraft,
  kyivCalendarDayKey,
  kyivCalendarDayYmd,
  misplacedFuelDayAction,
  parseClientCompletedAt,
  planCrossDateSameCalculation,
  planSameKyivDayMerges,
  shouldCreateFuelReport,
  shouldMarkReportStale,
  visitsForDraftSnapshot,
  type FuelMergeRow,
} from "../field-fuel-day";

function row(partial: Partial<FuelMergeRow> & Pick<FuelMergeRow, "id" | "date">): FuelMergeRow {
  return {
    ownerId: "manager-1",
    shiftId: null,
    status: "DRAFT",
    visitIds: [],
    refuelIds: [],
    compensationKm: null,
    amountEstimated: null,
    ...partial,
  };
}

describe("Kyiv fuel calendar day", () => {
  it("two timestamps of one Kyiv day collapse to a single 02.11 key", () => {
    const midnight = kyivCalendarDayKey(new Date("2026-11-02T00:00:00.000Z"));
    const kyivMidnight = kyivCalendarDayKey(new Date("2026-11-01T22:00:00.000Z"));
    assert.equal(kyivCalendarDayYmd(midnight), "2026-11-02");
    assert.equal(kyivCalendarDayYmd(kyivMidnight), "2026-11-02");
    assert.notEqual(kyivCalendarDayYmd(kyivMidnight), "2026-11-01");
    assert.equal(midnight.toISOString(), kyivMidnight.toISOString());
    assert.equal(midnight.toISOString(), "2026-11-02T00:00:00.000Z");
  });

  it("shift close date and wrong_day share one helper for a non-midnight instant", () => {
    const shiftDate = new Date("2026-11-30T22:00:00.000Z");
    const closeDate = kyivCalendarDayYmd(shiftDate);
    const sampleDay = kyivCalendarDayYmd(shiftDate);
    assert.equal(closeDate, sampleDay);
    assert.equal(closeDate, "2026-12-01");
    assert.notEqual(shiftDate.toISOString().slice(0, 10), closeDate);
  });

  it("date key 2026-11-30 is 30.11 and 22:00Z is not labelled 1 December", () => {
    const key = fuelCalendarLabelYmd("2026-11-30");
    const instant = fuelCalendarLabelYmd("2026-11-30T22:00:00.000Z");
    assert.equal(key, "2026-11-30");
    assert.equal(instant, "2026-11-30");
    assert.notEqual(instant, "2026-12-01");
    const label = DateTime.fromISO(instant, { zone: CRM_TIME_ZONE }).toFormat("d MMMM yyyy", {
      locale: "uk",
    });
    assert.match(label, /^30 /);
    assert.match(label, /листопада 2026/);
    assert.doesNotMatch(label, /грудня/);
    const table = DateTime.fromISO(key, { zone: CRM_TIME_ZONE }).toFormat("dd.MM");
    assert.equal(table, "30.11");
  });
});

describe("fuel excel streets", () => {
  it("uses the visit street, then the card address, and keeps route order", () => {
    assert.equal(
      fuelPointAddressLabel({ addressText: "  вул. Хрещатик, 10  ", title: "Клініка" }),
      "вул. Хрещатик, 10",
    );
    assert.equal(
      fuelPointAddressLabel({
        contactAddress: { city: "Одеса", addressText: "Kuznechna St, 49" },
        title: "Клініка",
      }),
      "Одеса, Kuznechna St, 49",
    );
    assert.equal(fuelPointAddressLabel({ title: "Клініка на Дерибасівській" }), "Клініка на Дерибасівській");
    assert.equal(
      fuelDayStreetsCell(["вул. Хрещатик, 10", "", "Одеса, Kuznechna St, 49"]),
      "вул. Хрещатик, 10 · Одеса, Kuznechna St, 49",
    );
  });
});

describe("fuel visit count", () => {
  it("warns when kilometres exist and the live completed count is zero", () => {
    assert.deepEqual(
      fuelVisitCountNotes({
        compensationKm: 68.5,
        completedVisitCount: 0,
        storedVisitCount: 0,
        frozen: true,
      }),
      ["km_without_visits"],
    );
  });

  it("shows the live count beside a frozen zero after a visit is added", () => {
    assert.deepEqual(
      fuelVisitCountNotes({
        compensationKm: 68.5,
        completedVisitCount: 1,
        storedVisitCount: 0,
        frozen: true,
      }),
      ["visit_count_stale"],
    );
  });

  it("does not flag a draft whose stored count already matches", () => {
    assert.deepEqual(
      fuelVisitCountNotes({
        compensationKm: 10,
        completedVisitCount: 2,
        storedVisitCount: 2,
        frozen: false,
      }),
      [],
    );
  });
});

describe("fuel table warnings", () => {
  it("keeps an empty draft and a future day free of the visit sign", () => {
    assert.deepEqual(
      visibleFuelWarnings(
        [
          "insufficient_completed_visits",
          "compensation_review_required",
          "gps_track_unavailable",
          "route_anchors_not_configured",
        ],
        { completedVisitCount: 0, compensationKm: null },
      ),
      [],
    );
  });

  it("does not call a refuel without a route a visit error", () => {
    assert.deepEqual(
      visibleFuelWarnings(
        ["insufficient_completed_visits", "compensation_review_required", "gps_track_unavailable"],
        { completedVisitCount: 0, compensationKm: null },
      ),
      [],
    );
  });

  it("keeps the anchor note only when kilometres were calculated", () => {
    assert.deepEqual(
      visibleFuelWarnings(["route_anchors_not_configured"], {
        completedVisitCount: 3,
        compensationKm: null,
      }),
      [],
    );
    assert.deepEqual(
      visibleFuelWarnings(["route_anchors_not_configured"], {
        completedVisitCount: 3,
        compensationKm: 45.4,
      }),
      ["route_anchors_not_configured"],
    );
  });
});

describe("visit belongs to one fuel day", () => {
  it("startsAt 12.11 accepted by the server on 01.12 stays on 12.11", () => {
    const days = fuelRecalcDays({
      startsAt: new Date("2026-11-12T08:00:00.000Z"),
      completedAt: new Date("2026-12-01T09:00:00.000Z"),
    });
    assert.equal(days.dateStr, "2026-11-12");
    assert.equal(days.previousDateStr, "2026-12-01");
    assert.equal(
      shouldCreateFuelReport({
        createIfMissing: true,
        hasExisting: false,
        hasShift: false,
        hasVisits: true,
        hasRefuel: false,
      }),
      true,
    );
    assert.equal(
      shouldCreateFuelReport({
        createIfMissing: false,
        hasExisting: false,
        hasShift: false,
        hasVisits: false,
        hasRefuel: false,
      }),
      false,
    );
  });

  it("uses the client completion time and does not require server now", () => {
    const client = "2026-11-12T15:04:00.000Z";
    const parsed = parseClientCompletedAt(client, new Date("2026-12-01T10:00:00.000Z"));
    assert.equal(parsed?.toISOString(), client);
    assert.equal(parseClientCompletedAt("not-a-date"), null);
  });

  it("opening December does not create a draft without a shift, visits, or refuel", () => {
    assert.equal(
      shouldCreateFuelReport({
        createIfMissing: false,
        hasExisting: false,
        hasShift: false,
        hasVisits: false,
        hasRefuel: false,
      }),
      false,
    );
  });

  it("a submitted day is not copied when the visit later sits in another completedAt window", () => {
    const stored = ["visit-nov"];
    const liveSameDay = ["visit-nov"];
    assert.equal(shouldMarkReportStale("SUBMITTED", stored, liveSameDay), false);
    const otherDayLive = visitsForDraftSnapshot(["visit-nov"], new Set(stored));
    assert.deepEqual(otherDayLive, []);
    assert.equal(shouldMarkReportStale("SUBMITTED", stored, []), true);
    assert.equal(shouldMarkReportStale("DRAFT", stored, []), false);
  });
});

describe("fuel day merge before payout", () => {
  it("writes 02.11 and 03.11 ids before merging and does not merge different routes with 45.4 km", () => {
    const rejected = row({
      id: "report-02",
      date: new Date("2026-11-02T00:00:00.000Z"),
      shiftId: "shift-a",
      status: "REJECTED",
      visitIds: ["v1", "v2", "v3"],
      compensationKm: 45.4,
      amountEstimated: 386.17,
    });
    const submitted = row({
      id: "report-03",
      date: new Date("2026-11-03T00:00:00.000Z"),
      shiftId: "shift-a",
      status: "SUBMITTED",
      visitIds: ["v1", "v2", "v3", "v4", "v5", "v6"],
      compensationKm: 45.4,
      amountEstimated: 403.61,
      refuelIds: ["refuel-1"],
    });
    const audits = auditNovemberSecondAndThird([rejected, submitted]);
    assert.equal(audits.length, 2);
    assert.match(audits[0]!, /id=report-02/);
    assert.match(audits[0]!, /shiftId=shift-a/);
    assert.match(audits[0]!, /visitIds=v1,v2,v3/);
    assert.match(audits[0]!, /amount=386.17/);
    assert.match(audits[1]!, /id=report-03/);
    assert.match(audits[1]!, /visitIds=v1,v2,v3,v4,v5,v6/);
    assert.match(audits[1]!, /amount=403.61/);
    assert.deepEqual(planSameKyivDayMerges([rejected, submitted]), []);
    assert.deepEqual(
      planCrossDateSameCalculation([rejected, submitted], {
        v1: "2026-11-02",
        v2: "2026-11-02",
        v3: "2026-11-02",
      }),
      [],
    );
  });

  it("merges two timestamps of 02.11 and keeps Submitted over Rejected", () => {
    const rejected = row({
      id: "twin-rejected",
      date: new Date("2026-11-02T00:00:00.000Z"),
      shiftId: "shift-a",
      status: "REJECTED",
      visitIds: ["v1", "v2"],
      refuelIds: ["fuel-1"],
      amountEstimated: 10,
    });
    const submitted = row({
      id: "twin-submitted",
      date: new Date("2026-11-01T22:00:00.000Z"),
      shiftId: "shift-a",
      status: "SUBMITTED",
      visitIds: ["v2", "v1"],
      refuelIds: [],
      amountEstimated: 12,
    });
    const audits = auditNovemberSecondAndThird([rejected, submitted]);
    assert.equal(audits.length, 2);
    const [plan] = planSameKyivDayMerges([rejected, submitted]);
    assert.equal(plan?.keepId, "twin-submitted");
    assert.deepEqual(plan?.dropIds, ["twin-rejected"]);
    assert.deepEqual(plan?.refuelIdsToMove, ["fuel-1"]);
    assert.equal(kyivCalendarDayYmd(rejected.date), kyivCalendarDayYmd(submitted.date));
  });

  it("returns a call day on 01.12 to startsAt and does not pay it", () => {
    const action = misplacedFuelDayAction({
      status: "SUBMITTED",
      visitIds: ["v-nov"],
      refuelCount: 0,
      hasFieldShift: false,
      hasVisitBelongingToDay: false,
      reportKyivDay: "2026-12-01",
      visitFuelDayById: { "v-nov": "2026-11-12" },
    });
    assert.equal(action, "delete");
    assert.equal(
      misplacedFuelDayAction({
        status: "SUBMITTED",
        visitIds: ["v-nov"],
        refuelCount: 1,
        hasFieldShift: false,
        hasVisitBelongingToDay: false,
        reportKyivDay: "2026-12-01",
        visitFuelDayById: { "v-nov": "2026-11-12" },
      }),
      "clear_compensation",
    );
    assert.equal(
      misplacedFuelDayAction({
        status: "PAID",
        visitIds: ["v-nov"],
        refuelCount: 0,
        hasFieldShift: false,
        hasVisitBelongingToDay: false,
        reportKyivDay: "2026-12-01",
        visitFuelDayById: { "v-nov": "2026-11-12" },
      }),
      "skip",
    );
    assert.equal(
      misplacedFuelDayAction({
        status: "DRAFT",
        visitIds: ["v-dec"],
        refuelCount: 0,
        hasFieldShift: true,
        hasVisitBelongingToDay: false,
        reportKyivDay: "2026-12-01",
        visitFuelDayById: { "v-dec": "2026-11-12" },
      }),
      "skip",
    );
  });

  it("an empty draft from opening the month can be removed", () => {
    assert.equal(
      isEmptyFuelDraft({
        status: "DRAFT",
        visitIds: [],
        refuelCount: 0,
        compensationKm: null,
        amountEstimated: null,
        managerNote: null,
        hasFieldShift: false,
        hasVisitBelongingToDay: false,
      }),
      true,
    );
  });
});

describe("delete fuel day", () => {
  it("manager deletes own draft and cannot delete a submitted day", () => {
    assert.deepEqual(
      decideFuelDayDelete({
        isOwner: true,
        isSupervisor: false,
        status: "DRAFT",
        refuelCount: 0,
        duplicate: false,
        empty: false,
      }),
      { ok: true, transfer: false },
    );
    assert.equal(
      decideFuelDayDelete({
        isOwner: true,
        isSupervisor: false,
        status: "SUBMITTED",
        refuelCount: 0,
        duplicate: false,
        empty: false,
      }).ok,
      false,
    );
  });

  it("a refuel blocks deletion until an explicit transfer", () => {
    assert.equal(
      decideFuelDayDelete({
        isOwner: true,
        isSupervisor: false,
        status: "DRAFT",
        refuelCount: 1,
        duplicate: false,
        empty: false,
        transferTo: "2026-11-04",
      }).ok,
      false,
    );
    assert.deepEqual(
      decideFuelDayDelete({
        isOwner: false,
        isSupervisor: true,
        status: "DRAFT",
        refuelCount: 1,
        duplicate: true,
        empty: false,
        transferTo: "2026-11-04",
      }),
      { ok: true, transfer: true },
    );
  });

  it("a lead removes a duplicate or an empty draft, not a filled day", () => {
    assert.equal(
      decideFuelDayDelete({
        isOwner: false,
        isSupervisor: true,
        status: "DRAFT",
        refuelCount: 0,
        duplicate: false,
        empty: true,
      }).ok,
      true,
    );
    assert.equal(
      decideFuelDayDelete({
        isOwner: false,
        isSupervisor: true,
        status: "REJECTED",
        refuelCount: 0,
        duplicate: false,
        empty: false,
      }).ok,
      false,
    );
  });
});
