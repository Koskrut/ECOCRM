import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isFrozenFuelStatus } from "../field-fuel-day";
import {
  collectFuelGpsWarnings,
  confirmedPlanVisitIds,
  extraDoneVisitIds,
  fuelWarningLightsTriangle,
  selectCompensationPayout,
  type CompensationPayoutInput,
} from "../field-fuel.payout.util";

const plan8 = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];

describe("confirmedPlanVisitIds / extraDoneVisitIds (informational)", () => {
  it("preserves plan order for confirmed subset", () => {
    assert.deepEqual(confirmedPlanVisitIds(plan8, ["p3", "p1", "x"]), ["p1", "p3"]);
  });

  it("lists DONE outside the plan as extras", () => {
    assert.deepEqual(extraDoneVisitIds(plan8, ["p1", "adhoc"]), ["adhoc"]);
  });
});

function carDay(partial: Partial<CompensationPayoutInput>): CompensationPayoutInput {
  return {
    mobilityMode: "CAR",
    plannedKm: null,
    plannedDegraded: false,
    plannedSource: "osrm",
    visitRouteKm: null,
    planVisitIds: [],
    doneVisitIds: [],
    hasTrackingEnabledShift: true,
    filteredSampleCount: 200,
    coverageRatio: 0.9,
    snappedTrackDistanceKm: null,
    ...partial,
  };
}

describe("selectCompensationPayout gps primary", () => {
  it("errand-stretched visit road keeps a longer GPS track under 1.35×", () => {
    // 60/40 = 1.5 → reject; with errand road 52 km, 60/52 ≈ 1.15 → accept GPS.
    const withoutErrand = selectCompensationPayout(
      carDay({
        plannedKm: 40,
        visitRouteKm: 40,
        snappedTrackDistanceKm: 60,
        planVisitIds: ["a", "b"],
        doneVisitIds: ["a", "b"],
      }),
    );
    assert.equal(withoutErrand.kind, "fact_visits");
    assert.ok(withoutErrand.warnings.includes("gps_implausibly_long_vs_visits"));

    const withErrand = selectCompensationPayout(
      carDay({
        plannedKm: 40,
        visitRouteKm: 52,
        snappedTrackDistanceKm: 60,
        planVisitIds: ["a", "b"],
        doneVisitIds: ["a", "b"],
      }),
    );
    assert.equal(withErrand.kind, "fact_gps");
    assert.equal(withErrand.compensationKm, 60);
  });

  it("WALK_TRANSIT → none even with a whole track", () => {
    const r = selectCompensationPayout(
      carDay({
        mobilityMode: "WALK_TRANSIT",
        plannedKm: 119,
        visitRouteKm: 119,
        snappedTrackDistanceKm: 40,
        planVisitIds: ["a"],
        doneVisitIds: ["a"],
      }),
    );
    assert.equal(r.kind, "none");
    assert.equal(r.compensationKm, null);
    assert.equal(r.payoutReason, "none_non_vehicle_day");
  });

  it("Бояркова 02.11: whole 18.1 km track, not the 68.5 plan, with 0 visits", () => {
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 68.5,
        snappedTrackDistanceKm: 18.1,
        visitRouteKm: null,
        doneVisitIds: [],
      }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 18.1);
    assert.equal(r.payoutReason, "fact_gps_whole_track");
    assert.notEqual(r.compensationKm, 68.5);
  });

  it("Бояркова 24.11: holey 3.5 km track keeps the ~80 km visit road", () => {
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 90,
        snappedTrackDistanceKm: 3.5,
        visitRouteKm: 80,
        coverageRatio: 0.4,
      }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 80);
    assert.equal(r.payoutReason, "fact_visits_holey_track:gps_low_coverage");
    assert.ok(r.warnings.includes("gps_low_coverage"));
    assert.notEqual(r.compensationKm, 0);
    assert.notEqual(r.compensationKm, 3.5);
  });

  it("Бояркова 27.11: whole 86.8 km track with 0 visits is paid", () => {
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 40,
        snappedTrackDistanceKm: 86.8,
        visitRouteKm: null,
        coverageRatio: 0.85,
        doneVisitIds: [],
      }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 86.8);
    assert.equal(r.payoutReason, "fact_gps_whole_track");
  });

  it("Бояркова 27.11: low coverage or a collapsed loop does not pay 86.8", () => {
    const low = selectCompensationPayout(
      carDay({
        snappedTrackDistanceKm: 86.8,
        visitRouteKm: 4.2,
        coverageRatio: 0.5,
      }),
    );
    assert.equal(low.kind, "fact_visits");
    assert.equal(low.compensationKm, 4.2);
    assert.match(low.payoutReason, /^fact_visits_holey_track:/);

    const loop = selectCompensationPayout(
      carDay({
        snappedTrackDistanceKm: 86.8,
        visitRouteKm: 4.2,
        coverageRatio: 0.95,
        snapFailureReason: "gps_snap_loop_collapse",
      }),
    );
    assert.equal(loop.compensationKm, 4.2);
    assert.equal(loop.payoutReason, "fact_visits_holey_track:gps_snap_loop_collapse");
  });

  it("Расходчикова 06.11: whole 20 km track, not the 123 km plan", () => {
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 123,
        snappedTrackDistanceKm: 20,
        visitRouteKm: null,
      }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 20);
    assert.notEqual(r.compensationKm, 123);
  });

  it("Расходчикова 10.11: whole 81 km track, not the 272 km plan", () => {
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 272,
        snappedTrackDistanceKm: 81,
        visitRouteKm: 70,
        planVisitIds: plan8,
        doneVisitIds: plan8,
      }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 81);
    assert.notEqual(r.compensationKm, 272);
  });

  it("Бандура month shape: whole days sum to the track, not the plan", () => {
    const days = [
      { snapped: 400, plan: 520 },
      { snapped: 300, plan: 410 },
      { snapped: 321, plan: 390 },
    ];
    const paid = days.reduce(
      (sum, day) =>
        sum +
        (selectCompensationPayout(
          carDay({ plannedKm: day.plan, snappedTrackDistanceKm: day.snapped, visitRouteKm: day.snapped }),
        ).compensationKm ?? 0),
      0,
    );
    assert.equal(paid, 1021);
    assert.notEqual(
      paid,
      days.reduce((sum, day) => sum + day.plan, 0),
    );
  });

  it("a day with no points and no track gets no kilometres", () => {
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 55,
        hasTrackingEnabledShift: false,
        filteredSampleCount: 0,
        snappedTrackDistanceKm: null,
        visitRouteKm: null,
        coverageRatio: null,
      }),
    );
    assert.equal(r.kind, "none");
    assert.equal(r.compensationKm, null);
    assert.ok(r.warnings.includes("compensation_review_required"));
  });

  it("a valid plan is not compensationKm", () => {
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 119,
        plannedSource: "osrm",
        visitRouteKm: 26.5,
        snappedTrackDistanceKm: null,
        hasTrackingEnabledShift: false,
        planVisitIds: ["v1"],
        doneVisitIds: ["v1"],
      }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 26.5);
    assert.notEqual(r.payoutReason, "planned_osrm_full");
  });

  it("paying the visit road does not light the table triangle by itself", () => {
    const r = selectCompensationPayout(
      carDay({
        snappedTrackDistanceKm: 3.5,
        visitRouteKm: 80,
        coverageRatio: 0.4,
      }),
    );
    assert.ok(r.warnings.length > 0);
    assert.equal(r.warnings.every((code) => !fuelWarningLightsTriangle(code)), true);
  });
});

describe("frozen fuel rows keep their kilometres", () => {
  it("SUBMITTED, APPROVED and PAID are not policy-recalculated", () => {
    for (const status of ["SUBMITTED", "APPROVED", "PAID"]) {
      assert.equal(isFrozenFuelStatus(status), true);
    }
    assert.equal(isFrozenFuelStatus("DRAFT"), false);
    assert.equal(isFrozenFuelStatus("REJECTED"), false);
  });
});

describe("collectFuelGpsWarnings", () => {
  it("contradiction and loop collapse are warnings only", () => {
    const w = collectFuelGpsWarnings({
      hasTrackingEnabledShift: true,
      filteredSampleCount: 800,
      rawPolylineDistanceKm: 140,
      coverageRatio: 0.9,
      snappedTrackDistanceKm: 68.9,
      visitRouteDistanceKm: 119,
      snapFailureReason: "gps_snap_loop_collapse",
      visitTrackContradiction: true,
    });
    assert.ok(w.includes("gps_snap_loop_collapse"));
    assert.ok(w.includes("visit_closed_off_address_unconfirmed"));
  });
});
