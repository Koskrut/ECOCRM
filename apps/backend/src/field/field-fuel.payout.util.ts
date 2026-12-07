import {
  isTrackEligibleForCompensation,
  MIN_TRACK_COMPENSATION_KM,
  MIN_TRACK_COMPENSATION_SAMPLES,
  MIN_TRACK_COVERAGE_RATIO,
  MIN_VISIT_ROUTE_KM_FOR_SANITY,
  TRACK_END_GRACE_MIN,
  TRACK_VS_VISITS_MAX_RATIO,
  type TrackCompensationInput,
} from "../visits/route-routing.util";

/** Snapshot marker so getOrCreateDay migrates DRAFT/REJECTED onto GPS payout. */
export const FUEL_PAYOUT_POLICY = "gps_primary_visits_fallback";
/**
 * Whole snapped GPS track, otherwise the closed-visit+errand road. Plan km is display only.
 * Bump so DRAFT/REJECTED remigrate via getOrCreateDay. Frozen rows stay.
 * v2: completed route errands (post/school/home) join the visits road.
 */
export const FUEL_PAYOUT_POLICY_VERSION = "gps_primary_visits_fallback_v2";

/** Visit road of at least 2 km: a whole track is not shorter than half of it. */
const TRACK_VS_VISITS_MIN_RATIO = 0.5;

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
] as const;

const FUEL_HOLE_WARNING_SET = new Set<string>(FUEL_HOLE_WARNING_CODES);

export function fuelWarningLightsTriangle(code: string): boolean {
  return !FUEL_HOLE_WARNING_SET.has(code);
}

function kmUsable(km: number | null | undefined): km is number {
  return km != null && Number.isFinite(km) && km >= MIN_TRACK_COMPENSATION_KM;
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
 * Null when the snapped track is whole and can be paid.
 * Otherwise the first reason the track is holey or empty.
 * plannedKm is not an input: the morning plan never makes a track whole.
 */
export function wholeTrackHoleReason(input: CompensationPayoutInput): string | null {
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
 * Money:
 * - WALK_TRANSIT → none
 * - Whole snapped GPS track → fact_gps (fact_gps_whole_track)
 * - Holey or empty track with a visit road → fact_visits (fact_visits_holey_track + reason)
 * - Neither → null and compensation_review_required
 * plannedKm is stored for the morning picture and is never compensationKm.
 */
export function selectCompensationPayout(input: CompensationPayoutInput): CompensationPayoutResult {
  const planVisitIds = input.planVisitIds ?? [];
  const doneVisitIds = input.doneVisitIds ?? [];
  const confirmedIds = confirmedPlanVisitIds(planVisitIds, doneVisitIds);
  const counts = emptyCounts(planVisitIds, confirmedIds.length);

  if (input.mobilityMode === "WALK_TRANSIT") {
    return {
      kind: "none",
      compensationKm: null,
      payoutReason: "none_non_vehicle_day",
      warnings: ["non_vehicle_day"],
      ineligibleReason: "non_vehicle_day",
      ...counts,
    };
  }

  const hole = wholeTrackHoleReason(input);
  if (hole == null && input.snappedTrackDistanceKm != null) {
    return {
      kind: "fact_gps",
      compensationKm: input.snappedTrackDistanceKm,
      payoutReason: "fact_gps_whole_track",
      warnings: [],
      ineligibleReason: null,
      ...counts,
    };
  }

  if (kmUsable(input.visitRouteKm)) {
    const reason = hole ?? "no_tracking_shift";
    return {
      kind: "fact_visits",
      compensationKm: input.visitRouteKm,
      payoutReason: `fact_visits_holey_track:${reason}`,
      warnings: [reason],
      ineligibleReason: reason,
      ...counts,
    };
  }

  return {
    kind: "none",
    compensationKm: null,
    payoutReason: "none_no_track_no_visits",
    warnings: ["compensation_review_required"],
    ineligibleReason: hole ?? "compensation_unavailable",
    ...counts,
  };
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
