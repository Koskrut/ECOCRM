"use client";

import type {
  FieldShiftTeamItem,
  FieldTeamDevicePresence,
  FieldTeamGpsStatus,
} from "@/lib/api/resources/field-shifts";
import {
  resolveTeamTelemetry,
  resolveTeamTrackingHealthState,
} from "@/lib/api/resources/field-shifts";
import { visitStatusLabel } from "@/lib/status-labels";
import { strings } from "@/locales";

const t = strings.visitsTeam;

function formatAgo(iso: string | null | undefined): string {
  if (!iso) return t.gpsNoSignal;
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return strings.monitoring.lastSeenJustNow;
  const min = Math.round(diff / 60_000);
  if (min < 60) return strings.monitoring.lastSeenMinutes.replace("{n}", String(min));
  const h = Math.round(min / 60);
  return strings.monitoring.lastSeenHours.replace("{n}", String(h));
}

function appStatusLabel(
  device: FieldTeamDevicePresence | null,
  gpsStatus: FieldTeamGpsStatus,
): string {
  if (!device?.appState) {
    if (gpsStatus === "ok" || gpsStatus === "stationary") return t.appNoHeartbeat;
    return t.appOffline;
  }
  if (device.appState === "ACTIVE") return t.appOpen;
  if (device.appState === "BACKGROUND") return t.appBackground;
  return t.appInactive;
}

function appStatusClass(
  device: FieldTeamDevicePresence | null,
  gpsStatus: FieldTeamGpsStatus,
): string {
  if (!device?.appState) {
    if (gpsStatus === "ok" || gpsStatus === "stationary") return "bg-sky-100 text-sky-800";
    return "bg-zinc-100 text-zinc-600";
  }
  if (device.appState === "ACTIVE") return "bg-emerald-100 text-emerald-800";
  if (device.appState === "BACKGROUND") return "bg-sky-100 text-sky-800";
  return "bg-amber-100 text-amber-800";
}

function formatStationarySince(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function gpsStatusLabel(item: FieldShiftTeamItem): string {
  switch (item.gpsStatus) {
    case "ok":
      return t.gpsOk;
    case "stale":
      return t.gpsStale;
    case "disabled":
      return t.gpsDisabled;
    case "stationary":
      return t.gpsStationary.replace("{time}", formatStationarySince(item.stationarySince));
    default:
      return t.gpsNone;
  }
}

function restartReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case "os_kill":
      return t.restartReasonOsKill;
    case "tier_change":
      return t.restartReasonTierChange;
    case "appstate":
      return t.restartReasonAppstate;
    case "watchdog":
      return t.restartReasonWatchdog;
    case "manual":
      return t.restartReasonManual;
    default:
      return t.restartReasonUnknown;
  }
}

function trackingHealthLabel(state: string | null | undefined): string | null {
  if (!state) return null;
  switch (state) {
    case "TRACKING_HEALTHY":
      return t.trackingHealthHealthy;
    case "NETWORK_DEGRADED":
      return t.trackingHealthNetworkDegraded;
    case "LOCATION_STALE":
      return t.trackingHealthLocationStale;
    case "SERVICE_DEAD":
      return t.trackingHealthServiceDead;
    case "RECOVERY_IN_PROGRESS":
      return t.trackingHealthRecoveryInProgress;
    case "RECOVERY_FAILED":
      return t.trackingHealthRecoveryFailed;
    default:
      return state;
  }
}

function trackingHealthClass(state: string | null | undefined): string {
  switch (state) {
    case "TRACKING_HEALTHY":
      return "bg-emerald-100 text-emerald-800";
    case "NETWORK_DEGRADED":
      return "bg-sky-100 text-sky-800";
    case "LOCATION_STALE":
      return "bg-amber-100 text-amber-800";
    case "SERVICE_DEAD":
    case "RECOVERY_FAILED":
      return "bg-red-100 text-red-800";
    case "RECOVERY_IN_PROGRESS":
      return "bg-violet-100 text-violet-800";
    default:
      return "bg-zinc-100 text-zinc-600";
  }
}

function gpsStatusClass(status: FieldTeamGpsStatus): string {
  switch (status) {
    case "ok":
      return "bg-emerald-100 text-emerald-800";
    case "stationary":
      return "bg-sky-100 text-sky-800";
    case "stale":
      return "bg-amber-100 text-amber-800";
    case "disabled":
      return "bg-zinc-100 text-zinc-600";
    default:
      return "bg-red-100 text-red-800";
  }
}

export function teamMarkerTitle(item: FieldShiftTeamItem): string {
  return t.markerTitle
    .replace("{name}", item.owner.fullName)
    .replace("{app}", appStatusLabel(item.device, item.gpsStatus))
    .replace("{gps}", gpsStatusLabel(item));
}

function trackingSourceLabel(source: string | null | undefined): { label: string; legacy: boolean } {
  const raw = source?.trim() ?? "";
  if (!raw) return { label: t.trackingSourceUnknown, legacy: true };
  if (raw === "native_android" || raw === "native") {
    return { label: t.trackingSourceNative, legacy: false };
  }
  if (raw === "legacy_expo" || raw === "expo") {
    return { label: t.trackingSourceExpo, legacy: false };
  }
  if (raw === "legacy") {
    return { label: t.trackingSourceLegacy, legacy: true };
  }
  return { label: raw, legacy: false };
}

function trackingBuildLabel(item: FieldShiftTeamItem): { text: string; legacy: boolean } {
  const source = trackingSourceLabel(item.trackingSource);
  const version = item.appVersion?.trim() || t.appVersionUnknown;
  const manufacturer = item.manufacturer?.trim();
  const text = manufacturer
    ? t.trackingBuildDetailWithDevice
        .replace("{version}", version)
        .replace("{source}", source.label)
        .replace("{device}", manufacturer)
    : t.trackingBuildDetail.replace("{version}", version).replace("{source}", source.label);
  return { text, legacy: source.legacy };
}

function gpsStatusSortRank(status: FieldTeamGpsStatus): number {
  switch (status) {
    case "none":
      return 0;
    case "stale":
      return 1;
    case "stationary":
      return 2;
    case "ok":
      return 3;
    default:
      return 4;
  }
}

function sortedTeamItems(items: FieldShiftTeamItem[]): FieldShiftTeamItem[] {
  return [...items].sort((a, b) => {
    const rank = gpsStatusSortRank(a.gpsStatus) - gpsStatusSortRank(b.gpsStatus);
    if (rank !== 0) return rank;
    return a.owner.fullName.localeCompare(b.owner.fullName, "uk");
  });
}

type TeamFieldListProps = {
  items: FieldShiftTeamItem[];
  selectedOwnerId: string | null;
  onSelect: (ownerId: string) => void;
};

export function TeamFieldList({ items, selectedOwnerId, onSelect }: TeamFieldListProps) {
  if (items.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-zinc-200 bg-zinc-50 px-4 py-8 text-center text-sm text-zinc-500">
        {t.empty}
      </p>
    );
  }

  const ordered = sortedTeamItems(items);

  return (
    <ul className="space-y-2">
      {ordered.map((item) => {
        const selected = item.owner.id === selectedOwnerId;
        const samplesSuffix =
          item.sampleCountToday > 0
            ? t.gpsSamplesSuffix.replace("{count}", String(item.sampleCountToday))
            : "";
        const telemetry = resolveTeamTelemetry(item);
        const heartbeatAgo = formatAgo(telemetry?.appLastSeenAt ?? item.device?.lastSeenAt);
        const nativeAgo = formatAgo(telemetry?.nativeLastSeenAt);
        const gpsAgo = formatAgo(
          telemetry?.lastServerAcceptAt ?? item.lastSample?.clientRecordedAt,
        );
        const healthState = resolveTeamTrackingHealthState(item);
        const healthLabel = trackingHealthLabel(healthState);
        const build = trackingBuildLabel(item);
        const restartDetail =
          item.trackingRestart && item.trackingRestart.restartCountToday > 0
            ? t.trackingRestartDetail
                .replace("{count}", String(item.trackingRestart.restartCountToday))
                .replace(
                  "{reason}",
                  restartReasonLabel(item.trackingRestart.lastRestartReason),
                )
            : "";

        return (
          <li key={item.shift.id}>
            <button
              type="button"
              onClick={() => onSelect(item.owner.id)}
              className={`w-full rounded-lg border px-3 py-3 text-left transition ${
                selected
                  ? "border-blue-400 bg-blue-50"
                  : "border-zinc-200 bg-white hover:border-zinc-300"
              }`}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-semibold text-zinc-900">{item.owner.fullName}</p>
                  <p className="text-xs text-zinc-500">{item.owner.email}</p>
                </div>
                <div className="flex flex-col items-end gap-1">
                  <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800">
                    {t.onShift}
                  </span>
                  {item.shift.mobilityMode === "WALK_TRANSIT" ? (
                    <span
                      className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900"
                      title={item.shift.mobilityNote ?? undefined}>
                      {t.mobilityWalkTransit}
                    </span>
                  ) : null}
                  <div className="flex flex-wrap justify-end gap-1">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${appStatusClass(item.device, item.gpsStatus)}`}
                      title={t.badgeApp}>
                      {appStatusLabel(item.device, item.gpsStatus)}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${gpsStatusClass(item.gpsStatus)}`}
                      title={t.badgeGps}>
                      {gpsStatusLabel(item)}
                    </span>
                  </div>
                </div>
              </div>
              <div className="mt-2 space-y-1 text-xs text-zinc-600">
                {item.currentVisit ? (
                  <p>
                    {t.visitLabel}:{" "}
                    <span className="font-medium">{item.currentVisit.title ?? "—"}</span> (
                    {visitStatusLabel(item.currentVisit.status)})
                  </p>
                ) : (
                  <p className="text-zinc-400">{t.noCurrentVisit}</p>
                )}
                <p>
                  {t.teamPresenceDetail
                    .replace("{heartbeat}", heartbeatAgo)
                    .replace("{gps}", gpsAgo)
                    .replace("{samples}", samplesSuffix)}
                </p>
                {nativeAgo !== t.gpsNoSignal ? (
                  <p className="text-zinc-500">Native: {nativeAgo}</p>
                ) : null}
                <p className={build.legacy ? "text-amber-800" : "text-zinc-500"}>
                  {build.text}
                  {build.legacy ? ` · ${t.trackingLegacyAlert}` : ""}
                </p>
                {healthLabel ? (
                  <p>
                    <span
                      className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${trackingHealthClass(healthState)}`}
                      title={t.badgeTrackingHealth}>
                      {healthLabel}
                    </span>
                  </p>
                ) : null}
                {restartDetail ? <p className="text-amber-700">{restartDetail}</p> : null}
                {(item.gpsStatus === "stale" || item.gpsStatus === "none") &&
                item.trackingRestart?.lastRestartReason === "os_kill" ? (
                  <p className="text-sky-800">{t.gpsOpenAppRecoverHint}</p>
                ) : null}
                {item.gpsWarning === "region_mismatch" ? (
                  <p className="text-amber-800">{t.gpsWarningRegion}</p>
                ) : null}
                {item.gpsWarning === "empty_track" ? (
                  <p className="text-amber-800">{t.gpsWarningEmpty}</p>
                ) : null}
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
