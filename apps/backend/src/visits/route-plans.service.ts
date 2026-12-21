import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import type { AuthUser } from "../auth/auth.types";
import { routeWaypointsCacheKey } from "../routing/osrm-response.util";
import { OsrmRoutingService } from "../routing/osrm-routing.service";
import { RouteResultCache } from "../routing/route-result-cache";
import {
  asTrackedSamples,
  bboxDiagonalKm,
  isLoopSnapCollapsed,
  isLoopTripSuspicious,
  LOOP_ENDPOINT_NEAR_KM,
  LOOP_MIN_TRIP_KM,
  LOOP_SNAP_HALF_RATIO,
  LOOP_SNAP_VS_SIMPLIFIED_RATIO,
  LOOP_WAYPOINT_ROUTE_MAX_POINTS,
  maxStraightSegmentKm,
  mergeSnapPathsForDisplay,
  reconcileSnapPathDisplay,
  splitLoopAtFarthest,
  splitSamplesByTimeGap,
  stitchPathGaps,
  STITCH_GAP_DEGRADED_KM,
  STITCH_GAP_THRESHOLD_KM,
  TRACK_SEGMENT_GAP_MIN,
  trimHomeDwellTail,
  type TrackedGpsSample,
} from "../routing/gps-track-snap.util";
import { resolveRouteGeometry, resolveFactRouteGeometry, type LatLng, type RouteAnchorConfig, type ShiftDayAnchors } from "./route-geometry";
import { pathFromWaypoints } from "./polyline.util";
import {
  assessGpsTrackQuality,
  assessPlannedKm,
  assessPlannedOrderEfficiency,
  concatPaths,
  downsamplePathUniform,
  gpsFarFromDayStops,
  MIN_TRACK_COMPENSATION_KM,
  splitRouteLegs,
  sumLegMetrics,
} from "./route-routing.util";
import {
  collectFuelGpsWarnings,
  selectCompensationPayout,
} from "../field/field-fuel.payout.util";
import { isInUaFieldRegion, sanitizeGpsTrack } from "../field/gps-sample-filter";
import { uaFieldLatLngOrNull } from "../field/field-shift-anchors.util";
import type {
  RouteGeometryBundle,
  RouteGeometryKind,
  RouteGeometryResult,
  RouteGeometryWaypoint,
} from "./route-geometry.types";
import { effectiveVisitLatLng } from "./visit-coordinates";
import { hasVisitTrackContradiction } from "./visit-track-contradiction";
import {
  routePlanConfirmBlockMessage,
  routePlanConfirmBlockReason,
} from "./route-plan-confirm.util";
import { resolveSingleOwnerId } from "./visits-owner-scope";
import { gpsTrackPathDistanceKm } from "../field/gps-sample-filter";
import { kyivCalendarDayYmd, kyivDayBounds } from "../crm-timezone";
import { RouteErrandsService } from "./route-errands.service";

export type RoutePlanScopeOpts = {
  /** @deprecated Ignored — legacy Google traffic flag. */
  traffic?: boolean;
  ownerId?: string;
  /** Skip OSRM (tests / emergency) — haversine only. Preview uses OSRM. */
  fallbackOnly?: boolean;
};

type RoutedMultiLegResult = {
  distanceKm: number | null;
  durationMin: number | null;
  path: LatLng[];
  source: "osrm" | "fallback";
  snappedVisitCount?: number;
  unsnappedVisitCount?: number;
};

@Injectable()
export class RoutePlansService {
  private readonly logger = new Logger(RoutePlansService.name);
  private readonly routeCache = new RouteResultCache<RoutedMultiLegResult>(10 * 60 * 1000);

  constructor(
    private readonly prisma: PrismaService,
    private readonly osrm: OsrmRoutingService,
    private readonly routeErrands: RouteErrandsService,
  ) {}

  /**
   * Merge DONE visits and completed errands by completion time for fact road / fuel.
   */
  private mergeFactWaypointsByTime(
    visits: Array<{
      coords: LatLng;
      wp: RouteGeometryWaypoint;
      completedAt: Date | null;
      endsAt?: Date | null;
      startsAt?: Date | null;
    }>,
    errands: Array<{
      id: string;
      label: string;
      lat: number;
      lng: number;
      completedAt: Date;
    }>,
  ): { points: LatLng[]; waypoints: RouteGeometryWaypoint[] } {
    type Timed = {
      t: number;
      coords: LatLng;
      wp: RouteGeometryWaypoint;
    };
    const timed: Timed[] = [];
    for (const v of visits) {
      if (!isInUaFieldRegion(v.coords.lat, v.coords.lng)) continue;
      const t = (v.completedAt ?? v.endsAt ?? v.startsAt)?.getTime() ?? 0;
      timed.push({ t, coords: v.coords, wp: v.wp });
    }
    for (const e of errands) {
      if (!isInUaFieldRegion(e.lat, e.lng)) continue;
      timed.push({
        t: e.completedAt.getTime(),
        coords: { lat: e.lat, lng: e.lng },
        wp: {
          lat: e.lat,
          lng: e.lng,
          label: e.label,
          visitId: null,
          errandStopId: e.id,
        },
      });
    }
    timed.sort((a, b) => a.t - b.t);
    return {
      points: timed.map((x) => x.coords),
      waypoints: timed.map((x) => x.wp),
    };
  }

  private async resolveOwner(actor: AuthUser, requestedOwnerId?: string): Promise<string> {
    return resolveSingleOwnerId(this.prisma, actor, requestedOwnerId);
  }

  private routeLegCacheKey(origin: LatLng, destination: LatLng, intermediates: LatLng[]): string {
    // Snapped coords + tag so courtyard pins do not reuse a stale street polyline.
    return routeWaypointsCacheKey(origin, intermediates, destination, { snapTag: "nearest_v1" });
  }

  /** Road-following route via one or more OSRM legs (waypoints snapped via /nearest). */
  private async computeRouteMultiLeg(opts: {
    origin: LatLng;
    destination: LatLng;
    intermediates: LatLng[];
  }): Promise<RoutedMultiLegResult | null> {
    const chain = [opts.origin, ...opts.intermediates, opts.destination];
    const snapped = await this.osrm.snapPointsToRoad(chain);
    const origin = snapped.points[0] ?? opts.origin;
    const destination = snapped.points[snapped.points.length - 1] ?? opts.destination;
    const intermediates =
      snapped.points.length >= 2 ? snapped.points.slice(1, -1) : opts.intermediates;

    const cacheKey = this.routeLegCacheKey(origin, destination, intermediates);
    const cached = this.routeCache.get(cacheKey);
    if (cached) {
      return {
        ...cached,
        snappedVisitCount: snapped.snappedCount,
        unsnappedVisitCount: snapped.unsnappedCount,
      };
    }

    const legs = splitRouteLegs(origin, intermediates, destination);
    if (legs.length === 0) return null;

    const decodedPaths: LatLng[][] = [];
    const metrics: Array<{ distanceKm: number | null; durationMin: number | null }> = [];

    for (const leg of legs) {
      const routed = await this.osrm.routeLeg({
        origin: leg.origin,
        destination: leg.destination,
        intermediates: leg.intermediates,
      });
      if (!routed || routed.source !== "osrm" || routed.path.length < 2) {
        const km = this.haversineKm(
          opts.origin.lat,
          opts.origin.lng,
          opts.intermediates,
          opts.destination.lat,
          opts.destination.lng,
        );
        const fallback: RoutedMultiLegResult = {
          distanceKm: Math.round(km * 10) / 10,
          durationMin: null,
          // Fallback path uses original pins (same as markers), not snapped.
          path: pathFromWaypoints(opts.origin, opts.intermediates, opts.destination),
          source: "fallback",
          snappedVisitCount: snapped.snappedCount,
          unsnappedVisitCount: snapped.unsnappedCount,
        };
        this.routeCache.set(cacheKey, fallback);
        return fallback;
      }
      decodedPaths.push(routed.path);
      metrics.push({ distanceKm: routed.distanceKm, durationMin: routed.durationMin });
    }

    const summed = sumLegMetrics(metrics);
    const result: RoutedMultiLegResult = {
      distanceKm: summed.distanceKm,
      durationMin: summed.durationMin,
      path: concatPaths(decodedPaths),
      source: "osrm",
      snappedVisitCount: snapped.snappedCount,
      unsnappedVisitCount: snapped.unsnappedCount,
    };
    this.routeCache.set(cacheKey, result);
    return result;
  }

  /** Start/end anchors from user profile (Сотрудники → «Маршрут визитов»). */
  async getRouteAnchors(actorId: string): Promise<RouteAnchorConfig> {
    const u = await this.prisma.user.findUnique({
      where: { id: actorId },
      select: {
        routeStartLat: true,
        routeStartLng: true,
        routeEndLat: true,
        routeEndLng: true,
        routeStartLabel: true,
        routeEndLabel: true,
      },
    });
    if (!u) {
      return {
        origin: null,
        destination: null,
        hasExplicitStart: false,
        hasExplicitEnd: false,
        startLabel: null,
        endLabel: null,
      };
    }
    const origin =
      u.routeStartLat != null && u.routeStartLng != null
        ? { lat: u.routeStartLat, lng: u.routeStartLng }
        : null;
    const endExplicit =
      u.routeEndLat != null && u.routeEndLng != null
        ? { lat: u.routeEndLat, lng: u.routeEndLng }
        : null;
    const hasExplicitStart = origin != null;
    const hasExplicitEnd = endExplicit != null;
    const destination = endExplicit ?? origin;
    return {
      origin,
      destination,
      hasExplicitStart,
      hasExplicitEnd,
      startLabel: u.routeStartLabel ?? null,
      endLabel: u.routeEndLabel ?? null,
    };
  }

  async getRouteMetrics(
    dateStr: string,
    actor: AuthUser | undefined,
    opts?: RoutePlanScopeOpts,
  ): Promise<{ distanceKm: number | null; durationMin: number | null; source: "osrm" | "fallback" | "none" }> {
    if (!actor) throw new BadRequestException("User is required");
    if (!dateStr) throw new BadRequestException("date is required");
    const ownerId = await this.resolveOwner(actor, opts?.ownerId);
    const date = this.parseDate(dateStr);

    const plan = await this.prisma.routePlan.findUnique({
      where: { ownerId_date: { ownerId, date } },
      include: {
        stops: {
          orderBy: { position: "asc" },
          include: {
            visit: {
              include: {
                contact: { select: { lat: true, lng: true } },
                company: { select: { lat: true, lng: true } },
              },
            },
          },
        },
      },
    });
    if (!plan?.stops?.length) {
      return { distanceKm: null, durationMin: null, source: "none" };
    }
    const stopsWithCoords = plan.stops
      .map((s) => ({ stop: s, coords: effectiveVisitLatLng(s.visit) }))
      .filter((x): x is { stop: (typeof plan.stops)[0]; coords: { lat: number; lng: number } } => x.coords != null);
    if (stopsWithCoords.length !== plan.stops.length || stopsWithCoords.length === 0) {
      return { distanceKm: null, durationMin: null, source: "none" };
    }

    const anchors = await this.getRouteAnchors(ownerId);
    const visitPoints = stopsWithCoords.map((x) => x.coords);
    const { origin, destination, intermediates } = resolveRouteGeometry(visitPoints, anchors);

    try {
      const routed = await this.computeRouteMultiLeg({
        origin,
        destination,
        intermediates,
      });
      if (routed?.source === "osrm") {
        return {
          distanceKm: routed.distanceKm,
          durationMin: routed.durationMin,
          source: "osrm",
        };
      }
    } catch {
      // fall through
    }

    // Fallback: straight-line sum when OSRM is unavailable
    const km = this.haversineKm(origin.lat, origin.lng, intermediates, destination.lat, destination.lng);
    return { distanceKm: Math.round(km * 10) / 10, durationMin: null, source: "fallback" };
  }

  private haversineKm(
    oLat: number,
    oLng: number,
    intermediates: Array<{ lat: number | null; lng: number | null }>,
    dLat: number,
    dLng: number,
  ): number {
    const toRad = (x: number) => (x * Math.PI) / 180;
    const R = 6371;
    const legs: Array<{ lat: number; lng: number }> = [
      { lat: oLat, lng: oLng },
      ...intermediates
        .filter((p): p is { lat: number; lng: number } => p.lat != null && p.lng != null)
        .map((p) => ({ lat: p.lat, lng: p.lng })),
      { lat: dLat, lng: dLng },
    ];
    let total = 0;
    for (let i = 0; i < legs.length - 1; i++) {
      const a = legs[i]!;
      const b = legs[i + 1]!;
      const dLatR = toRad(b.lat - a.lat);
      const dLngR = toRad(b.lng - a.lng);
      const sa =
        Math.sin(dLatR / 2) ** 2 +
        Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLngR / 2) ** 2;
      total += 2 * R * Math.asin(Math.min(1, Math.sqrt(sa)));
    }
    return total;
  }

  async previewRouteMetrics(
    dateStr: string,
    visitIds: string[],
    actor: AuthUser | undefined,
    opts?: RoutePlanScopeOpts,
  ): Promise<{ distanceKm: number | null; durationMin: number | null; source: "osrm" | "fallback" | "none" }> {
    if (!actor) throw new BadRequestException("User is required");
    if (!dateStr) throw new BadRequestException("date is required");
    const ownerId = await this.resolveOwner(actor, opts?.ownerId);
    if (!Array.isArray(visitIds) || visitIds.length === 0) {
      return { distanceKm: null, durationMin: null, source: "none" };
    }
    const cleaned = visitIds.map((x) => String(x)).filter(Boolean);
    const unique = Array.from(new Set(cleaned));
    if (unique.length === 0) return { distanceKm: null, durationMin: null, source: "none" };

    // Load visits in bulk; preserve requested order
    const visits = await this.prisma.visit.findMany({
      where: { ownerId, id: { in: unique } },
      select: {
        id: true,
        lat: true,
        lng: true,
        contact: { select: { lat: true, lng: true } },
        company: { select: { lat: true, lng: true } },
      },
    });
    const byId = new Map(visits.map((v) => [v.id, v]));
    const ordered = unique
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((v) => ({ id: v!.id, coords: effectiveVisitLatLng(v!) }))
      .filter((x): x is { id: string; coords: { lat: number; lng: number } } => x.coords != null);
    if (ordered.length === 0) return { distanceKm: null, durationMin: null, source: "none" };
    if (ordered.length !== unique.length) {
      return { distanceKm: null, durationMin: null, source: "none" };
    }

    const anchors = await this.getRouteAnchors(ownerId);
    const visitPoints = ordered.map((v) => v.coords);
    const { origin, destination, intermediates } = resolveRouteGeometry(visitPoints, anchors);

    // Preview must not call OSRM — haversine only while dragging/reordering.
    const km = this.haversineKm(origin.lat, origin.lng, intermediates, destination.lat, destination.lng);
    return { distanceKm: Math.round(km * 10) / 10, durationMin: null, source: "fallback" };
  }

  /**
   * Local nearest-neighbor order. Does not call Google (optimizeWaypointOrder = Pro SKU).
   */
  async optimizeRouteOrder(
    dateStr: string,
    visitIds: string[],
    actor: AuthUser | undefined,
    opts?: RoutePlanScopeOpts,
  ): Promise<{ visitIds: string[]; source: "fallback" }> {
    if (!actor) throw new BadRequestException("User is required");
    if (!dateStr) throw new BadRequestException("date is required");
    const ownerId = await this.resolveOwner(actor, opts?.ownerId);
    if (!Array.isArray(visitIds) || visitIds.length < 2) {
      return { visitIds: Array.isArray(visitIds) ? visitIds.map(String) : [], source: "fallback" };
    }
    const cleaned = visitIds.map((x) => String(x)).filter(Boolean);
    const unique = Array.from(new Set(cleaned));
    if (unique.length < 2) return { visitIds: unique, source: "fallback" };

    const visits = await this.prisma.visit.findMany({
      where: { ownerId, id: { in: unique } },
      select: {
        id: true,
        lat: true,
        lng: true,
        contact: { select: { lat: true, lng: true } },
        company: { select: { lat: true, lng: true } },
      },
    });
    const byId = new Map(visits.map((v) => [v.id, v]));
    const ordered = unique
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((v) => ({ id: v!.id, coords: effectiveVisitLatLng(v!) }))
      .filter((x): x is { id: string; coords: { lat: number; lng: number } } => x.coords != null);
    if (ordered.length < 2 || ordered.length !== unique.length) {
      return { visitIds: unique, source: "fallback" };
    }

    const anchors = await this.getRouteAnchors(ownerId);
    const visitPoints = ordered.map((v) => v.coords);
    const { usesSettingsAnchors } = resolveRouteGeometry(visitPoints, anchors);

    const intermediatesForOptimize = usesSettingsAnchors
      ? ordered
      : ordered.slice(1, -1);

    const start = usesSettingsAnchors ? intermediatesForOptimize[0]! : ordered[0]!;
    const fixedLast = usesSettingsAnchors ? null : ordered[ordered.length - 1]!;
    const pool = new Map(intermediatesForOptimize.map((v) => [v.id, v]));
    const path: typeof ordered = [];
    let cur = start;
    while (pool.size > 0) {
      if (pool.has(cur.id)) {
        path.push(cur);
        pool.delete(cur.id);
      }
      if (pool.size === 0) break;
      let best: typeof cur | null = null;
      let bestD = Infinity;
      for (const v of pool.values()) {
        const d = this.haversineKm(
          cur.coords.lat,
          cur.coords.lng,
          [],
          v.coords.lat,
          v.coords.lng,
        );
        if (d < bestD) {
          bestD = d;
          best = v;
        }
      }
      cur = best ?? Array.from(pool.values())[0]!;
    }
    const ids = usesSettingsAnchors
      ? path.map((v) => v.id)
      : [
          ordered[0]!.id,
          ...path.map((v) => v.id).filter((id) => id !== ordered[0]!.id && id !== fixedLast!.id),
          fixedLast!.id,
        ];
    return { visitIds: ids, source: "fallback" };
  }

  async getFactRouteMetrics(
    dateStr: string,
    actor: AuthUser | undefined,
    opts?: RoutePlanScopeOpts,
  ): Promise<{ distanceKm: number | null; durationMin: number | null; source: "osrm" | "fallback" | "none" }> {
    if (!actor) throw new BadRequestException("User is required");
    if (!dateStr) throw new BadRequestException("date is required");
    const ownerId = await this.resolveOwner(actor, opts?.ownerId);
    const { dayStart, dayEnd } = this.kyivVisitWindowFromStr(dateStr);
    const date = this.parseDate(dateStr);

    // Fuel fact: Kyiv day of startsAt, otherwise the real completion.
    const done = await this.prisma.visit.findMany({
      where: {
        ownerId,
        status: "DONE",
        OR: [
          { startsAt: { gte: dayStart, lte: dayEnd } },
          { startsAt: null, completedAt: { gte: dayStart, lte: dayEnd } },
        ],
      },
      select: {
        id: true,
        lat: true,
        lng: true,
        completedAt: true,
        endsAt: true,
        startsAt: true,
        contact: { select: { lat: true, lng: true } },
        company: { select: { lat: true, lng: true } },
      },
      orderBy: [{ completedAt: "asc" }, { endsAt: "asc" }, { startsAt: "asc" }],
    });
    const ordered = done
      .map((v) => {
        const raw = effectiveVisitLatLng(v);
        const coords = raw ? uaFieldLatLngOrNull(raw.lat, raw.lng) : null;
        return { visit: v, coords };
      })
      .filter((x): x is { visit: (typeof done)[0]; coords: { lat: number; lng: number } } => x.coords != null);

    const errands = await this.routeErrands.loadCompletedErrandsForDay(ownerId, date);
    const merged = this.mergeFactWaypointsByTime(
      ordered.map((x) => ({
        coords: x.coords,
        wp: { lat: x.coords.lat, lng: x.coords.lng, visitId: x.visit.id },
        completedAt: x.visit.completedAt,
        endsAt: x.visit.endsAt,
        startsAt: x.visit.startsAt,
      })),
      errands,
    );

    const shiftAnchors = await this.loadShiftDayAnchors(ownerId, date);
    const visitPoints = merged.points;
    const resolved = resolveFactRouteGeometry(visitPoints, shiftAnchors);
    if (!resolved) {
      return { distanceKm: null, durationMin: null, source: "none" };
    }
    const { origin, destination, intermediates } = resolved;

    try {
      const routed = await this.computeRouteMultiLeg({
        origin,
        destination,
        intermediates,
      });
      if (routed?.source === "osrm") {
        return { distanceKm: routed.distanceKm, durationMin: routed.durationMin, source: "osrm" };
      }
    } catch {
      // fall through
    }

    const km = this.haversineKm(origin.lat, origin.lng, intermediates, destination.lat, destination.lng);
    return { distanceKm: Math.round(km * 10) / 10, durationMin: null, source: "fallback" };
  }

  private calendarDateStr(date: Date): string {
    return kyivCalendarDayYmd(date);
  }

  private kyivVisitWindow(date: Date): { dayStart: Date; dayEnd: Date } {
    const { from, to } = kyivDayBounds(this.calendarDateStr(date));
    return { dayStart: from, dayEnd: to };
  }

  private kyivVisitWindowFromStr(dateStr: string): { dayStart: Date; dayEnd: Date } {
    const { from, to } = kyivDayBounds(dateStr);
    return { dayStart: from, dayEnd: to };
  }

  private parseDate(dateStr: string): Date {
    const date = new Date(`${dateStr}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException("Invalid date");
    }
    return date;
  }

  /**
   * Drop RouteStop rows whose Visit.ownerId ≠ plan owner (heals corrupted plans).
   * Returns number of deleted stops.
   */
  private async purgeForeignRouteStops(routePlanId: string, ownerId: string): Promise<number> {
    const foreign = await this.prisma.routeStop.findMany({
      where: {
        routePlanId,
        visit: { ownerId: { not: ownerId } },
      },
      select: { id: true, visitId: true },
    });
    if (foreign.length === 0) return 0;
    await this.prisma.routeStop.deleteMany({
      where: { id: { in: foreign.map((s) => s.id) } },
    });
    this.logger.warn(
      `Purged ${foreign.length} foreign RouteStop(s) from plan=${routePlanId} owner=${ownerId}: ${foreign.map((s) => s.visitId).join(",")}`,
    );
    return foreign.length;
  }

  /** Ensure every visitId belongs to ownerId; throw if any are missing or foreign. */
  private async assertVisitsOwnedBy(ownerId: string, visitIds: string[]): Promise<void> {
    if (visitIds.length === 0) return;
    const owned = await this.prisma.visit.findMany({
      where: { ownerId, id: { in: visitIds } },
      select: { id: true },
    });
    const ownedSet = new Set(owned.map((v) => v.id));
    const foreignOrMissing = visitIds.filter((id) => !ownedSet.has(id));
    if (foreignOrMissing.length > 0) {
      throw new BadRequestException(
        `Cannot add visits that do not belong to this route plan owner (${foreignOrMissing.length}): ${foreignOrMissing.slice(0, 8).join(", ")}${foreignOrMissing.length > 8 ? "…" : ""}`,
      );
    }
  }

  async getForDay(dateStr: string, actor: AuthUser | undefined, requestedOwnerId?: string) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    if (!dateStr) {
      throw new BadRequestException("date is required");
    }
    const ownerId = await this.resolveOwner(actor, requestedOwnerId);
    const date = this.parseDate(dateStr);
    const plan = await this.prisma.routePlan.findUnique({
      where: {
        ownerId_date: {
          ownerId,
          date,
        },
      },
      include: {
        stops: {
          orderBy: { position: "asc" },
          include: { visit: true },
        },
      },
    });
    if (!plan) return null;
    const purged = await this.purgeForeignRouteStops(plan.id, ownerId);
    if (purged > 0) {
      return this.prisma.routePlan.findUnique({
        where: { id: plan.id },
        include: {
          stops: {
            orderBy: { position: "asc" },
            include: { visit: true },
          },
        },
      });
    }
    return plan;
  }

  async upsertForDay(
    dateStr: string,
    visitIds: string[],
    actor: AuthUser | undefined,
    requestedOwnerId?: string,
  ) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    if (!dateStr) {
      throw new BadRequestException("date is required");
    }
    if (!Array.isArray(visitIds)) {
      throw new BadRequestException("visitIds must be an array");
    }
    const ownerId = await this.resolveOwner(actor, requestedOwnerId);
    const cleanedIds = visitIds.map((id) => String(id)).filter((id) => id.length > 0);
    const uniqueIds = Array.from(new Set(cleanedIds));
    await this.assertVisitsOwnedBy(ownerId, uniqueIds);

    const date = this.parseDate(dateStr);

    const existing = await this.prisma.routePlan.findUnique({
      where: { ownerId_date: { ownerId, date } },
      include: { stops: { orderBy: { position: "asc" }, select: { visitId: true } } },
    });
    const existingIds = existing?.stops.map((s) => s.visitId) ?? [];
    const orderUnchanged =
      existing != null &&
      existingIds.length === uniqueIds.length &&
      existingIds.every((id, i) => id === uniqueIds[i]);

    const plan = await this.prisma.routePlan.upsert({
      where: {
        ownerId_date: {
          ownerId,
          date,
        },
      },
      create: {
        owner: { connect: { id: ownerId } },
        date,
      },
      update: orderUnchanged ? {} : { confirmedAt: null },
    });

    // перезаписываем остановки
    await this.prisma.routeStop.deleteMany({
      where: { routePlanId: plan.id },
    });

    if (uniqueIds.length > 0) {
      const stopsData: Prisma.RouteStopCreateManyInput[] = uniqueIds.map((visitId, index) => ({
        routePlanId: plan.id,
        visitId,
        position: index + 1,
      }));
      await this.prisma.routeStop.createMany({
        data: stopsData,
        skipDuplicates: true,
      });
    }

    await this.prisma.routeSession.updateMany({
      where: { ownerId, date, isActive: true },
      data: { routePlanId: plan.id },
    });

    const result = await this.prisma.routePlan.findUnique({
      where: { id: plan.id },
      include: {
        stops: {
          orderBy: { position: "asc" },
          include: { visit: true },
        },
      },
    });
    return result;
  }

  async confirmForDay(
    dateStr: string,
    actor: AuthUser | undefined,
    requestedOwnerId?: string,
  ) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    if (!dateStr) {
      throw new BadRequestException("date is required");
    }
    const ownerId = await this.resolveOwner(actor, requestedOwnerId);
    const plan = await this.getForDay(dateStr, actor, requestedOwnerId);
    const stops = plan?.stops ?? [];
    const missingCoordsCount = stops.filter((s) => !effectiveVisitLatLng(s.visit)).length;
    const geom = plan
      ? await this.getRouteGeometry(dateStr, "planned", actor, {
          ownerId,
          visitIds: stops.map((s) => s.visitId),
        })
      : null;
    const block = routePlanConfirmBlockReason({
      hasPlan: Boolean(plan),
      stopCount: stops.length,
      missingCoordsCount,
      geometrySource: geom?.source ?? null,
    });
    const message = routePlanConfirmBlockMessage(block);
    if (message) {
      throw new BadRequestException(message);
    }
    return this.prisma.routePlan.update({
      where: { id: plan!.id },
      data: { confirmedAt: new Date() },
      include: {
        stops: {
          orderBy: { position: "asc" },
          include: { visit: true },
        },
      },
    });
  }

  async getNavigationUrl(
    dateStr: string,
    mode: "single" | "multi",
    visitId: string | undefined,
    actor: AuthUser | undefined,
    requestedOwnerId?: string,
  ): Promise<{ url: string }> {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    if (!dateStr) {
      throw new BadRequestException("date is required");
    }
    if (mode !== "single" && mode !== "multi") {
      throw new BadRequestException("mode must be single or multi");
    }
    const ownerId = await this.resolveOwner(actor, requestedOwnerId);
    const date = this.parseDate(dateStr);

    if (mode === "single") {
      if (!visitId) {
        throw new BadRequestException("visitId is required for single mode");
      }
      const visit = await this.prisma.visit.findFirst({
        where: { id: visitId, ownerId },
        include: {
          contact: { select: { lat: true, lng: true } },
          company: { select: { lat: true, lng: true } },
        },
      });
      if (!visit) {
        throw new BadRequestException("Visit not found");
      }
      const coords = effectiveVisitLatLng(visit);
      if (!coords) {
        throw new BadRequestException("Visit has no coordinates (lat/lng)");
      }
      const anchors = await this.getRouteAnchors(ownerId);
      if (anchors.hasExplicitStart && anchors.origin) {
        return {
          url: `https://www.google.com/maps/dir/?api=1&origin=${anchors.origin.lat},${anchors.origin.lng}&destination=${coords.lat},${coords.lng}`,
        };
      }
      const url = `https://www.google.com/maps/dir/?api=1&destination=${coords.lat},${coords.lng}`;
      return { url };
    }

    const plan = await this.prisma.routePlan.findUnique({
      where: {
        ownerId_date: { ownerId, date },
      },
      include: {
        stops: {
          orderBy: { position: "asc" },
          include: {
            visit: {
              include: {
                contact: { select: { lat: true, lng: true } },
                company: { select: { lat: true, lng: true } },
              },
            },
          },
        },
      },
    });
    if (!plan?.stops?.length) {
      throw new BadRequestException("No route plan for this date");
    }
    await this.purgeForeignRouteStops(plan.id, ownerId);
    const ownedStops = plan.stops.filter((s) => s.visit?.ownerId === ownerId);
    if (ownedStops.length === 0) {
      throw new BadRequestException("No route plan for this date");
    }
    const visitPoints = ownedStops
      .map((s) => effectiveVisitLatLng(s.visit))
      .filter((c): c is { lat: number; lng: number } => c != null);
    if (visitPoints.length !== ownedStops.length) {
      throw new BadRequestException(
        "Some visits in the route have no coordinates (lat/lng)",
      );
    }
    const errandPts = (await this.routeErrands.loadPlannedErrandsForDay(ownerId, date)).map((e) => ({
      lat: e.lat,
      lng: e.lng,
    }));
    const points = [...visitPoints, ...errandPts];
    if (points.length === 0) {
      throw new BadRequestException("No visits with coordinates in route");
    }

    const anchors = await this.getRouteAnchors(ownerId);
    if ((anchors.hasExplicitStart || anchors.hasExplicitEnd) && anchors.origin && anchors.destination) {
      const wp = points.map((v) => `${v.lat},${v.lng}`).join("|");
      const dest = anchors.destination;
      const orig = anchors.origin;
      return {
        url: `https://www.google.com/maps/dir/?api=1&origin=${orig.lat},${orig.lng}&destination=${dest.lat},${dest.lng}&waypoints=${encodeURIComponent(wp)}`,
      };
    }

    if (points.length === 1) {
      const v = points[0]!;
      return {
        url: `https://www.google.com/maps/dir/?api=1&destination=${v.lat},${v.lng}`,
      };
    }
    const waypoints = points.slice(0, -1).map((v) => `${v.lat},${v.lng}`).join("|");
    const last = points[points.length - 1]!;
    const url = `https://www.google.com/maps/dir/?api=1&destination=${last.lat},${last.lng}&waypoints=${encodeURIComponent(waypoints)}`;
    return { url };
  }

  private emptyGeometry(kind: RouteGeometryKind, reason: string): RouteGeometryResult {
    return {
      kind,
      source: "none",
      distanceKm: null,
      durationMin: null,
      path: [],
      paths: [],
      encodedPolyline: null,
      waypoints: [],
      quality: {
        sampleCount: 0,
        coverageRatio: null,
        degraded: true,
        degradedReason: reason,
      },
    };
  }

  private downsamplePath(path: LatLng[], maxPoints = 400): LatLng[] {
    if (path.length <= maxPoints) return path;
    const step = Math.ceil(path.length / maxPoints);
    const out: LatLng[] = [];
    for (let i = 0; i < path.length; i += step) {
      out.push(path[i]!);
    }
    const last = path[path.length - 1]!;
    const tail = out[out.length - 1];
    if (!tail || tail.lat !== last.lat || tail.lng !== last.lng) {
      out.push(last);
    }
    return out;
  }

  /** Match one GPS chunk to roads (OSRM match → waypoint / A→B route; no haversine payout). */
  private async matchGpsChunkToRoads(
    points: LatLng[],
    opts?: {
      loopSuspicious?: boolean;
      referencePathKm?: number | null;
      waypointFallback?: boolean;
    },
  ): Promise<{ path: LatLng[]; source: "osrm" | "fallback"; distanceKm: number | null }> {
    if (points.length < 2) {
      return { path: points, source: "fallback", distanceKm: null };
    }

    const sampled = downsamplePathUniform(points, 80);
    const simplifiedKm = this.pathDistanceKm(sampled);
    const rawKm = this.pathDistanceKm(points);
    const referenceKm = opts?.referencePathKm ?? simplifiedKm ?? rawKm;

    if (sampled.length < 2) {
      const origin = points[0]!;
      const destination = points[points.length - 1]!;
      return {
        path: [origin, destination],
        source: "fallback",
        distanceKm: null,
      };
    }

    try {
      const matched = await this.osrm.matchTrack(sampled);
      const matchTooTiny =
        matched?.distanceKm != null &&
        (matched.distanceKm < MIN_TRACK_COMPENSATION_KM ||
          (referenceKm != null &&
            referenceKm >= MIN_TRACK_COMPENSATION_KM &&
            matched.distanceKm < referenceKm * LOOP_SNAP_VS_SIMPLIFIED_RATIO));
      const matchHalfLoop =
        opts?.loopSuspicious === true &&
        matched?.distanceKm != null &&
        referenceKm != null &&
        referenceKm >= LOOP_MIN_TRIP_KM &&
        matched.distanceKm < referenceKm * LOOP_SNAP_HALF_RATIO;
      if (
        matched?.source === "osrm" &&
        matched.path.length >= 2 &&
        !matchTooTiny &&
        !matchHalfLoop
      ) {
        return {
          path: matched.path,
          source: "osrm",
          distanceKm: matched.distanceKm,
        };
      }
      if (matchTooTiny || matchHalfLoop) {
        this.logger.warn(
          `snapGpsPathToRoads: ${matchTooTiny ? "match_too_tiny" : "match_half_loop"} km=${matched?.distanceKm} refKm=${referenceKm}`,
        );
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.warn(`snapGpsPathToRoads: match_error ${message}`);
    }

    const origin = sampled[0]!;
    const destination = sampled[sampled.length - 1]!;
    const endpointsNear =
      this.haversineKm(origin.lat, origin.lng, [], destination.lat, destination.lng) <=
      LOOP_ENDPOINT_NEAR_KM;

    if (opts?.waypointFallback) {
      const via = downsamplePathUniform(points, LOOP_WAYPOINT_ROUTE_MAX_POINTS);
      const intermediates = via.length >= 3 ? via.slice(1, -1) : [];
      if (intermediates.length > 0) {
        try {
          const routed = await this.computeRouteMultiLeg({
            origin: via[0]!,
            destination: via[via.length - 1]!,
            intermediates,
          });
          if (routed?.source === "osrm" && routed.path.length >= 2 && routed.distanceKm != null) {
            return {
              path: routed.path,
              source: "osrm",
              distanceKm: routed.distanceKm,
            };
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          this.logger.warn(`snapGpsPathToRoads: waypoint_route_error ${message}`);
        }
      }
    }

    if (opts?.loopSuspicious && endpointsNear && (referenceKm ?? 0) >= LOOP_MIN_TRIP_KM) {
      this.logger.warn("snapGpsPathToRoads: loop_chunk_reject_ab_route");
      return {
        path: points,
        source: "fallback",
        distanceKm: null,
      };
    }

    try {
      const routed = await this.computeRouteMultiLeg({
        origin,
        destination,
        intermediates: [],
      });
      if (routed?.source === "osrm" && routed.path.length >= 2) {
        return {
          path: routed.path,
          source: "osrm",
          distanceKm: routed.distanceKm,
        };
      }
      if (routed?.source === "fallback") {
        this.logger.warn("snapGpsPathToRoads: partial_chunk_failure");
        return {
          path: routed.path.length >= 2 ? routed.path : [origin, destination],
          source: "fallback",
          distanceKm: null,
        };
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.warn(`snapGpsPathToRoads: api_error ${message}`);
    }

    return {
      path: [origin, destination],
      source: "fallback",
      distanceKm: null,
    };
  }

  private async snapTrackedSequence(
    tracked: TrackedGpsSample[],
    opts: { loopSuspicious: boolean; waypointFallback: boolean },
  ): Promise<{
    chunkResults: Array<{ path: LatLng[]; source: "osrm" | "fallback"; distanceKm: number | null }>;
    interChunkBridgePaths: LatLng[][];
    usedOsrm: boolean;
    usedFallback: boolean;
    totalKm: number;
  }> {
    const chunks = splitSamplesByTimeGap(tracked, TRACK_SEGMENT_GAP_MIN);
    const chunkResults: Array<{
      path: LatLng[];
      source: "osrm" | "fallback";
      distanceKm: number | null;
    }> = [];
    let usedOsrm = false;
    let usedFallback = false;
    let totalKm = 0;

    for (const chunk of chunks) {
      const chunkPoints = chunk.map((s) => ({ lat: s.lat, lng: s.lng }));
      const chunkRefKm = this.pathDistanceKm(downsamplePathUniform(chunkPoints, 80));
      const matched = await this.matchGpsChunkToRoads(chunkPoints, {
        loopSuspicious: opts.loopSuspicious,
        referencePathKm: chunkRefKm,
        waypointFallback: opts.waypointFallback,
      });
      chunkResults.push(matched);
      if (matched.source === "osrm") usedOsrm = true;
      if (matched.source === "fallback") usedFallback = true;
      if (matched.source === "osrm" && matched.distanceKm != null && Number.isFinite(matched.distanceKm)) {
        totalKm += matched.distanceKm;
      }
    }

    const interChunkBridgePaths: LatLng[][] = [];
    for (let i = 0; i < chunks.length - 1; i++) {
      const prevChunk = chunks[i]!;
      const nextChunk = chunks[i + 1]!;
      const origin = {
        lat: prevChunk[prevChunk.length - 1]!.lat,
        lng: prevChunk[prevChunk.length - 1]!.lng,
      };
      const destination = {
        lat: nextChunk[0]!.lat,
        lng: nextChunk[0]!.lng,
      };
      try {
        const routed = await this.computeRouteMultiLeg({
          origin,
          destination,
          intermediates: [],
        });
        if (routed?.source === "osrm" && routed.distanceKm != null && Number.isFinite(routed.distanceKm)) {
          totalKm += routed.distanceKm;
          usedOsrm = true;
          if (routed.path.length >= 2) {
            interChunkBridgePaths.push(routed.path);
          }
        } else if (routed?.source === "fallback") {
          usedFallback = true;
        }
      } catch {
        usedFallback = true;
      }
    }

    return { chunkResults, interChunkBridgePaths, usedOsrm, usedFallback, totalKm };
  }

  /** Chronological GPS track → drivable path (time-split match + stitch gaps). */
  async snapGpsPathToRoads(
    points: LatLng[] | TrackedGpsSample[],
  ): Promise<{
    path: LatLng[];
    source: "osrm" | "fallback" | "none";
    distanceKm: number | null;
    maxStitchGapKm: number;
    hasUnfilledGaps: boolean;
    snapFailureReason: string | null;
    simplifiedPathDistanceKm: number | null;
    pathDistanceMismatch: boolean;
  }> {
    const tracked = asTrackedSamples(points);
    const noneResult = {
      path: [] as LatLng[],
      source: "none" as const,
      distanceKm: null,
      maxStitchGapKm: 0,
      hasUnfilledGaps: false,
      snapFailureReason: null as string | null,
      simplifiedPathDistanceKm: null as number | null,
      pathDistanceMismatch: false,
    };

    if (tracked.length < 2) {
      this.logger.warn("snapGpsPathToRoads: insufficient_points");
      return noneResult;
    }

    const trackPoints = tracked.map((s) => ({ lat: s.lat, lng: s.lng }));
    const simplifiedPath = downsamplePathUniform(trackPoints, 80);
    const simplifiedPathDistanceKm = this.pathDistanceKm(simplifiedPath);
    const rawPolylineDistanceKm = this.pathDistanceKm(trackPoints);
    const loopSuspicious = isLoopTripSuspicious({
      first: trackPoints[0]!,
      last: trackPoints[trackPoints.length - 1]!,
      rawPolylineDistanceKm,
      simplifiedPathDistanceKm,
      bboxDiagonalKm: bboxDiagonalKm(trackPoints),
    });

    let workSamples = tracked;
    let collapseSimplifiedKm = simplifiedPathDistanceKm;
    const preserveLoopPath = loopSuspicious;

    if (loopSuspicious) {
      workSamples = trimHomeDwellTail(tracked);
      const trimmedPts = workSamples.map((s) => ({ lat: s.lat, lng: s.lng }));
      collapseSimplifiedKm = this.pathDistanceKm(downsamplePathUniform(trimmedPts, 80));
    }

    const sequences: TrackedGpsSample[][] = [];
    if (loopSuspicious) {
      const split = splitLoopAtFarthest(workSamples);
      if (split) {
        sequences.push(split.outbound, split.inbound);
      } else {
        sequences.push(workSamples);
      }
    } else {
      sequences.push(workSamples);
    }

    const chunkResults: Array<{
      path: LatLng[];
      source: "osrm" | "fallback";
      distanceKm: number | null;
    }> = [];
    const sequenceDisplayParts: LatLng[][] = [];
    let usedOsrm = false;
    let usedFallback = false;
    let totalKm = 0;

    for (const seq of sequences) {
      const snapped = await this.snapTrackedSequence(seq, {
        loopSuspicious,
        waypointFallback: loopSuspicious,
      });
      chunkResults.push(...snapped.chunkResults);
      usedOsrm = usedOsrm || snapped.usedOsrm;
      usedFallback = usedFallback || snapped.usedFallback;
      totalKm += snapped.totalKm;
      const seqChunkPaths = snapped.chunkResults.map((r) => r.path).filter((p) => p.length >= 2);
      const seqDisplay = mergeSnapPathsForDisplay(seqChunkPaths, snapped.interChunkBridgePaths);
      if (seqDisplay.length >= 2) sequenceDisplayParts.push(seqDisplay);
      else if (seqChunkPaths.length > 0) sequenceDisplayParts.push(concatPaths(seqChunkPaths));
    }

    const chunkPaths = chunkResults.map((r) => r.path).filter((p) => p.length >= 2);
    let displayPath = concatPaths(sequenceDisplayParts);
    if (displayPath.length < 2) {
      displayPath = concatPaths(chunkPaths);
    }
    if (displayPath.length < 2) {
      displayPath = trackPoints;
    }

    let maxStitchGapKm = maxStraightSegmentKm(displayPath);
    let hasUnfilledGaps = maxStitchGapKm > STITCH_GAP_DEGRADED_KM;

    // Only stitch sparse fallback polylines — never on dense OSRM match vertices (duplicates legs).
    if (!usedOsrm || usedFallback) {
      const routeLeg = async (origin: LatLng, destination: LatLng) => {
        try {
          const routed = await this.computeRouteMultiLeg({
            origin,
            destination,
            intermediates: [],
          });
          if (routed?.source === "osrm" && routed.path.length >= 2) {
            usedOsrm = true;
            return { path: routed.path };
          }
          if (routed?.path && routed.path.length >= 2) {
            usedFallback = true;
            return { path: routed.path };
          }
        } catch {
          /* map stitch only */
        }
        return null;
      };
      const sparse = downsamplePathUniform(displayPath, 120);
      const stitched = await stitchPathGaps(sparse, routeLeg, STITCH_GAP_THRESHOLD_KM);
      if (stitched.path.length >= 2) {
        displayPath = stitched.path;
      }
      maxStitchGapKm = stitched.maxStitchGapKm;
      hasUnfilledGaps = stitched.hasUnfilledGaps;
    }

    let distanceKm = totalKm > 0 ? Math.round(totalKm * 10) / 10 : null;

    let reconciled = reconcileSnapPathDisplay(displayPath, distanceKm, { preserveLoopPath });
    if (reconciled.pathDistanceMismatch) {
      this.logger.warn(
        `snapGpsPathToRoads: path_distance_mismatch poly=${reconciled.displayPathPolylineKm} snapped=${distanceKm}`,
      );
      const compact = concatPaths(sequenceDisplayParts.map((p) => downsamplePathUniform(p, 40)));
      const compactReconciled = reconcileSnapPathDisplay(compact, distanceKm, { preserveLoopPath });
      reconciled = compactReconciled;
    }
    displayPath = reconciled.path;
    const pathDistanceMismatch = reconciled.pathDistanceMismatch;

    let snapFailureReason: string | null = null;
    if (
      isLoopSnapCollapsed({
        snappedDistanceKm: distanceKm,
        simplifiedPathDistanceKm: collapseSimplifiedKm,
        loopSuspicious,
        ratio: LOOP_SNAP_HALF_RATIO,
      }) ||
      (loopSuspicious &&
        distanceKm == null &&
        collapseSimplifiedKm != null &&
        collapseSimplifiedKm >= LOOP_MIN_TRIP_KM)
    ) {
      snapFailureReason = "gps_snap_loop_collapse";
      distanceKm = null;
      this.logger.warn(
        `snapGpsPathToRoads: loop_collapse simplified=${collapseSimplifiedKm} snapped=${totalKm}`,
      );
    }

    if (displayPath.length < 2) {
      return {
        path: trackPoints,
        source: "fallback",
        distanceKm,
        maxStitchGapKm,
        hasUnfilledGaps,
        snapFailureReason,
        simplifiedPathDistanceKm,
        pathDistanceMismatch,
      };
    }

    const source: "osrm" | "fallback" = usedOsrm ? "osrm" : "fallback";

    return {
      path: displayPath,
      source,
      distanceKm,
      maxStitchGapKm,
      hasUnfilledGaps,
      snapFailureReason,
      simplifiedPathDistanceKm,
      pathDistanceMismatch,
    };
  }

  private async buildRoutedGeometry(opts: {
    kind: RouteGeometryKind;
    visitPoints: LatLng[];
    waypoints: RouteGeometryWaypoint[];
    ownerId: string;
    /** When true, skip OSRM (preview / drag) — haversine only. */
    fallbackOnly?: boolean;
    /** Fact visits use shift day anchors; planned uses profile. */
    shiftAnchors?: ShiftDayAnchors | null;
  }): Promise<RouteGeometryResult> {
    const { kind, visitPoints, waypoints, ownerId, fallbackOnly, shiftAnchors } = opts;

    let origin: LatLng;
    let destination: LatLng;
    let intermediates: LatLng[];

    if (kind === "fact_visits") {
      const resolved = resolveFactRouteGeometry(visitPoints, shiftAnchors ?? {
        origin: null,
        destination: null,
        hasDestination: false,
      });
      if (!resolved) {
        return this.emptyGeometry(
          kind,
          visitPoints.length === 0 ? "no_points" : "missing_shift_origin",
        );
      }
      origin = resolved.origin;
      destination = resolved.destination;
      intermediates = resolved.intermediates;
    } else {
      if (visitPoints.length === 0) {
        return this.emptyGeometry(kind, "no_points");
      }
      const anchors = await this.getRouteAnchors(ownerId);
      const resolved = resolveRouteGeometry(visitPoints, anchors);
      origin = resolved.origin;
      destination = resolved.destination;
      intermediates = resolved.intermediates;
    }

    if (!fallbackOnly) {
      try {
        const routed = await this.computeRouteMultiLeg({
          origin,
          destination,
          intermediates,
        });
        if (routed?.source === "osrm" && routed.path.length >= 2) {
          return {
            kind,
            source: "osrm",
            distanceKm: routed.distanceKm,
            durationMin: routed.durationMin,
            path: routed.path,
            encodedPolyline: null,
            // Waypoints keep original visit/errand pins; path is road-snapped.
            waypoints,
            quality: {
              sampleCount: waypoints.length,
              coverageRatio: null,
              degraded: false,
              degradedReason: null,
              snappedVisitCount: routed.snappedVisitCount,
              unsnappedVisitCount: routed.unsnappedVisitCount,
            },
          };
        }
      } catch {
        // fall through
      }
    }

    const km = this.haversineKm(origin.lat, origin.lng, intermediates, destination.lat, destination.lng);
    const path = pathFromWaypoints(origin, intermediates, destination);
    return {
      kind,
      source: "fallback",
      distanceKm: Math.round(km * 10) / 10,
      durationMin: null,
      path,
      encodedPolyline: null,
      waypoints,
      quality: {
        sampleCount: waypoints.length,
        coverageRatio: null,
        degraded: false,
        degradedReason: null,
      },
    };
  }

  private async appendPlannedErrands(
    ownerId: string,
    date: Date,
    base: { points: LatLng[]; waypoints: RouteGeometryWaypoint[] },
  ): Promise<{ points: LatLng[]; waypoints: RouteGeometryWaypoint[] }> {
    const errands = await this.routeErrands.loadPlannedErrandsForDay(ownerId, date);
    if (errands.length === 0) return base;
    const extraWp: RouteGeometryWaypoint[] = errands.map((e) => ({
      lat: e.lat,
      lng: e.lng,
      label: e.label,
      visitId: null,
      errandStopId: e.id,
    }));
    return {
      points: [...base.points, ...extraWp],
      waypoints: [...base.waypoints, ...extraWp],
    };
  }

  private async loadPlannedVisitPoints(
    ownerId: string,
    date: Date,
    visitIdsOverride?: string[],
  ): Promise<{ points: LatLng[]; waypoints: RouteGeometryWaypoint[] }> {
    if (visitIdsOverride?.length) {
      const visits = await this.prisma.visit.findMany({
        where: { ownerId, id: { in: visitIdsOverride } },
        select: {
          id: true,
          lat: true,
          lng: true,
          title: true,
          contact: { select: { lat: true, lng: true, firstName: true, lastName: true } },
          company: { select: { lat: true, lng: true, name: true } },
        },
      });
      const byId = new Map(visits.map((v) => [v.id, v]));
      const ordered = visitIdsOverride
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((v) => {
          const coords = effectiveVisitLatLng(v!);
          const label =
            v!.title?.trim() ||
            (v!.contact
              ? [v!.contact.firstName, v!.contact.lastName].filter(Boolean).join(" ")
              : null) ||
            v!.company?.name ||
            null;
          return coords
            ? {
                coords,
                wp: {
                  lat: coords.lat,
                  lng: coords.lng,
                  label,
                  visitId: v!.id,
                } satisfies RouteGeometryWaypoint,
              }
            : null;
        })
        .filter(Boolean) as { coords: LatLng; wp: RouteGeometryWaypoint }[];
      return {
        points: ordered.map((x) => x.coords),
        waypoints: ordered.map((x) => x.wp),
      };
    }

    const plan = await this.prisma.routePlan.findUnique({
      where: { ownerId_date: { ownerId, date } },
      include: {
        stops: {
          orderBy: { position: "asc" },
          include: {
            visit: {
              include: {
                contact: { select: { lat: true, lng: true, firstName: true, lastName: true } },
                company: { select: { lat: true, lng: true, name: true } },
              },
            },
          },
        },
      },
    });

    if (plan?.stops?.length) {
      await this.purgeForeignRouteStops(plan.id, ownerId);
      const ownedStops = plan.stops.filter((s) => s.visit?.ownerId === ownerId);
      const rows = ownedStops
        .map((s) => {
          const coords = effectiveVisitLatLng(s.visit);
          if (!coords) return null;
          const v = s.visit;
          const label =
            v.title?.trim() ||
            (v.contact
              ? [v.contact.firstName, v.contact.lastName].filter(Boolean).join(" ")
              : null) ||
            v.company?.name ||
            null;
          return {
            coords,
            wp: { lat: coords.lat, lng: coords.lng, label, visitId: v.id },
          };
        })
        .filter(Boolean) as { coords: LatLng; wp: RouteGeometryWaypoint }[];
      if (rows.length > 0) {
        return this.appendPlannedErrands(ownerId, date, {
          points: rows.map((r) => r.coords),
          waypoints: rows.map((r) => r.wp),
        });
      }
    }

    const { dayStart, dayEnd } = this.kyivVisitWindow(date);
    const scheduled = await this.prisma.visit.findMany({
      where: {
        ownerId,
        status: { in: ["SCHEDULED", "IN_PROGRESS", "DONE"] },
        startsAt: { gte: dayStart, lte: dayEnd },
      },
      orderBy: { startsAt: "asc" },
      include: {
        contact: { select: { lat: true, lng: true, firstName: true, lastName: true } },
        company: { select: { lat: true, lng: true, name: true } },
      },
    });
    const rows = scheduled
      .map((v) => {
        const coords = effectiveVisitLatLng(v);
        if (!coords) return null;
        const label =
          v.title?.trim() ||
          (v.contact
            ? [v.contact.firstName, v.contact.lastName].filter(Boolean).join(" ")
            : null) ||
          v.company?.name ||
          null;
        return { coords, wp: { lat: coords.lat, lng: coords.lng, label, visitId: v.id } };
      })
      .filter(Boolean) as { coords: LatLng; wp: RouteGeometryWaypoint }[];
    return this.appendPlannedErrands(ownerId, date, {
      points: rows.map((r) => r.coords),
      waypoints: rows.map((r) => r.wp),
    });
  }

  private async loadFactVisitPoints(ownerId: string, date: Date) {
    const { dayStart, dayEnd } = this.kyivVisitWindow(date);
    const done = await this.prisma.visit.findMany({
      where: {
        ownerId,
        status: "DONE",
        OR: [
          { startsAt: { gte: dayStart, lte: dayEnd } },
          { startsAt: null, completedAt: { gte: dayStart, lte: dayEnd } },
        ],
      },
      select: {
        id: true,
        lat: true,
        lng: true,
        title: true,
        completedAt: true,
        endsAt: true,
        startsAt: true,
        contact: { select: { lat: true, lng: true, firstName: true, lastName: true } },
        company: { select: { lat: true, lng: true, name: true } },
      },
      orderBy: [{ completedAt: "asc" }, { endsAt: "asc" }, { startsAt: "asc" }],
    });
    const visitRows = done
      .map((v) => {
        const coords = effectiveVisitLatLng(v);
        if (!coords) return null;
        const label =
          v.title?.trim() ||
          (v.contact
            ? [v.contact.firstName, v.contact.lastName].filter(Boolean).join(" ")
            : null) ||
          v.company?.name ||
          null;
        return {
          coords,
          wp: { lat: coords.lat, lng: coords.lng, label, visitId: v.id } satisfies RouteGeometryWaypoint,
          completedAt: v.completedAt,
          endsAt: v.endsAt,
          startsAt: v.startsAt,
        };
      })
      .filter(Boolean) as Array<{
      coords: LatLng;
      wp: RouteGeometryWaypoint;
      completedAt: Date | null;
      endsAt: Date | null;
      startsAt: Date | null;
    }>;
    const errands = await this.routeErrands.loadCompletedErrandsForDay(ownerId, date);
    return this.mergeFactWaypointsByTime(visitRows, errands);
  }

  private async loadFactVisitsForContradiction(
    ownerId: string,
    date: Date,
  ): Promise<
    Array<{
      completeGpsVerification: string | null;
      lat: number | null;
      lng: number | null;
    }>
  > {
    const { dayStart, dayEnd } = this.kyivVisitWindow(date);
    const done = await this.prisma.visit.findMany({
      where: {
        ownerId,
        status: "DONE",
        OR: [
          { startsAt: { gte: dayStart, lte: dayEnd } },
          { startsAt: null, completedAt: { gte: dayStart, lte: dayEnd } },
        ],
      },
      select: {
        completeGpsVerification: true,
        lat: true,
        lng: true,
        contact: { select: { lat: true, lng: true } },
        company: { select: { lat: true, lng: true } },
      },
    });
    return done.map((v) => {
      const coords = effectiveVisitLatLng(v);
      return {
        completeGpsVerification: v.completeGpsVerification ?? null,
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
      };
    });
  }

  private async loadFactVisitRows(ownerId: string, date: Date) {
    const { dayStart, dayEnd } = this.kyivVisitWindow(date);
    const done = await this.prisma.visit.findMany({
      where: {
        ownerId,
        status: "DONE",
        OR: [
          { startsAt: { gte: dayStart, lte: dayEnd } },
          { startsAt: null, completedAt: { gte: dayStart, lte: dayEnd } },
        ],
      },
      select: {
        id: true,
        lat: true,
        lng: true,
        title: true,
        completedAt: true,
        endsAt: true,
        startsAt: true,
        contact: { select: { lat: true, lng: true, firstName: true, lastName: true } },
        company: { select: { lat: true, lng: true, name: true } },
      },
      orderBy: [{ completedAt: "asc" }, { endsAt: "asc" }, { startsAt: "asc" }],
    });
    const visitRows = done
      .map((v) => {
        const coords = effectiveVisitLatLng(v);
        if (!coords) return null;
        const label =
          v.title?.trim() ||
          (v.contact
            ? [v.contact.firstName, v.contact.lastName].filter(Boolean).join(" ")
            : null) ||
          v.company?.name ||
          null;
        return {
          coords,
          wp: { lat: coords.lat, lng: coords.lng, label, visitId: v.id } satisfies RouteGeometryWaypoint,
          completedAt: v.completedAt,
          endsAt: v.endsAt,
          startsAt: v.startsAt,
        };
      })
      .filter(Boolean) as Array<{
      coords: LatLng;
      wp: RouteGeometryWaypoint;
      completedAt: Date | null;
      endsAt: Date | null;
      startsAt: Date | null;
    }>;
    const errands = await this.routeErrands.loadCompletedErrandsForDay(ownerId, date);
    const merged = this.mergeFactWaypointsByTime(visitRows, errands);
    // Hybrid GPS windows still need per-leg timestamps; map merged waypoints back.
    const byVisitId = new Map(visitRows.map((v) => [v.wp.visitId!, v]));
    const byErrandId = new Map(errands.map((e) => [e.id, e]));
    return merged.waypoints.map((wp) => {
      if (wp.visitId) {
        const v = byVisitId.get(wp.visitId)!;
        return {
          coords: wp,
          wp,
          completedAt: v.completedAt,
          endsAt: v.endsAt,
          startsAt: v.startsAt,
        };
      }
      const e = byErrandId.get(wp.errandStopId!)!;
      return {
        coords: wp,
        wp,
        completedAt: e.completedAt,
        endsAt: null,
        startsAt: null,
      };
    });
  }

  private filterTrackedSamplesInWindow(
    samples: Array<{ lat: number; lng: number; clientRecordedAt: Date }>,
    t0: Date | null,
    t1: Date | null,
  ): TrackedGpsSample[] {
    const t0ms = t0?.getTime() ?? Number.NEGATIVE_INFINITY;
    const t1ms = t1?.getTime() ?? Number.POSITIVE_INFINITY;
    return samples.filter((s) => {
      const t = s.clientRecordedAt.getTime();
      return t >= t0ms && t <= t1ms;
    });
  }

  /** Visit-order legs: OSRM match when GPS samples exist in window, else visit→visit route. */
  private async buildFactVisitsGpsGeometry(
    ownerId: string,
    date: Date,
  ): Promise<RouteGeometryResult> {
    const kind: RouteGeometryKind = "fact_visits_gps";
    const visits = await this.loadFactVisitRows(ownerId, date);
    if (visits.length < 2) {
      return this.emptyGeometry(kind, "insufficient_completed_visits");
    }

    const [gps, anchors] = await Promise.all([
      this.loadGpsTrack(ownerId, date),
      this.getRouteAnchors(ownerId),
    ]);
    const tracked = gps.trackedSamples;

    type Leg = { from: LatLng; to: LatLng; t0: Date | null; t1: Date | null };
    const legs: Leg[] = [];

    for (let i = 0; i < visits.length - 1; i++) {
      const a = visits[i]!;
      const b = visits[i + 1]!;
      legs.push({
        from: a.coords,
        to: b.coords,
        t0: a.completedAt ?? a.endsAt ?? a.startsAt,
        t1: b.completedAt ?? b.endsAt ?? b.startsAt,
      });
    }

    const firstVisit = visits[0]!;
    const lastVisit = visits[visits.length - 1]!;
    if (anchors.origin && anchors.hasExplicitStart) {
      const t1 = firstVisit.completedAt ?? firstVisit.endsAt ?? firstVisit.startsAt;
      const windowSamples = this.filterTrackedSamplesInWindow(tracked, null, t1);
      if (windowSamples.length >= 2) {
        legs.unshift({
          from: anchors.origin,
          to: firstVisit.coords,
          t0: null,
          t1,
        });
      }
    }
    if (anchors.destination && anchors.hasExplicitEnd) {
      const t0 = lastVisit.completedAt ?? lastVisit.endsAt ?? lastVisit.startsAt;
      const windowSamples = this.filterTrackedSamplesInWindow(tracked, t0, null);
      if (windowSamples.length >= 2) {
        legs.push({
          from: lastVisit.coords,
          to: anchors.destination,
          t0,
          t1: null,
        });
      }
    }

    let totalKm = 0;
    let usedOsrm = false;
    const paths: LatLng[][] = [];

    for (const leg of legs) {
      const windowSamples = this.filterTrackedSamplesInWindow(tracked, leg.t0, leg.t1);
      if (windowSamples.length >= 2) {
        const snapped = await this.snapGpsPathToRoads(windowSamples);
        if (snapped.source === "osrm" && snapped.distanceKm != null) {
          totalKm += snapped.distanceKm;
          usedOsrm = true;
        }
        if (snapped.path.length >= 2) paths.push(snapped.path);
      } else {
        const routed = await this.computeRouteMultiLeg({
          origin: leg.from,
          destination: leg.to,
          intermediates: [],
        });
        if (routed?.source === "osrm" && routed.distanceKm != null) {
          totalKm += routed.distanceKm;
          usedOsrm = true;
        }
        if (routed?.path && routed.path.length >= 2) paths.push(routed.path);
      }
    }

    const rawPath = concatPaths(paths);
    const distanceKm = totalKm > 0 ? Math.round(totalKm * 10) / 10 : null;
    const reconciled = reconcileSnapPathDisplay(rawPath, distanceKm);
    return {
      kind,
      source: usedOsrm ? "osrm" : "none",
      distanceKm,
      durationMin: null,
      path: reconciled.path,
      encodedPolyline: null,
      waypoints: visits.map((v) => v.wp),
      quality: {
        sampleCount: visits.length,
        coverageRatio: gps.coverageRatio,
        degraded: !usedOsrm || reconciled.pathDistanceMismatch,
        degradedReason: reconciled.pathDistanceMismatch
          ? "gps_path_distance_mismatch"
          : usedOsrm
            ? null
            : "hybrid_route_unavailable",
        pathDistanceMismatch: reconciled.pathDistanceMismatch,
        displayPathPolylineKm: reconciled.displayPathPolylineKm,
      },
    };
  }

  private async loadShiftActive(ownerId: string, date: Date): Promise<boolean> {
    const open = await this.prisma.fieldShift.findFirst({
      where: { ownerId, date, endedAt: null },
      select: { id: true },
    });
    return open != null;
  }

  /** Latest shift of the day — mobility for fuel eligibility. */
  private async loadShiftMobility(
    ownerId: string,
    date: Date,
  ): Promise<{
    shiftId: string | null;
    mobilityMode: "CAR" | "WALK_TRANSIT";
    mobilityNote: string | null;
  }> {
    const shift = await this.prisma.fieldShift.findFirst({
      where: { ownerId, date },
      orderBy: { startedAt: "desc" },
      select: { id: true, mobilityMode: true, mobilityNote: true },
    });
    if (!shift) {
      return { shiftId: null, mobilityMode: "CAR", mobilityNote: null };
    }
    return {
      shiftId: shift.id,
      mobilityMode: shift.mobilityMode === "WALK_TRANSIT" ? "WALK_TRANSIT" : "CAR",
      mobilityNote: shift.mobilityNote ?? null,
    };
  }

  /** Latest shift of the day — fact visit line origin/destination. Out-of-UA (REB) ignored. */
  private async loadShiftDayAnchors(ownerId: string, date: Date): Promise<ShiftDayAnchors> {
    const shift = await this.prisma.fieldShift.findFirst({
      where: { ownerId, date },
      orderBy: { startedAt: "desc" },
      select: {
        status: true,
        originLat: true,
        originLng: true,
        destinationLat: true,
        destinationLng: true,
        destinationKind: true,
      },
    });
    if (!shift) {
      return { origin: null, destination: null, hasDestination: false };
    }
    const origin = uaFieldLatLngOrNull(shift.originLat, shift.originLng);
    const rawDestination =
      shift.status === "ENDED"
        ? uaFieldLatLngOrNull(shift.destinationLat, shift.destinationLng)
        : null;
    const destination = rawDestination;
    const hasDestination = destination != null;
    return { origin, destination, hasDestination };
  }

  /** True when today's route plan still has stops not yet DONE. */
  private async loadPlanIncludesScheduled(ownerId: string, date: Date): Promise<boolean> {
    const plan = await this.prisma.routePlan.findUnique({
      where: { ownerId_date: { ownerId, date } },
      include: {
        stops: {
          include: { visit: { select: { status: true, ownerId: true } } },
        },
      },
    });
    if (!plan?.stops.length) return false;
    const openStatuses = new Set(["SCHEDULED", "IN_PROGRESS", "PLANNED_UNASSIGNED"]);
    return plan.stops.some(
      (s) => s.visit?.ownerId === ownerId && openStatuses.has(s.visit.status),
    );
  }

  private computeLastSampleNearHome(
    anchors: RouteAnchorConfig,
    lastSample: { lat: number; lng: number } | null | undefined,
  ): boolean | null {
    if (!lastSample) return null;
    const home = anchors.destination ?? anchors.origin;
    if (!home) return null;
    const km = this.haversineKm(lastSample.lat, lastSample.lng, [], home.lat, home.lng);
    return km <= LOOP_ENDPOINT_NEAR_KM;
  }

  private async loadLastDoneVisitCompletedAt(
    ownerId: string,
    date: Date,
  ): Promise<Date | null> {
    const { dayStart, dayEnd } = this.kyivVisitWindow(date);
    const last = await this.prisma.visit.findFirst({
      where: {
        ownerId,
        status: "DONE",
        OR: [
          { startsAt: { gte: dayStart, lte: dayEnd } },
          { startsAt: null, completedAt: { gte: dayStart, lte: dayEnd } },
        ],
      },
      orderBy: { completedAt: "desc" },
      select: { completedAt: true },
    });
    return last?.completedAt ?? null;
  }

  private async loadGpsTrack(ownerId: string, date: Date) {
    const shifts = await this.prisma.fieldShift.findMany({
      where: { ownerId, date },
      orderBy: { startedAt: "asc" },
      select: { id: true, startedAt: true, endedAt: true, trackingEnabled: true },
    });

    const trackingShifts = shifts.filter((s) => s.trackingEnabled);
    const hasTrackingEnabledShift = trackingShifts.length > 0;

    if (!hasTrackingEnabledShift) {
      return {
        path: [] as LatLng[],
        fullPath: [] as LatLng[],
        trackedSamples: [] as Array<{
          lat: number;
          lng: number;
          clientRecordedAt: Date;
        }>,
        trackedSampleSegments: [] as Array<
          Array<{ lat: number; lng: number; clientRecordedAt: Date }>
        >,
        distanceKm: null as number | null,
        sampleCount: 0,
        coverageRatio: null as number | null,
        shiftDurationMin: null as number | null,
        hasTrackingEnabledShift: false,
        lastSampleAt: null as Date | null,
        droppedReasons: {} as Record<string, number>,
        reanchorUsed: false,
        paths: [] as LatLng[][],
      };
    }

    const shiftIds = trackingShifts.map((s) => s.id);
    const samples = await this.prisma.fieldLocationSample.findMany({
      where: { shiftId: { in: shiftIds } },
      orderBy: { clientRecordedAt: "asc" },
      select: { lat: true, lng: true, accuracyM: true, clientRecordedAt: true },
    });

    const sanitized = sanitizeGpsTrack(samples);
    const filtered = sanitized.samples;
    const fullPath: LatLng[] = filtered.map((s) => ({ lat: s.lat, lng: s.lng }));
    const paths: LatLng[][] = sanitized.segments.map((seg) =>
      seg.map((s) => ({ lat: s.lat, lng: s.lng })),
    );
    const firstShift = trackingShifts[0]!;
    const lastShift = trackingShifts[trackingShifts.length - 1]!;
    const spanStart = firstShift.startedAt.getTime();

    let lastSampleAt: Date | null = null;
    if (filtered.length >= 1) {
      lastSampleAt = filtered[filtered.length - 1]!.clientRecordedAt;
    }

    // Open shifts: don't stretch span to wall-clock now (forgotten end → false low coverage).
    const spanEnd = (
      lastShift.endedAt ??
      lastSampleAt ??
      new Date()
    ).getTime();
    const shiftDurationMin = Math.max(1, (spanEnd - spanStart) / 60000);

    let sampledSpanMin = 0;
    if (filtered.length >= 2 && lastSampleAt) {
      const t0 = filtered[0]!.clientRecordedAt.getTime();
      const t1 = lastSampleAt.getTime();
      sampledSpanMin = Math.max(0, (t1 - t0) / 60000);
    }

    const coverageRatio =
      shiftDurationMin > 0
        ? Math.min(1, Math.round((sampledSpanMin / shiftDurationMin) * 100) / 100)
        : null;

    return {
      path: this.downsamplePath(fullPath),
      fullPath,
      paths,
      trackedSamples: filtered,
      trackedSampleSegments: sanitized.segments.map((seg) =>
        seg.map((s) => ({
          lat: s.lat,
          lng: s.lng,
          clientRecordedAt: s.clientRecordedAt,
        })),
      ),
      distanceKm: gpsTrackPathDistanceKm(sanitized.segments),
      sampleCount: filtered.length,
      coverageRatio,
      shiftDurationMin,
      hasTrackingEnabledShift: true,
      lastSampleAt,
      droppedReasons: sanitized.droppedReasons,
      reanchorUsed: sanitized.reanchorUsed,
    };
  }

  private pathDistanceKm(path: LatLng[]): number | null {
    if (path.length < 2) return null;
    let total = 0;
    for (let i = 0; i < path.length - 1; i++) {
      const a = path[i]!;
      const b = path[i + 1]!;
      total += this.haversineKm(a.lat, a.lng, [], b.lat, b.lng);
    }
    return Math.round(total * 10) / 10;
  }

  async getRouteGeometry(
    dateStr: string,
    kind: RouteGeometryKind,
    actor: AuthUser | undefined,
    opts?: RoutePlanScopeOpts & { visitIds?: string[] },
  ): Promise<RouteGeometryResult> {
    if (!actor) throw new BadRequestException("User is required");
    if (!dateStr) throw new BadRequestException("date is required");
    const ownerId = await this.resolveOwner(actor, opts?.ownerId);
    const date = this.parseDate(dateStr);
    const fallbackOnly = opts?.fallbackOnly === true;

    if (kind === "planned") {
      const { points, waypoints } = await this.loadPlannedVisitPoints(
        ownerId,
        date,
        opts?.visitIds,
      );
      if (points.length === 0) return this.emptyGeometry(kind, "no_planned_stops");
      return this.buildRoutedGeometry({ kind, visitPoints: points, waypoints, ownerId, fallbackOnly });
    }

    if (kind === "fact_visits") {
      const [{ points, waypoints }, shiftAnchors] = await Promise.all([
        this.loadFactVisitPoints(ownerId, date),
        this.loadShiftDayAnchors(ownerId, date),
      ]);
      // 1 visit + shift origin is enough; do not require ≥2 visits.
      if (points.length === 0 && !shiftAnchors.origin) {
        return this.emptyGeometry(kind, "insufficient_completed_visits");
      }
      return this.buildRoutedGeometry({
        kind,
        visitPoints: points,
        waypoints,
        ownerId,
        fallbackOnly,
        shiftAnchors,
      });
    }

    const [gps, lastDoneVisitCompletedAt] = await Promise.all([
      this.loadGpsTrack(ownerId, date),
      this.loadLastDoneVisitCompletedAt(ownerId, date),
    ]);
    if (gps.sampleCount < 2 || gps.fullPath.length < 2) {
      const empty = this.emptyGeometry(kind, "insufficient_gps_samples");
      return {
        ...empty,
        quality: {
          ...empty.quality,
          sampleCount: gps.sampleCount,
          coverageRatio: gps.coverageRatio,
          hasTrackingEnabledShift: gps.hasTrackingEnabledShift,
          lastSampleAt: gps.lastSampleAt?.toISOString() ?? null,
          lastDoneVisitCompletedAt: lastDoneVisitCompletedAt?.toISOString() ?? null,
          rawDistanceKm: gps.distanceKm,
          droppedReasons: gps.droppedReasons,
          reanchorUsed: gps.reanchorUsed,
        },
      };
    }

    const { degraded: coverageDegraded, degradedReason: coverageReason } = assessGpsTrackQuality(
      gps.sampleCount,
      gps.coverageRatio,
    );
    let degraded = coverageDegraded;
    let degradedReason = coverageReason;

    let distanceKm: number | null = null;
    let path = gps.path;
    let source: RouteGeometryResult["source"] = "raw_gps";
    let maxStitchGapKm: number | null = null;
    let hasUnfilledGaps = false;
    let snapFailureReason: string | null = null;
    let snappedDistanceKm: number | null = null;
    let pathDistanceMismatch = false;
    let displayPathPolylineKm: number | null = null;

    let displayPaths: LatLng[][] = gps.paths.length > 0 ? gps.paths : [path];

    if (!fallbackOnly) {
      const sampleSegments =
        gps.trackedSampleSegments.length > 0
          ? gps.trackedSampleSegments
          : [gps.trackedSamples];
      const snappedPieces: LatLng[][] = [];
      let snapKmSum = 0;
      let anyOsrm = false;
      let anyMismatch = false;
      let maxGap: number | null = null;
      let unfilled = false;
      let lastFail: string | null = null;

      for (const seg of sampleSegments) {
        if (seg.length < 2) continue;
        const snapped = await this.snapGpsPathToRoads(
          seg.map((s) => ({
            lat: s.lat,
            lng: s.lng,
            clientRecordedAt: s.clientRecordedAt,
          })),
        );
        lastFail = snapped.snapFailureReason ?? lastFail;
        if (snapped.pathDistanceMismatch) anyMismatch = true;
        if (snapped.hasUnfilledGaps) unfilled = true;
        if (snapped.maxStitchGapKm != null) {
          maxGap = maxGap == null ? snapped.maxStitchGapKm : Math.max(maxGap, snapped.maxStitchGapKm);
        }
        if (snapped.path.length >= 2) {
          snappedPieces.push(snapped.path);
        } else {
          snappedPieces.push(seg.map((s) => ({ lat: s.lat, lng: s.lng })));
        }
        if (snapped.source === "osrm" && snapped.distanceKm != null) {
          snapKmSum += snapped.distanceKm;
          anyOsrm = true;
        }
      }

      snapFailureReason = lastFail;
      snappedDistanceKm = anyOsrm ? Math.round(snapKmSum * 10) / 10 : null;
      maxStitchGapKm = maxGap;
      hasUnfilledGaps = unfilled;
      pathDistanceMismatch = anyMismatch;

      if (snapFailureReason === "gps_snap_loop_collapse" && snappedPieces.length === 0) {
        degraded = true;
        degradedReason = "gps_snap_loop_collapse";
        source = "none";
        distanceKm = null;
        path = gps.fullPath.length >= 2 ? gps.fullPath : gps.path;
        displayPaths = gps.paths.length > 0 ? gps.paths : [path];
      } else if (anyOsrm && snappedDistanceKm != null) {
        distanceKm = snappedDistanceKm;
        if (snappedPieces.length > 0) {
          path = snappedPieces[0]!;
          displayPaths = snappedPieces;
        }
        source = "osrm";
      } else if (snappedPieces.some((p) => p.length >= 2)) {
        path = snappedPieces.find((p) => p.length >= 2) ?? gps.path;
        displayPaths = snappedPieces.filter((p) => p.length >= 2);
        source = "raw_gps";
        distanceKm = null;
      }

      displayPathPolylineKm = gpsTrackPathDistanceKm(displayPaths);

      if (pathDistanceMismatch) {
        degraded = true;
        degradedReason = "gps_path_distance_mismatch";
      }

      if (hasUnfilledGaps || (maxStitchGapKm != null && maxStitchGapKm > 1)) {
        degraded = true;
        if (degradedReason == null) degradedReason = "gps_stitch_gaps";
      }
    } else {
      path = gps.fullPath.length >= 2 ? gps.fullPath : gps.path;
      displayPaths = gps.paths.length > 0 ? gps.paths : [path];
      source = "raw_gps";
      distanceKm = null;
    }

    return {
      kind: "fact_gps",
      source,
      distanceKm,
      durationMin: null,
      path,
      paths: displayPaths,
      encodedPolyline: null,
      waypoints: [],
      quality: {
        sampleCount: gps.sampleCount,
        coverageRatio: gps.coverageRatio,
        degraded,
        degradedReason,
        rawDistanceKm: gps.distanceKm,
        snappedDistanceKm,
        snapFailureReason,
        pathDistanceMismatch,
        displayPathPolylineKm,
        hasTrackingEnabledShift: gps.hasTrackingEnabledShift,
        lastSampleAt: gps.lastSampleAt?.toISOString() ?? null,
        lastDoneVisitCompletedAt: lastDoneVisitCompletedAt?.toISOString() ?? null,
        maxStitchGapKm,
        hasUnfilledGaps,
        droppedReasons: gps.droppedReasons,
        reanchorUsed: gps.reanchorUsed,
      },
    };
  }

  async getFactGpsRouteMetrics(
    dateStr: string,
    actor: AuthUser | undefined,
    opts?: RoutePlanScopeOpts,
  ): Promise<{
    distanceKm: number | null;
    durationMin: number | null;
    source: "osrm" | "fallback" | "raw_gps" | "none";
  }> {
    const geom = await this.getRouteGeometry(dateStr, "fact_gps", actor, opts);
    if (geom.source === "none" || geom.path.length < 2) {
      return { distanceKm: null, durationMin: null, source: "none" };
    }
    return {
      distanceKm: geom.distanceKm,
      durationMin: geom.durationMin,
      source: geom.source,
    };
  }

  async getRouteGeometryBundle(
    dateStr: string,
    actor: AuthUser | undefined,
    opts?: RoutePlanScopeOpts & { visitIds?: string[] },
  ): Promise<RouteGeometryBundle> {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = await this.resolveOwner(actor, opts?.ownerId);
    const date = this.parseDate(dateStr);

    const [planned, factVisits, factGps, factVisitsGps, shiftActive, anchors, planIncludesScheduled, gpsMeta, doneForContradiction, shiftMobility, plannedErrands, completedErrands] =
      await Promise.all([
        this.getRouteGeometry(dateStr, "planned", actor, opts),
        this.getRouteGeometry(dateStr, "fact_visits", actor, opts),
        this.getRouteGeometry(dateStr, "fact_gps", actor, opts),
        this.buildFactVisitsGpsGeometry(ownerId, date),
        this.loadShiftActive(ownerId, date),
        this.getRouteAnchors(ownerId),
        this.loadPlanIncludesScheduled(ownerId, date),
        this.loadGpsTrack(ownerId, date),
        this.loadFactVisitsForContradiction(ownerId, date),
        this.loadShiftMobility(ownerId, date),
        this.routeErrands.loadPlannedErrandsForDay(ownerId, date),
        this.routeErrands.loadCompletedErrandsForDay(ownerId, date),
      ]);

    const snapFailureReason = factGps.quality.snapFailureReason ?? null;
    const lastTracked = gpsMeta.trackedSamples[gpsMeta.trackedSamples.length - 1];
    const lastSampleNearHome = this.computeLastSampleNearHome(
      anchors,
      lastTracked ? { lat: lastTracked.lat, lng: lastTracked.lng } : null,
    );

    const shiftDayAnchors = await this.loadShiftDayAnchors(ownerId, date);
    const dayStops: LatLng[] = [];
    for (const w of factVisits.waypoints) {
      const p = uaFieldLatLngOrNull(w.lat, w.lng);
      if (p) dayStops.push(p);
    }
    for (const e of completedErrands) {
      const p = uaFieldLatLngOrNull(e.lat, e.lng);
      if (p) dayStops.push(p);
    }
    if (shiftDayAnchors.origin) dayStops.push(shiftDayAnchors.origin);
    if (shiftDayAnchors.destination) dayStops.push(shiftDayAnchors.destination);
    const farFromStops = gpsFarFromDayStops(gpsMeta.trackedSamples, dayStops);
    factGps.quality.gpsFarFromDayStops = farFromStops;

    const compensationFactKm = factVisits.distanceKm;
    const plannedAssessment = assessPlannedKm({
      plannedKm: planned.distanceKm,
      factKm: null,
    });

    const visitTrackContradiction = hasVisitTrackContradiction({
      visits: doneForContradiction,
      trackPoints: gpsMeta.trackedSamples.map((s) => ({ lat: s.lat, lng: s.lng })),
    });

    const planVisitIds = planned.waypoints
      .map((w) => w.visitId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    const doneVisitIds = factVisits.waypoints
      .map((w) => w.visitId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);

    const plannedDegraded = plannedAssessment.degraded || planned.source !== "osrm";
    // Map bundle: fuel API is source of truth; payout here for layer labels only.
    const payout = selectCompensationPayout({
      mobilityMode: shiftMobility.mobilityMode,
      plannedKm: planned.distanceKm,
      plannedDegraded,
      plannedSource: planned.source,
      visitRouteKm: factVisits.distanceKm,
      planVisitIds,
      doneVisitIds,
      hasTrackingEnabledShift: factGps.quality.hasTrackingEnabledShift ?? false,
      filteredSampleCount: factGps.quality.sampleCount,
      coverageRatio: factGps.quality.coverageRatio,
      snappedTrackDistanceKm: factGps.quality.snappedDistanceKm ?? factGps.distanceKm,
      snapFailureReason,
      lastSampleAt: factGps.quality.lastSampleAt ?? null,
      lastDoneVisitCompletedAt: factGps.quality.lastDoneVisitCompletedAt ?? null,
      gpsFarFromDayStops: farFromStops,
    });

    const gpsWarnings = collectFuelGpsWarnings({
      hasTrackingEnabledShift: factGps.quality.hasTrackingEnabledShift ?? false,
      filteredSampleCount: factGps.quality.sampleCount,
      rawPolylineDistanceKm: factGps.quality.rawDistanceKm ?? null,
      coverageRatio: factGps.quality.coverageRatio,
      lastSampleAt: factGps.quality.lastSampleAt ?? null,
      lastDoneVisitCompletedAt: factGps.quality.lastDoneVisitCompletedAt ?? null,
      snappedTrackDistanceKm: factGps.quality.snappedDistanceKm ?? factGps.distanceKm,
      visitRouteDistanceKm: factVisits.distanceKm,
      snapFailureReason,
      plannedKmWarning: plannedAssessment.warning,
      visitTrackContradiction,
      mobilityMode: shiftMobility.mobilityMode,
      factGpsSource: factGps.source,
    });

    const plannedOrderAssessment = assessPlannedOrderEfficiency({
      plannedKm: planned.distanceKm,
      factVisitsKm: factVisits.distanceKm,
      plannedVisitIds: planned.waypoints.map((w) => w.visitId),
      factVisitIds: factVisits.waypoints.map((w) => w.visitId),
    });

    const compensationWarnings = [...payout.warnings, ...gpsWarnings];
    if (plannedAssessment.warning && !compensationWarnings.includes(plannedAssessment.warning)) {
      compensationWarnings.push(plannedAssessment.warning);
    }
    if (
      plannedOrderAssessment.warning &&
      !compensationWarnings.includes(plannedOrderAssessment.warning)
    ) {
      compensationWarnings.push(plannedOrderAssessment.warning);
    }

    const visitKm = factVisits.distanceKm ?? 0;
    const gpsKm = factGps.distanceKm ?? 0;
    const incompleteTour =
      shiftActive ||
      (lastSampleNearHome === false &&
        (factGps.quality.hasTrackingEnabledShift ?? false) &&
        visitKm > gpsKm * 1.1);

    const completedById = new Map(completedErrands.map((e) => [e.id, e]));
    const errands = plannedErrands.map((e) => {
      const done = completedById.get(e.id);
      return {
        id: e.id,
        kind: e.kind as "POINT" | "HOME",
        label: e.label,
        lat: e.lat,
        lng: e.lng,
        position: e.position,
        completedAt: e.completedAt?.toISOString() ?? null,
        completeGpsVerification: done?.completeGpsVerification ?? null,
      };
    });
    const unverifiedErrand = errands.some(
      (e) =>
        e.completedAt &&
        e.completeGpsVerification &&
        e.completeGpsVerification !== "VERIFIED" &&
        e.completeGpsVerification !== "NEARBY_WARNING",
    );
    if (unverifiedErrand && !compensationWarnings.includes("errand_gps_unverified")) {
      compensationWarnings.push("errand_gps_unverified");
    }

    return {
      date: dateStr,
      ownerId,
      planned,
      factVisits,
      factGps,
      factVisitsGps,
      compensationFactKind: payout.kind,
      compensationIneligibleReason: payout.ineligibleReason,
      compensationWarnings,
      shiftActive,
      incompleteTour,
      planIncludesScheduled,
      lastSampleNearHome,
      plannedKmWarning: plannedAssessment.warning,
      plannedOrderInefficient: plannedOrderAssessment.inefficient,
      mobilityMode: shiftMobility.mobilityMode,
      mobilityNote: shiftMobility.mobilityNote,
      shiftId: shiftMobility.shiftId,
      errands,
    };
  }

  async previewPlannedGeometry(
    dateStr: string,
    visitIds: string[],
    actor: AuthUser | undefined,
    opts?: RoutePlanScopeOpts,
  ): Promise<RouteGeometryResult> {
    return this.getRouteGeometry(dateStr, "planned", actor, {
      ...opts,
      visitIds,
    });
  }
}

