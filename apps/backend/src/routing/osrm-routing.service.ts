import { Injectable, Logger } from "@nestjs/common";
import type { LatLng } from "../visits/route-geometry";
import {
  buildOsrmCoordinatePath,
  buildOsrmTraceCoordinatePath,
  parseOsrmMatchResponse,
  parseOsrmNearestResponse,
  parseOsrmRouteResponse,
  type OsrmMatchResponse,
  type OsrmNearestResponse,
  type OsrmRouteResponse,
} from "./osrm-response.util";

export type OsrmRoutedLegResult = {
  distanceKm: number | null;
  durationMin: number | null;
  path: LatLng[];
  source: "osrm" | "fallback";
};

export type OsrmSnapPointsResult = {
  points: LatLng[];
  snappedCount: number;
  unsnappedCount: number;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const NEAREST_TIMEOUT_MS = 5_000;

@Injectable()
export class OsrmRoutingService {
  private readonly logger = new Logger(OsrmRoutingService.name);

  resolveBaseUrl(): string {
    const raw = process.env.OSRM_BASE_URL?.trim() || "http://osrm:5000";
    return raw.replace(/\/$/, "");
  }

  resolveProfile(): string {
    const p = process.env.ROUTING_PROFILE?.trim();
    return p || "car";
  }

  async healthCheck(): Promise<{ ok: boolean; latencyMs: number | null; error?: string }> {
    const started = Date.now();
    try {
      const base = this.resolveBaseUrl();
      const url = `${base}/route/v1/${this.resolveProfile()}/30.5234,50.4501;30.5240,50.4510?overview=false`;
      const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) {
        return { ok: false, latencyMs: Date.now() - started, error: `HTTP ${res.status}` };
      }
      const data = (await res.json()) as OsrmRouteResponse;
      if (data.code !== "Ok") {
        return { ok: false, latencyMs: Date.now() - started, error: data.code ?? "unknown" };
      }
      return { ok: true, latencyMs: Date.now() - started };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false, latencyMs: null, error: message };
    }
  }

  /**
   * Snap a coordinate to the nearest routable edge (`/nearest`).
   * Used for visit/errand/anchor waypoints before `/route` — not for GPS `/match`.
   */
  async nearestPoint(opts: { lat: number; lng: number }): Promise<LatLng | null> {
    const base = this.resolveBaseUrl();
    if (!base) return null;
    if (!Number.isFinite(opts.lat) || !Number.isFinite(opts.lng)) return null;

    const url = `${base}/nearest/v1/${this.resolveProfile()}/${opts.lng},${opts.lat}?number=1`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(NEAREST_TIMEOUT_MS) });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        this.logger.warn(`OSRM nearest ${res.status}: ${errBody.slice(0, 200)}`);
        return null;
      }
      const data = (await res.json()) as OsrmNearestResponse;
      return parseOsrmNearestResponse(data);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.warn(`OSRM nearest failed: ${message}`);
      return null;
    }
  }

  /** Snap each point; keep original when nearest fails. */
  async snapPointsToRoad(points: LatLng[]): Promise<OsrmSnapPointsResult> {
    if (points.length === 0) {
      return { points: [], snappedCount: 0, unsnappedCount: 0 };
    }
    const out: LatLng[] = [];
    let snappedCount = 0;
    let unsnappedCount = 0;
    // Sequential — visit counts are small; avoids bursting OSRM on day open.
    for (const p of points) {
      const snapped = await this.nearestPoint(p);
      if (snapped) {
        out.push(snapped);
        snappedCount += 1;
      } else {
        out.push(p);
        unsnappedCount += 1;
      }
    }
    return { points: out, snappedCount, unsnappedCount };
  }

  async routeLeg(opts: {
    origin: LatLng;
    destination: LatLng;
    intermediates: LatLng[];
  }): Promise<OsrmRoutedLegResult | null> {
    const base = this.resolveBaseUrl();
    if (!base) return null;

    const coordPath = buildOsrmCoordinatePath(opts.origin, opts.intermediates, opts.destination);
    const params = new URLSearchParams({
      overview: "full",
      geometries: "geojson",
      steps: "false",
    });
    // Multi-stop visit legs: prefer continuing along the road vs sharp courtyard U-turns.
    // Plain A→B (and GPS stitch gaps) leave this off.
    if (opts.intermediates.length > 0) {
      params.set("continue_straight", "true");
    }
    const url = `${base}/route/v1/${this.resolveProfile()}/${coordPath}?${params.toString()}`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        this.logger.warn(`OSRM ${res.status}: ${errBody.slice(0, 400)}`);
        return null;
      }
      const data = (await res.json()) as OsrmRouteResponse;
      const parsed = parseOsrmRouteResponse(data);
      if (!parsed) {
        this.logger.warn(`OSRM no route: code=${data.code ?? "unknown"}`);
        return null;
      }
      return { ...parsed, source: "osrm" };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.warn(`OSRM request failed: ${message}`);
      return null;
    }
  }

  /**
   * Snap a GPS trace to the road network via OSRM `/match`.
   * Prefer this over `/route` for tracks — match does not force every
   * intermediate as a hard waypoint (avoids inflated km).
   */
  async matchTrack(points: LatLng[]): Promise<OsrmRoutedLegResult | null> {
    const base = this.resolveBaseUrl();
    if (!base || points.length < 2) return null;

    const coordPath = buildOsrmTraceCoordinatePath(points);
    const params = new URLSearchParams({
      overview: "full",
      geometries: "geojson",
      tidy: "true",
    });
    const url = `${base}/match/v1/${this.resolveProfile()}/${coordPath}?${params.toString()}`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        this.logger.warn(`OSRM match ${res.status}: ${errBody.slice(0, 400)}`);
        return null;
      }
      const data = (await res.json()) as OsrmMatchResponse;
      const parsed = parseOsrmMatchResponse(data);
      if (!parsed) {
        this.logger.warn(`OSRM match failed: code=${data.code ?? "unknown"}`);
        return null;
      }
      return { ...parsed, source: "osrm" };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.warn(`OSRM match request failed: ${message}`);
      return null;
    }
  }
}
