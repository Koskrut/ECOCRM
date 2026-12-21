import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isFrozenFuelStatus } from "../field-fuel-day";
import {
  collectFuelGpsWarnings,
  confirmedPlanVisitIds,
  extraDoneVisitIds,
  fuelWarningLightsTriangle,
  FUEL_GPS_OVER_VISITS_CAP_RATIO,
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

describe("selectCompensationPayout visits_floor_gps_capped_v4_1", () => {
  it("GPS below visits → visits floor (04.12 shape)", () => {
    const r = selectCompensationPayout(
      carDay({ visitRouteKm: 17.9, snappedTrackDistanceKm: 16.7 }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 17.9);
    assert.equal(r.payoutReason, "fact_visits_floor");
  });

  it("GPS above visits within cap → GPS (08.12 shape)", () => {
    const r = selectCompensationPayout(
      carDay({ visitRouteKm: 21.7, snappedTrackDistanceKm: 24.6 }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 24.6);
    assert.equal(r.payoutReason, "fact_gps_over_visits");
  });

  it("short city day: GPS within visits+15 even above ×1.35 (Колосова shape)", () => {
    // visits 2.4 × 1.35 = 3.2, but abs cap = 17.4 → pay full 9.5 GPS
    const r = selectCompensationPayout(
      carDay({ visitRouteKm: 2.4, snappedTrackDistanceKm: 9.5 }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 9.5);
    assert.equal(r.payoutReason, "fact_gps_over_visits");
    assert.equal(r.gpsCapKm, 17.4);
  });

  it("GPS above max(visits×1.35, visits+15) → capped + warning", () => {
    // visits 7.3 → ratio 9.9, abs 22.3 → cap 22.3; gps 30 → capped at 22.3
    const r = selectCompensationPayout(
      carDay({ visitRouteKm: 7.3, snappedTrackDistanceKm: 30 }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 22.3);
    assert.equal(r.payoutReason, "fact_gps_capped");
    assert.ok(r.warnings.includes("gps_capped_over_visits"));
    assert.equal(r.gpsCapKm, 22.3);
  });

  it("Lima-inflated visits vs sane GPS → pay GPS + triangle warning", () => {
    const r = selectCompensationPayout(
      carDay({ visitRouteKm: 1026.3, snappedTrackDistanceKm: 9.5 }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 9.5);
    assert.equal(r.payoutReason, "fact_gps_vs_inflated_visits");
    assert.ok(r.warnings.includes("visits_route_implausibly_long_vs_gps"));
    assert.equal(fuelWarningLightsTriangle("visits_route_implausibly_long_vs_gps"), true);
  });

  it("compensationKm > 600 adds review warning without zeroing", () => {
    const r = selectCompensationPayout(
      carDay({
        visitRouteKm: 650,
        snappedTrackDistanceKm: null,
        hasTrackingEnabledShift: false,
        filteredSampleCount: 0,
      }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 650);
    assert.ok(r.warnings.includes("compensation_km_review_required"));
    assert.ok(r.warnings.includes("visits_only_route_review_required"));
    assert.equal(fuelWarningLightsTriangle("compensation_km_review_required"), true);
  });

  it("visits-only 1026 without GPS keeps km and lights review", () => {
    const r = selectCompensationPayout(
      carDay({
        visitRouteKm: 1026.3,
        snappedTrackDistanceKm: null,
        hasTrackingEnabledShift: false,
        filteredSampleCount: 0,
      }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 1026.3);
    assert.ok(r.warnings.includes("visits_only_route_review_required"));
    assert.equal(fuelWarningLightsTriangle("visits_only_route_review_required"), true);
  });

  it("visits-only 40 km without GPS has no visits-only review warning", () => {
    const r = selectCompensationPayout(
      carDay({
        visitRouteKm: 40,
        snappedTrackDistanceKm: null,
        hasTrackingEnabledShift: false,
        filteredSampleCount: 0,
      }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 40);
    assert.equal(r.warnings.includes("visits_only_route_review_required"), false);
  });

  it("GPS far from day stops → visits floor + triangle", () => {
    const r = selectCompensationPayout(
      carDay({
        visitRouteKm: 12,
        snappedTrackDistanceKm: 18,
        gpsFarFromDayStops: true,
      }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 12);
    assert.equal(r.gpsUsable, false);
    assert.equal(r.gpsExcludedReason, "gps_far_from_day_stops");
    assert.ok(r.warnings.includes("gps_far_from_day_stops"));
    assert.equal(fuelWarningLightsTriangle("gps_far_from_day_stops"), true);
  });

  it("track_too_short → visits floor with hole suffix", () => {
    const r = selectCompensationPayout(
      carDay({
        visitRouteKm: 37.6,
        snappedTrackDistanceKm: 0.3,
        filteredSampleCount: 200,
      }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 37.6);
    assert.equal(r.payoutReason, "fact_visits_floor:track_too_short");
    assert.equal(r.gpsUsable, false);
  });

  it("loop collapse → visits floor, GPS excluded", () => {
    const r = selectCompensationPayout(
      carDay({
        visitRouteKm: 20,
        snappedTrackDistanceKm: 50,
        snapFailureReason: "gps_snap_loop_collapse",
      }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 20);
    assert.equal(r.payoutReason, "fact_visits_floor:gps_snap_loop_collapse");
  });

  it("low coverage no longer excludes GPS when GPS > visits", () => {
    const r = selectCompensationPayout(
      carDay({
        visitRouteKm: 25,
        snappedTrackDistanceKm: 30,
        coverageRatio: 0.4,
      }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 30);
    assert.equal(r.payoutReason, "fact_gps_over_visits");
    assert.equal(r.gpsUsable, true);
  });

  it("no visits + whole track → fact_gps_whole_track", () => {
    const r = selectCompensationPayout(
      carDay({ visitRouteKm: null, snappedTrackDistanceKm: 12.0 }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 12.0);
    assert.equal(r.payoutReason, "fact_gps_whole_track");
  });

  it("nothing usable → review required", () => {
    const r = selectCompensationPayout(
      carDay({
        visitRouteKm: null,
        snappedTrackDistanceKm: null,
        hasTrackingEnabledShift: false,
        filteredSampleCount: 0,
      }),
    );
    assert.equal(r.kind, "none");
    assert.equal(r.compensationKm, null);
    assert.ok(r.warnings.includes("compensation_review_required"));
  });

  it("WALK_TRANSIT → none", () => {
    const r = selectCompensationPayout(
      carDay({
        mobilityMode: "WALK_TRANSIT",
        visitRouteKm: 20,
        snappedTrackDistanceKm: 20,
      }),
    );
    assert.equal(r.kind, "none");
    assert.equal(r.compensationKm, null);
    assert.equal(r.payoutReason, "none_non_vehicle_day");
  });

  it("exact CAP boundary is over_visits, not capped", () => {
    const r = selectCompensationPayout(
      carDay({ visitRouteKm: 10, snappedTrackDistanceKm: 13.5 }),
    );
    assert.equal(FUEL_GPS_OVER_VISITS_CAP_RATIO, 1.35);
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 13.5);
    assert.equal(r.payoutReason, "fact_gps_over_visits");
  });

  it("v2 regress: visits larger than GPS pays visits (was GPS-primary)", () => {
    const r = selectCompensationPayout(
      carDay({ visitRouteKm: 78.9, snappedTrackDistanceKm: 43.3 }),
    );
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 78.9);
    assert.equal(r.payoutReason, "fact_visits_floor");
  });

  it("errand-stretched road: GPS within 1.35× still paid", () => {
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 40,
        visitRouteKm: 52,
        snappedTrackDistanceKm: 60,
        planVisitIds: ["a", "b"],
        doneVisitIds: ["a", "b"],
      }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 60);
    assert.equal(r.payoutReason, "fact_gps_over_visits");
  });

  it("GPS above max(visits×1.35, visits+15) without errand stretch is capped", () => {
    // visits 40 → ratio 54, abs 55 → cap 55; gps 60 → capped
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 40,
        visitRouteKm: 40,
        snappedTrackDistanceKm: 60,
        planVisitIds: ["a", "b"],
        doneVisitIds: ["a", "b"],
      }),
    );
    assert.equal(r.kind, "fact_gps");
    assert.equal(r.compensationKm, 55);
    assert.equal(r.payoutReason, "fact_gps_capped");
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

  it("Бояркова 24.11: short GPS with low coverage keeps visits floor", () => {
    const r = selectCompensationPayout(
      carDay({
        plannedKm: 90,
        snappedTrackDistanceKm: 3.5,
        visitRouteKm: 80,
        coverageRatio: 0.4,
      }),
    );
    // 3.5 < 80 → visits floor; low coverage does not exclude but GPS is below floor
    assert.equal(r.kind, "fact_visits");
    assert.equal(r.compensationKm, 80);
    assert.equal(r.payoutReason, "fact_visits_floor");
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
    assert.match(r.payoutReason, /^fact_visits_floor/);
  });

  it("paying the visit road does not light the table triangle by itself", () => {
    const r = selectCompensationPayout(
      carDay({
        snappedTrackDistanceKm: 3.5,
        visitRouteKm: 80,
        coverageRatio: 0.4,
      }),
    );
    assert.equal(
      r.warnings.every((code) => !fuelWarningLightsTriangle(code)),
      true,
    );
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
