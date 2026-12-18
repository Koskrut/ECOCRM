import { classifyUaFieldCoords } from "./gps-sample-filter";
import { haversineDistanceM } from "../visits/visit-gps.verification";

/** Garage proximity for shift start/end defaults (product: ~1 km). */
export const SHIFT_HOME_NEAR_M = 1000;

export type FieldShiftAnchorKindValue = "HOME" | "CURRENT";

export type LatLng = { lat: number; lng: number };

export function isNearHome(
  point: LatLng | null | undefined,
  garage: LatLng | null | undefined,
  nearM: number = SHIFT_HOME_NEAR_M,
): boolean {
  if (!point || !garage) return false;
  if (
    !Number.isFinite(point.lat) ||
    !Number.isFinite(point.lng) ||
    !Number.isFinite(garage.lat) ||
    !Number.isFinite(garage.lng)
  ) {
    return false;
  }
  return haversineDistanceM(point.lat, point.lng, garage.lat, garage.lng) <= nearM;
}

/** Default origin: HOME when GPS is within ~1 km of garage, else CURRENT. */
export function suggestOriginKind(
  gps: LatLng | null | undefined,
  garage: LatLng | null | undefined,
): FieldShiftAnchorKindValue {
  if (garage && isNearHome(gps, garage)) return "HOME";
  if (gps) return "CURRENT";
  if (garage) return "HOME";
  return "CURRENT";
}

/** Default destination: HOME when last GPS within ~1 km of garage, else CURRENT. */
export function suggestDestinationKind(
  lastGps: LatLng | null | undefined,
  garage: LatLng | null | undefined,
): FieldShiftAnchorKindValue {
  if (garage && isNearHome(lastGps, garage)) return "HOME";
  if (lastGps) return "CURRENT";
  if (garage) return "HOME";
  return "CURRENT";
}

export function parseAnchorKind(raw: unknown): FieldShiftAnchorKindValue | null {
  if (raw === "HOME" || raw === "CURRENT") return raw;
  return null;
}

export type FieldShiftMobilityModeValue = "CAR" | "WALK_TRANSIT";

export function parseMobilityMode(raw: unknown): FieldShiftMobilityModeValue | null {
  if (raw === "CAR" || raw === "WALK_TRANSIT") return raw;
  return null;
}

export type ParseClientLatLngResult = {
  point: LatLng | null;
  /** Set when finite coords were rejected (e.g. REB Lima spoof outside UA bbox). */
  rejectReason: "out_of_region" | "invalid_coords" | null;
};

/**
 * Parse client GPS for shift anchors. Requires finite lat/lng inside UA field bbox.
 * Outside UA (e.g. Lima −12/−77) → null + rejectReason `out_of_region`.
 */
export function parseClientLatLngDetailed(input: {
  lat?: number | null;
  lng?: number | null;
}): ParseClientLatLngResult {
  if (input.lat == null && input.lng == null) {
    return { point: null, rejectReason: null };
  }
  const region = classifyUaFieldCoords(input.lat, input.lng);
  if (!region.ok) {
    return { point: null, rejectReason: region.reason };
  }
  return { point: { lat: region.lat, lng: region.lng }, rejectReason: null };
}

export function parseClientLatLng(input: {
  lat?: number | null;
  lng?: number | null;
}): LatLng | null {
  return parseClientLatLngDetailed(input).point;
}

/** Keep only in-UA coordinates (read-path guard for stored anchors / visit pins). */
export function uaFieldLatLngOrNull(
  lat: number | null | undefined,
  lng: number | null | undefined,
): LatLng | null {
  if (lat == null || lng == null) return null;
  const region = classifyUaFieldCoords(lat, lng);
  if (!region.ok) return null;
  return { lat: region.lat, lng: region.lng };
}
