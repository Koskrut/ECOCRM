import {
  ABS_GPS_OVER_VISITS_ALLOWANCE_KM,
  COMPENSATION_KM_REVIEW_THRESHOLD,
  isTrackEligibleForCompensation,
  MIN_TRACK_COMPENSATION_KM,
  MIN_TRACK_COMPENSATION_SAMPLES,
  MIN_TRACK_COVERAGE_RATIO,
  MIN_VISIT_ROUTE_KM_FOR_SANITY,
  TRACK_END_GRACE_MIN,
  TRACK_VS_VISITS_MAX_RATIO,
  VISITS_ONLY_REVIEW_KM,
  VISITS_VS_GPS_ABS_DELTA_KM,
  VISITS_VS_GPS_MAX_RATIO,
  type TrackCompensationInput,
} from "../visits/route-routing.util";

/** Snapshot marker so getOrCreateDay migrates DRAFT/REJECTED onto the current payout. */
export const FUEL_PAYOUT_POLICY = "visits_floor_gps_capped_v4_1";
/**
 * v4.1: visits-only review above 250 km; GPS far from day stops excluded for money.
 * Bump so DRAFT/REJECTED remigrate via getOrCreateDay. Frozen rows stay.
 */
export const FUEL_PAYOUT_POLICY_VERSION = "visits_floor_gps_capped_v4_1";

/** Max GPS payout relative to the visits road (same number as TRACK_VS_VISITS_MAX_RATIO). */
export const FUEL_GPS_OVER_VISITS_CAP_RATIO = TRACK_VS_VISITS_MAX_RATIO;

export { ABS_GPS_OVER_VISITS_ALLOWANCE_KM, VISITS_ONLY_REVIEW_KM, VISITS_VS_GPS_MAX_RATIO };

/** Visit road of at least 2 km: a whole track is not shorter than half of it (audit hole). */
const TRACK_VS_VISITS_MIN_RATIO = 0.5;

/**
 * Hole reasons that make GPS unusable for money under v3/v4.
 * Soft holes (coverage / early end / vs-visits sanity) no longer exclude GPS.
 */
export const GPS_TRASH_HOLE_REASONS = [
  "gps_snap_loop_collapse",
  "no_tracking_shift",
  "insufficient_gps_samples",
  "track_too_short",
  "gps_far_from_day_stops",
] as const;

const GPS_TRASH_HOLE_SET = new Set<string>(GPS_TRASH_HOLE_REASONS);

/**
 * @deprecated Money path no longer uses DONE-guard. Kept for callers/tests that still
 * pass `requiresDoneVisit`; selector ignores it.
 */
export const FUEL_PLAN_PAYOUT_REQUIRES_DONE_VISIT = false;

export type FuelPayoutKind = "fact_gps" | "fact_visits" | "none";

export type CompensationPayoutResult = {
  kind: FuelPayoutKind;
  compensationKm: number | null;
  payoutReason: string;
  warnings: string[];
  ineligibleReason: string | null;
  /** Confirmed plan stops (DONE ∩ plan, plan order) — informational only. */
  confirmedStopCount: number;
  /** Total stops on the route plan — informational only. */
  planStopCount: number;
  /** Effective GPS cap when visits usable; else null. */
  gpsCapKm: number | null;
  gpsUsable: boolean;
  gpsExcludedReason: string | null;
};

export type CompensationPayoutInput = {
  mobilityMode?: "CAR" | "WALK_TRANSIT" | null;
  plannedKm: number | null;
  plannedDegraded: boolean;
  plannedSource: "osrm" | "fallback" | "none" | string;
  visitRouteKm: number | null;
  /** RoutePlan stop visit ids in position order. */
  planVisitIds: string[];
  /** DONE visit ids for the day (any order). Snapshot counts only. */
  doneVisitIds: string[];
  /** Ignored for money (v2.2 pays full plan). Kept for API compatibility. */
  partialPlanKm?: number | null;
  /** Ignored for money — warning via collectFuelGpsWarnings only. */
  visitTrackContradiction?: boolean;
  /** Ignored for money. */
  requiresDoneVisit?: boolean;
  hasTrackingEnabledShift?: boolean;
  filteredSampleCount?: number;
  coverageRatio?: number | null;
  /** OSRM match kilometres. Raw polyline is never paid. */
  snappedTrackDistanceKm?: number | null;
  snapFailureReason?: string | null;
  lastSampleAt?: Date | string | null;
  lastDoneVisitCompletedAt?: Date | string | null;
  /** Filtered track never closer than 50 km to any UA day stop. */
  gpsFarFromDayStops?: boolean;
};

/** GPS quality notes. They explain a holey track and do not by themselves mark the table row. */
export const FUEL_HOLE_WARNING_CODES = [
  "gps_low_coverage",
  "gps_low_coverage_partial_payout",
  "gps_ended_before_last_visit",
  "gps_ended_early_partial_payout",
  "insufficient_gps_samples",
  "gps_snap_loop_collapse",
  "gps_implausibly_short_vs_visits",
  "gps_implausibly_long_vs_visits",
  "no_tracking_shift",
  "track_too_short",
  "gps_track_too_short",
  "gps_track_unavailable",
  "gps_track_degraded",
  "gps_track_ineligible",
  "gps_partial_coverage",
  "gps_capped_over_visits",
] as const;

const FUEL_HOLE_WARNING_SET = new Set<string>(FUEL_HOLE_WARNING_CODES);

export function fuelWarningLightsTriangle(code: string): boolean {
  return !FUEL_HOLE_WARNING_SET.has(code);
}

function kmUsable(km: number | null | undefined): km is number {
  return km != null && Number.isFinite(km) && km >= MIN_TRACK_COMPENSATION_KM;
}

/** Round money kilometres to 0.1 km. */
export function roundCompensationKm(km: number): number {
  return Math.round(km * 10) / 10;
}

/** Cap for GPS above visits: max(visits×1.35, visits+15). */
export function gpsOverVisitsCapKm(visitsKm: number): number {
  const ratioCap = visitsKm * FUEL_GPS_OVER_VISITS_CAP_RATIO;
  const absCap = visitsKm + ABS_GPS_OVER_VISITS_ALLOWANCE_KM;
  return Math.max(ratioCap, absCap);
}

/** Visits road looks like OSRM edge snap (Lima) vs a sane GPS track. */
export function visitsRouteImplausiblyLongVsGps(
  visitsKm: number,
  gpsKm: number,
): boolean {
  if (!Number.isFinite(visitsKm) || !Number.isFinite(gpsKm) || gpsKm < MIN_TRACK_COMPENSATION_KM) {
    return false;
  }
  return visitsKm > gpsKm * VISITS_VS_GPS_MAX_RATIO && visitsKm - gpsKm > VISITS_VS_GPS_ABS_DELTA_KM;
}

function appendReviewThresholdWarning(warnings: string[], compensationKm: number | null): string[] {
  if (compensationKm != null && compensationKm > COMPENSATION_KM_REVIEW_THRESHOLD) {
    if (!warnings.includes("compensation_km_review_required")) {
      return [...warnings, "compensation_km_review_required"];
    }
  }
  return warnings;
}

/** @deprecated Selector no longer reads DONE-guard for money. */
export function planPayoutRequiresDoneVisit(): boolean {
  return false;
}

/** Plan stops that were DONE, preserving plan order. */
export function confirmedPlanVisitIds(planVisitIds: string[], doneVisitIds: string[]): string[] {
  const done = new Set(doneVisitIds);
  return planVisitIds.filter((id) => done.has(id));
}

/** DONE visits that are not on the route plan (adhoc / extras). */
export function extraDoneVisitIds(planVisitIds: string[], doneVisitIds: string[]): string[] {
  const plan = new Set(planVisitIds);
  return doneVisitIds.filter((id) => !plan.has(id));
}

function emptyCounts(planVisitIds: string[], confirmed: number): Pick<
  CompensationPayoutResult,
  "confirmedStopCount" | "planStopCount"
> {
  return {
    confirmedStopCount: confirmed,
    planStopCount: planVisitIds.length,
  };
}

function timeMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * Null when the snapped track is whole (audit / whole-track-only path).
 * Soft holes still returned for warnings; v4 money uses {@link assessGpsUsable} instead.
 */
export function wholeTrackHoleReason(input: CompensationPayoutInput): string | null {
  if (input.gpsFarFromDayStops) return "gps_far_from_day_stops";
  if (input.snapFailureReason === "gps_snap_loop_collapse") return "gps_snap_loop_collapse";
  if (!input.hasTrackingEnabledShift) return "no_tracking_shift";
  if ((input.filteredSampleCount ?? 0) < MIN_TRACK_COMPENSATION_SAMPLES) {
    return "insufficient_gps_samples";
  }
  const snapped = input.snappedTrackDistanceKm;
  if (snapped == null || !Number.isFinite(snapped) || snapped < MIN_TRACK_COMPENSATION_KM) {
    return "track_too_short";
  }
  const coverage = input.coverageRatio;
  if (coverage != null && Number.isFinite(coverage) && coverage < MIN_TRACK_COVERAGE_RATIO) {
    return "gps_low_coverage";
  }
  const lastSampleMs = timeMs(input.lastSampleAt);
  const lastDoneMs = timeMs(input.lastDoneVisitCompletedAt);
  if (
    lastSampleMs != null &&
    lastDoneMs != null &&
    lastSampleMs < lastDoneMs - TRACK_END_GRACE_MIN * 60_000
  ) {
    return "gps_ended_before_last_visit";
  }
  const visits = input.visitRouteKm;
  if (visits != null && Number.isFinite(visits) && visits >= MIN_VISIT_ROUTE_KM_FOR_SANITY) {
    if (snapped < visits * TRACK_VS_VISITS_MIN_RATIO) return "gps_implausibly_short_vs_visits";
    if (snapped > visits * TRACK_VS_VISITS_MAX_RATIO) return "gps_implausibly_long_vs_visits";
  }
  return null;
}

/**
 * GPS usable for v4 money: snapped ≥ 0.5 km and not a trash hole.
 * Soft holes (coverage / early end / vs-visits) do not exclude GPS.
 */
export function assessGpsUsable(input: CompensationPayoutInput): {
  usable: boolean;
  excludedReason: string | null;
  hole: string | null;
} {
  const hole = wholeTrackHoleReason(input);

  if (input.gpsFarFromDayStops) {
    return { usable: false, excludedReason: "gps_far_from_day_stops", hole };
  }
  if (input.snapFailureReason === "gps_snap_loop_collapse") {
    return { usable: false, excludedReason: "gps_snap_loop_collapse", hole };
  }
  if (!input.hasTrackingEnabledShift) {
    return { usable: false, excludedReason: "no_tracking_shift", hole };
  }
  if ((input.filteredSampleCount ?? 0) < MIN_TRACK_COMPENSATION_SAMPLES) {
    return { usable: false, excludedReason: "insufficient_gps_samples", hole };
  }
  const snapped = input.snappedTrackDistanceKm;
  if (snapped == null || !Number.isFinite(snapped) || snapped < MIN_TRACK_COMPENSATION_KM) {
    return { usable: false, excludedReason: "track_too_short", hole: hole ?? "track_too_short" };
  }
  if (hole != null && GPS_TRASH_HOLE_SET.has(hole)) {
    return { usable: false, excludedReason: hole, hole };
  }
  return { usable: true, excludedReason: null, hole };
}

/**
 * Money (v4.1):
 * - WALK_TRANSIT → none
 * - GPS far from all day stops → unusable (visits floor if visits exist)
 * - visits usable && gps usable:
 *     - visits ≫ gps (×3 and +20km) → pay gps, warn visits_route_implausibly_long_vs_gps
 *     - else max(visits, min(gps, max(visits×1.35, visits+15)))
 * - visits usable && !gps → visits; visits > 250 → visits_only_route_review_required
 * - !visits && whole track → gps
 * - else → null + compensation_review_required
 * plannedKm is never compensationKm.
 * compensationKm > 600 → extra compensation_km_review_required (triangle, amount kept).
 */
export function selectCompensationPayout(input: CompensationPayoutInput): CompensationPayoutResult {
  const planVisitIds = input.planVisitIds ?? [];
  const doneVisitIds = input.doneVisitIds ?? [];
  const confirmedIds = confirmedPlanVisitIds(planVisitIds, doneVisitIds);
  const counts = emptyCounts(planVisitIds, confirmedIds.length);

  const gps = assessGpsUsable(input);
  const visitsKm = kmUsable(input.visitRouteKm) ? input.visitRouteKm : null;
  const gpsCapKm = visitsKm != null ? roundCompensationKm(gpsOverVisitsCapKm(visitsKm)) : null;

  const baseMeta = {
    ...counts,
    gpsCapKm,
    gpsUsable: gps.usable,
    gpsExcludedReason: gps.excludedReason,
  };

  const finish = (result: CompensationPayoutResult): CompensationPayoutResult => ({
    ...result,
    warnings: appendReviewThresholdWarning(result.warnings, result.compensationKm),
  });

  if (input.mobilityMode === "WALK_TRANSIT") {
    return finish({
      kind: "none",
      compensationKm: null,
      payoutReason: "none_non_vehicle_day",
      warnings: ["non_vehicle_day"],
      ineligibleReason: "non_vehicle_day",
      ...baseMeta,
    });
  }

  if (visitsKm != null && gps.usable) {
    const gpsKm = input.snappedTrackDistanceKm as number;

    // Distrust Lima-inflated visit road when GPS is usable. Soft holes that are
    // themselves visit-vs-GPS ratios must not block this (they fire because visits are huge).
    // Coverage / early-end holes still keep the visits floor (incomplete track).
    const holeBlocksInflatedVisitsCheck =
      gps.hole != null &&
      gps.hole !== "gps_implausibly_short_vs_visits" &&
      gps.hole !== "gps_implausibly_long_vs_visits";
    if (!holeBlocksInflatedVisitsCheck && visitsRouteImplausiblyLongVsGps(visitsKm, gpsKm)) {
      return finish({
        kind: "fact_gps",
        compensationKm: roundCompensationKm(gpsKm),
        payoutReason: "fact_gps_vs_inflated_visits",
        warnings: ["visits_route_implausibly_long_vs_gps"],
        ineligibleReason: null,
        ...baseMeta,
      });
    }

    const cap = gpsOverVisitsCapKm(visitsKm);

    if (gpsKm > cap) {
      return finish({
        kind: "fact_gps",
        compensationKm: roundCompensationKm(cap),
        payoutReason: "fact_gps_capped",
        warnings: ["gps_capped_over_visits"],
        ineligibleReason: null,
        ...baseMeta,
      });
    }
    if (gpsKm > visitsKm) {
      return finish({
        kind: "fact_gps",
        compensationKm: roundCompensationKm(gpsKm),
        payoutReason: "fact_gps_over_visits",
        warnings: [],
        ineligibleReason: null,
        ...baseMeta,
      });
    }
    return finish({
      kind: "fact_visits",
      compensationKm: roundCompensationKm(visitsKm),
      payoutReason: "fact_visits_floor",
      warnings: gps.hole ? [gps.hole] : [],
      ineligibleReason: null,
      ...baseMeta,
    });
  }

  if (visitsKm != null && !gps.usable) {
    const reason = gps.excludedReason ?? gps.hole ?? "no_tracking_shift";
    const warnings = [reason];
    if (visitsKm > VISITS_ONLY_REVIEW_KM) {
      warnings.push("visits_only_route_review_required");
    }
    return finish({
      kind: "fact_visits",
      compensationKm: roundCompensationKm(visitsKm),
      payoutReason: `fact_visits_floor:${reason}`,
      warnings,
      ineligibleReason: reason,
      ...baseMeta,
    });
  }

  // No usable visits road — pay whole GPS track if it is whole (same as v2).
  const wholeTrackKm = input.snappedTrackDistanceKm;
  if (gps.hole == null && kmUsable(wholeTrackKm)) {
    return finish({
      kind: "fact_gps",
      compensationKm: roundCompensationKm(wholeTrackKm),
      payoutReason: "fact_gps_whole_track",
      warnings: [],
      ineligibleReason: null,
      ...baseMeta,
    });
  }

  return finish({
    kind: "none",
    compensationKm: null,
    payoutReason: "none_no_track_no_visits",
    warnings: ["compensation_review_required"],
    ineligibleReason: gps.excludedReason ?? gps.hole ?? "compensation_unavailable",
    ...baseMeta,
  });
}

/** GPS / audit issues for snapshot/UI — never change payout kind or km. */
export function collectFuelGpsWarnings(
  opts: TrackCompensationInput & {
    visitTrackContradiction?: boolean;
    factGpsSource?: string | null;
  },
): string[] {
  const warnings: string[] = [];
  if (opts.visitTrackContradiction) {
    warnings.push("visit_closed_off_address_unconfirmed");
  }
  if (opts.snapFailureReason === "gps_snap_loop_collapse") {
    warnings.push("gps_snap_loop_collapse");
  }
  if (opts.plannedKmWarning) {
    warnings.push(opts.plannedKmWarning);
  }

  const eligibility = isTrackEligibleForCompensation(opts);
  if (!eligibility.eligible && eligibility.reason) {
    warnings.push(eligibility.reason);
  }

  if (opts.factGpsSource === "none") {
    warnings.push("gps_track_unavailable");
  }

  return [...new Set(warnings)];
}
