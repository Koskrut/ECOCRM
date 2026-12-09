import {
  GPS_NONE_THRESHOLD_MS,
  GPS_STALE_THRESHOLD_MS,
  GPS_STATIONARY_MAX_MS,
  PRESENCE_ONLINE_THRESHOLD_MS,
} from "../presence/presence.constants";
import {
  deriveTrackingHealthState,
  formatTrackingTelemetry,
  type FieldTeamTrackingTelemetry,
  type TrackingTelemetryTimestamps,
} from "./field-tracking-telemetry";

export type { FieldTeamTrackingTelemetry, TrackingTelemetryTimestamps };
export { deriveTrackingHealthState };

/** Alias for team API — formats session row + shift context into supervisor telemetry. */
export function deriveTrackingTelemetry(
  row: Parameters<typeof formatTrackingTelemetry>[0],
  opts: Parameters<typeof formatTrackingTelemetry>[1],
): FieldTeamTrackingTelemetry | null {
  return formatTrackingTelemetry(row, opts);
}

export type GpsTeamStatus = "ok" | "stale" | "none" | "disabled" | "stationary";

export type AppPresenceState = "ACTIVE" | "BACKGROUND" | "INACTIVE";

export type TrackingModeValue = "background" | "foreground" | "none";

export type FieldTeamDevicePresence = {
  appState: AppPresenceState | null;
  trackingMode: TrackingModeValue | null;
  lastSeenAt: string | null;
};

export type DeriveGpsStatusOpts = {
  /** Native FGS heartbeat (preferred life signal). */
  nativeLastSeenAt?: Date | string | null;
  /** Session lastSeenAt fallback (JS heartbeat / telemetry bump). */
  lastSeenAt?: Date | string | null;
  /** Client-reported or derived health — SERVICE_DEAD / RECOVERY_FAILED block stationary. */
  trackingHealthState?: string | null;
};

type PresenceSessionRow = {
  lastSeenAt: Date;
  appState: string | null;
  trackingMode: string | null;
};

function toMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const ms = typeof value === "string" ? new Date(value).getTime() : value.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Life signal fresher than PRESENCE_ONLINE_THRESHOLD_MS * 2 (~6 min). */
export function isTrackerLifeSignalFresh(
  opts: Pick<DeriveGpsStatusOpts, "nativeLastSeenAt" | "lastSeenAt">,
  nowMs = Date.now(),
): boolean {
  const limit = PRESENCE_ONLINE_THRESHOLD_MS * 2;
  for (const value of [opts.nativeLastSeenAt, opts.lastSeenAt]) {
    const ms = toMs(value);
    if (ms != null && nowMs - ms <= limit) return true;
  }
  return false;
}

function isStationaryBlockedHealth(health: string | null | undefined): boolean {
  return health === "SERVICE_DEAD" || health === "RECOVERY_FAILED";
}

/**
 * Standing still with a live tracker: sample older than stale threshold, but life
 * signal fresh and not past the 4h stationary ceiling.
 */
export function isStationaryTracking(
  lastSampleAt: Date | string | null | undefined,
  opts: DeriveGpsStatusOpts | undefined,
  nowMs = Date.now(),
): boolean {
  const at = toMs(lastSampleAt);
  if (at == null) return false;
  const ageMs = nowMs - at;
  if (ageMs <= GPS_STALE_THRESHOLD_MS) return false;
  if (ageMs > GPS_STATIONARY_MAX_MS) return false;
  if (isStationaryBlockedHealth(opts?.trackingHealthState)) return false;
  return isTrackerLifeSignalFresh(opts ?? {}, nowMs);
}

export function deriveGpsStatus(
  trackingEnabled: boolean,
  lastSampleAt: Date | string | null | undefined,
  nowMs = Date.now(),
  opts?: DeriveGpsStatusOpts,
): GpsTeamStatus {
  if (!trackingEnabled) return "disabled";
  if (lastSampleAt == null) return "none";
  const at = toMs(lastSampleAt);
  if (at == null) return "none";
  const ageMs = nowMs - at;
  if (ageMs <= GPS_STALE_THRESHOLD_MS) return "ok";

  if (isStationaryTracking(lastSampleAt, opts, nowMs)) {
    return "stationary";
  }

  // Alive but standing >4h — suspicious stale (not "none").
  if (
    !isStationaryBlockedHealth(opts?.trackingHealthState) &&
    isTrackerLifeSignalFresh(opts ?? {}, nowMs) &&
    ageMs > GPS_STATIONARY_MAX_MS
  ) {
    return "stale";
  }

  if (ageMs > GPS_NONE_THRESHOLD_MS) return "none";
  return "stale";
}

export function deriveDevicePresence(
  session: PresenceSessionRow | null | undefined,
  nowMs = Date.now(),
): FieldTeamDevicePresence | null {
  if (!session) return null;

  const lastSeenAt = session.lastSeenAt.toISOString();
  const isReachable = nowMs - session.lastSeenAt.getTime() < PRESENCE_ONLINE_THRESHOLD_MS;

  if (!isReachable) {
    return {
      appState: null,
      trackingMode: parseTrackingMode(session.trackingMode),
      lastSeenAt,
    };
  }

  return {
    appState: parseAppState(session.appState),
    trackingMode: parseTrackingMode(session.trackingMode),
    lastSeenAt,
  };
}

function parseAppState(value: string | null | undefined): AppPresenceState | null {
  if (value === "ACTIVE" || value === "BACKGROUND" || value === "INACTIVE") {
    return value;
  }
  return null;
}

function parseTrackingMode(value: string | null | undefined): TrackingModeValue | null {
  if (value === "background" || value === "foreground" || value === "none") {
    return value;
  }
  return null;
}
