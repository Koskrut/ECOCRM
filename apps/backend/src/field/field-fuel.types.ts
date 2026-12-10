export type FuelVisitSnapshotRow = {
  id: string;
  title: string | null;
  completedAt: string | null;
  lat: number | null;
  lng: number | null;
  startGpsVerification: string | null;
  completeGpsVerification: string | null;
  includedInRoute: boolean;
  hasCoordinates: boolean;
};

/** Non-client day stop included in fact road (not counted in visitCount). */
export type FuelErrandSnapshotRow = {
  id: string;
  kind: "POINT" | "HOME";
  label: string;
  addressText: string | null;
  completedAt: string | null;
  lat: number;
  lng: number;
  completeGpsVerification: string | null;
};

export type FuelRouteAnchorsSnapshot = {
  startLabel: string | null;
  endLabel: string | null;
  hasExplicitStart: boolean;
  hasExplicitEnd: boolean;
  usesSettingsAnchors: boolean;
};

export type TrackMetricsSource = "track" | "track_fallback" | "none";

/** Payout source for compensationKm. planned is a legacy snapshot; new rows are fact_gps or fact_visits. */
export type FuelCompensationFactKind = "planned" | "fact_gps" | "fact_visits" | "none";

export type FuelCalculationSnapshot = {
  visits: FuelVisitSnapshotRow[];
  /** Completed errands that stretch the visits road / GPS sanity check. */
  errands?: FuelErrandSnapshotRow[];
  plannedMetricsSource: string | null;
  /** Legacy: fact by completed visits order. */
  factMetricsSource: string | null;
  factVisitsMetricsSource?: string | null;
  factGpsMetricsSource?: string | null;
  /** fact_gps | fact_visits | none. planned remains on rows saved before GPS payout. */
  compensationFactKind?: FuelCompensationFactKind;
  /** Policy id, e.g. plan_primary_gps_display. */
  payoutPolicy?: string;
  /** Policy version so DRAFT migrates when payout rules change. */
  payoutPolicyVersion?: string;
  /** Audit: why this km was chosen. */
  payoutReason?: string | null;
  /** DONE plan stops counted toward planned payout. */
  payoutConfirmedStopCount?: number;
  /** Total route-plan stops for the day. */
  payoutPlanStopCount?: number;
  /** GPS track distance (km), regardless of payout source. */
  trackKm?: number | null;
  /** Raw filtered polyline before road snap (km). */
  rawPolylineDistanceKm?: number | null;
  /** OSRM-snapped track distance (km). */
  snappedTrackDistanceKm?: number | null;
  /** When road snap failed (loop collapse, etc.). */
  snapFailureReason?: string | null;
  trackMetricsSource?: TrackMetricsSource;
  /** Visit-order route distance (km), reference / floor. */
  visitRouteKm?: number | null;
  /** visits × CAP for the day (v3). */
  gpsCapKm?: number | null;
  /** Whether snapped GPS was usable for v3 money. */
  gpsUsable?: boolean;
  /** Trash-hole reason when GPS was excluded from money. */
  gpsExcludedReason?: string | null;
  /** Why GPS was not used when falling back to visits (hard reject). */
  compensationIneligibleReason?: string | null;
  /** 0–1 GPS coverage of shift duration. */
  coverageRatio?: number | null;
  routeAnchors?: FuelRouteAnchorsSnapshot;
  /** Samples kept after geo + reanchor + relative filter. */
  filteredSampleCount?: number;
  /** Reject reason counts from sanitizeGpsTrack. */
  droppedReasons?: Record<string, number>;
  /** True when GPS filter reanchored during the day. */
  reanchorUsed?: boolean;
  /** Soft / product warnings (low coverage payout, planned outlier, …). */
  warnings?: string[];
  /** Planned km kept for display but marked unreliable. */
  plannedKmDegraded?: boolean;
  /** Completed visits that have coordinates and can affect kilometres. */
  routableVisitCount?: number;
  /** UAH/L used for this day's estimate. Receipt price, else the profile fallback. */
  fuelPricePerLiter?: number | null;
  fuelPriceSource?: "receipt" | "profile" | "none";
  /** Kyiv day of the receipt whose price applies, when source is receipt. */
  fuelPriceReceiptDate?: string | null;
};

export function resolveTrackMetricsSource(
  source: string | null | undefined,
): TrackMetricsSource {
  if (source === "osrm" || source === "google") return "track";
  if (source === "raw_gps" || source === "fallback") return "track_fallback";
  return "none";
}
