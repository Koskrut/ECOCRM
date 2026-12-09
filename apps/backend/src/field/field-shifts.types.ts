export type FieldShiftLastSample = {
  lat: number;
  lng: number;
  accuracyM: number | null;
  clientRecordedAt: string;
};

export type FieldShiftCurrentVisit = {
  id: string;
  title: string | null;
  status: string;
};

export type FieldTeamDevicePresence = {
  appState: "ACTIVE" | "BACKGROUND" | "INACTIVE" | null;
  trackingMode: "background" | "foreground" | "none" | null;
  lastSeenAt: string | null;
};

export type FieldTeamGpsStatus = "ok" | "stale" | "none" | "disabled" | "stationary";

export type FieldTeamGpsWarning = "region_mismatch" | "empty_track" | null;

export type FieldTeamTrackingRestartReason =
  | "os_kill"
  | "tier_change"
  | "appstate"
  | "watchdog"
  | "manual";

export type FieldTeamTrackingRestart = {
  lastRestartAt: string | null;
  restartCountToday: number;
  lastRestartReason: FieldTeamTrackingRestartReason | null;
};

export type FieldTeamTrackingTelemetry = {
  appLastSeenAt: string | null;
  nativeLastSeenAt: string | null;
  lastGpsCapturedAt: string | null;
  lastServerAcceptAt: string | null;
  trackingHealthState: string | null;
  derivedHealthState: string;
};

export type FieldShiftTeamItem = {
  shift: {
    id: string;
    ownerId: string;
    date: string;
    status: string;
    startedAt: string;
    endedAt: string | null;
    trackingEnabled: boolean;
    plannedDistanceKm: number | null;
    mobilityMode?: "CAR" | "WALK_TRANSIT";
    mobilityNote?: string | null;
  };
  owner: { id: string; fullName: string; email: string };
  lastSample: FieldShiftLastSample | null;
  sampleCountToday: number;
  currentVisit: FieldShiftCurrentVisit | null;
  device: FieldTeamDevicePresence | null;
  gpsStatus: FieldTeamGpsStatus;
  /**
   * When gpsStatus is "stationary": clientRecordedAt of the last accepted sample
   * (when the manager started standing still). Computed — no schema column.
   */
  stationarySince: string | null;
  /** Dirty abroad/mock samples or nothing left after sanitize. */
  gpsWarning: FieldTeamGpsWarning;
  trackingRestart: FieldTeamTrackingRestart | null;
  trackingTelemetry: FieldTeamTrackingTelemetry | null;
  appVersion?: string | null;
  trackingSource?: string | null;
  manufacturer?: string | null;
  /** @deprecated use trackingTelemetry — alias for clients expecting `telemetry` (0.2.150) */
  telemetry?: FieldTeamTrackingTelemetry | null;
};
