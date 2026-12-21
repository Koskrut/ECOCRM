import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  StreamableFile,
  forwardRef,
} from "@nestjs/common";
import { FuelCompensationStatus, Prisma, UserRole, VisitStatus } from "@prisma/client";
import * as XLSX from "xlsx";
import type { AuthUser } from "../auth/auth.types";
import { kyivCalendarDayKey, kyivCalendarDayYmd, kyivDayBounds } from "../crm-timezone";
import { PrismaService } from "../prisma/prisma.service";
import { RouteErrandsService } from "../visits/route-errands.service";
import { RoutePlansService } from "../visits/route-plans.service";
import type {
  FuelCalculationSnapshot,
  FuelErrandSnapshotRow,
  FuelVisitSnapshotRow,
} from "./field-fuel.types";
import { resolveTrackMetricsSource } from "./field-fuel.types";
import {
  asFuelPricePerLiter,
  estimateFuelFromKm,
  fuelPriceChanged,
  selectFuelDayPrice,
  type FuelReceiptPrice,
} from "./field-fuel.estimate";
import type { FuelRefuelTotals } from "./field-fuel-refuels.types";
import { FieldFuelRefuelsService } from "./field-fuel-refuels.service";
import { effectiveVisitLatLng, visitHasRoutableCoordinates } from "../visits/visit-coordinates";
import { assertCanAccessOwner, getAllowedOwnerIds } from "../visits/visits-owner-scope";
import {
  decideFuelDayDelete,
  fuelDayStreetsCell,
  fuelVisitCountNotes,
  visibleFuelWarnings,
  fuelPointAddressLabel,
  isFrozenFuelStatus,
  pickFuelReportKeeper,
  sameVisitIdSet,
  shouldCreateFuelReport,
  shouldMarkReportStale,
  visitIdsFromSnapshot,
  visitsForDraftSnapshot,
  withReportStaleWarning,
} from "./field-fuel-day";
import { assessPlannedKm, resolveUsableGpsKm } from "../visits/route-routing.util";
import {
  collectFuelGpsWarnings,
  FUEL_PAYOUT_POLICY,
  FUEL_PAYOUT_POLICY_VERSION,
  selectCompensationPayout,
  type CompensationPayoutResult,
} from "./field-fuel.payout.util";

const MAX_EXPORT_DAYS = 31;

/** Shared by recalculate and getOrCreateDay. Explicit so their mutual calls typecheck. */
type FuelDayView = {
  report: Prisma.FuelDayReportGetPayload<Record<string, never>>;
  profile: unknown;
  breakdown: FuelVisitSnapshotRow[];
  warnings: string[];
  plannedMetrics: { distanceKm: number | null; source: string };
  factMetrics: { distanceKm: number | null; source: string };
  factVisitsMetrics: { distanceKm: number | null; source: string };
  factGpsMetrics: { distanceKm: number | null; source: string };
  compensationFactKind: string | null;
  snapFailureReason: string | null;
  rawPolylineDistanceKm: number | null;
  snappedTrackDistanceKm: number | null;
  routeAnchors: unknown;
  refuels: unknown[];
  refuelTotals: FuelRefuelTotals;
  mobilityMode: string | null;
  mobilityNote: string | null;
  shiftId: string | null;
  /** Completed visits of the Kyiv day, including those without map coordinates. */
  completedVisitCount: number;
  /** Subset of completedVisitCount that can enter the kilometre route. */
  routableVisitCount: number;
  /** visitCount stored on the report. Frozen days keep this and do not rewrite km. */
  storedVisitCount: number | null;
  /** Completed non-client errands (post/school/home) — not in visitCount. */
  completedErrandCount: number;
  errands: FuelErrandSnapshotRow[];
};

@Injectable()
export class FieldFuelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly routePlans: RoutePlansService,
    private readonly routeErrands: RouteErrandsService,
    @Inject(forwardRef(() => FieldFuelRefuelsService))
    private readonly refuels: FieldFuelRefuelsService,
  ) {}

  parseUtcDay(dateStr: string): Date {
    try {
      return kyivCalendarDayKey(dateStr);
    } catch {
      throw new BadRequestException("Invalid date");
    }
  }

  private resolveDayPayout(opts: {
    mobilityMode: "CAR" | "WALK_TRANSIT";
    plannedKmRaw: number | null;
    plannedSource: "osrm" | "fallback" | "none" | string;
    visitRouteKm: number | null;
    planVisitIds: string[];
    doneVisitIds: string[];
    hasTrackingEnabledShift?: boolean;
    filteredSampleCount?: number;
    coverageRatio?: number | null;
    snappedTrackDistanceKm?: number | null;
    snapFailureReason?: string | null;
    lastSampleAt?: Date | string | null;
    lastDoneVisitCompletedAt?: Date | string | null;
    gpsFarFromDayStops?: boolean;
  }): {
    plannedAssessment: ReturnType<typeof assessPlannedKm>;
    payout: CompensationPayoutResult;
  } {
    const plannedAssessment = assessPlannedKm({
      plannedKm: opts.plannedKmRaw,
      factKm: null,
    });
    const plannedDegraded = plannedAssessment.degraded || opts.plannedSource !== "osrm";
    const payout = selectCompensationPayout({
      mobilityMode: opts.mobilityMode,
      plannedKm: opts.plannedKmRaw,
      plannedDegraded,
      plannedSource: opts.plannedSource,
      visitRouteKm: opts.visitRouteKm,
      planVisitIds: opts.planVisitIds,
      doneVisitIds: opts.doneVisitIds,
      hasTrackingEnabledShift: opts.hasTrackingEnabledShift,
      filteredSampleCount: opts.filteredSampleCount,
      coverageRatio: opts.coverageRatio,
      snappedTrackDistanceKm: opts.snappedTrackDistanceKm,
      snapFailureReason: opts.snapFailureReason,
      lastSampleAt: opts.lastSampleAt,
      lastDoneVisitCompletedAt: opts.lastDoneVisitCompletedAt,
      gpsFarFromDayStops: opts.gpsFarFromDayStops,
    });
    return { plannedAssessment, payout };
  }

  private kyivVisitWindow(dateStr: string): { dayStart: Date; dayEnd: Date } {
    try {
      const { from, to } = kyivDayBounds(dateStr);
      return { dayStart: from, dayEnd: to };
    } catch {
      throw new BadRequestException("Invalid date");
    }
  }

  async resolveOwnerId(actor: AuthUser, requestedOwnerId?: string): Promise<string> {
    const target = requestedOwnerId?.trim() || actor.id;
    await assertCanAccessOwner(this.prisma, actor, target);
    return target;
  }

  private visitDisplayTitle(v: {
    title: string | null;
    contact: { firstName: string | null; lastName: string | null } | null;
    company: { name: string | null } | null;
  }): string | null {
    if (v.title?.trim()) return v.title.trim();
    if (v.contact) {
      const name = [v.contact.firstName, v.contact.lastName].filter(Boolean).join(" ");
      if (name) return name;
    }
    if (v.company?.name) return v.company.name;
    return null;
  }

  private async loadDoneVisitsForDay(ownerId: string, dateStr: string) {
    const { dayStart, dayEnd } = this.kyivVisitWindow(dateStr);
    return this.prisma.visit.findMany({
      where: {
        ownerId,
        status: VisitStatus.DONE,
        OR: [
          { startsAt: { gte: dayStart, lte: dayEnd } },
          { startsAt: null, completedAt: { gte: dayStart, lte: dayEnd } },
        ],
      },
      include: {
        contact: { select: { firstName: true, lastName: true, lat: true, lng: true } },
        company: { select: { name: true, lat: true, lng: true } },
      },
      orderBy: [{ completedAt: "asc" }, { endsAt: "asc" }, { startsAt: "asc" }],
    });
  }

  /** Ordered RoutePlan stop visit ids (position asc), owner-scoped. */
  private async loadPlanVisitIdsOrdered(ownerId: string, date: Date): Promise<string[]> {
    const plan = await this.prisma.routePlan.findUnique({
      where: { ownerId_date: { ownerId, date } },
      include: {
        stops: {
          orderBy: { position: "asc" },
          select: {
            visitId: true,
            visit: { select: { ownerId: true } },
          },
        },
      },
    });
    return (plan?.stops ?? [])
      .filter((s) => s.visit?.ownerId === ownerId)
      .map((s) => s.visitId);
  }

  private async planVisitIdSet(ownerId: string, date: Date): Promise<Set<string>> {
    const ids = await this.loadPlanVisitIdsOrdered(ownerId, date);
    return new Set(ids);
  }

  private buildSnapshot(
    visits: Awaited<ReturnType<FieldFuelService["loadDoneVisitsForDay"]>>,
    planVisitIds: Set<string>,
  ): FuelCalculationSnapshot {
    const rows: FuelVisitSnapshotRow[] = visits.map((v) => {
      const coords = effectiveVisitLatLng(v);
      return {
        id: v.id,
        title: this.visitDisplayTitle(v),
        completedAt: v.completedAt?.toISOString() ?? null,
        lat: coords?.lat ?? v.lat,
        lng: coords?.lng ?? v.lng,
        startGpsVerification: v.startGpsVerification ?? null,
        completeGpsVerification: v.completeGpsVerification ?? null,
        includedInRoute: planVisitIds.has(v.id),
        hasCoordinates: visitHasRoutableCoordinates(v),
      };
    });
    return { visits: rows, plannedMetricsSource: null, factMetricsSource: null };
  }

  private buildWarnings(
    snapshot: FuelCalculationSnapshot,
    compensationKm: number | null,
    routeAnchors?: FuelCalculationSnapshot["routeAnchors"],
    opts?: { hasShiftOrigin?: boolean },
  ): string[] {
    const warnings: string[] = [];
    const withCoords = snapshot.visits.filter((v) => v.hasCoordinates);
    const kmCalculated =
      compensationKm != null && Number.isFinite(compensationKm) && compensationKm > 0;
    // Zero completed visits is not a visit error. A refuel or an empty draft has no route to check.
    if (snapshot.visits.length > 0 && withCoords.length < 2 && !opts?.hasShiftOrigin) {
      warnings.push("insufficient_completed_visits");
    }
    // Only when this day's kilometres were calculated without a home or an end.
    if (
      kmCalculated &&
      routeAnchors &&
      (!routeAnchors.hasExplicitStart || !routeAnchors.hasExplicitEnd)
    ) {
      warnings.push("route_anchors_not_configured");
    }
    for (const v of snapshot.visits) {
      if (!v.hasCoordinates) {
        warnings.push(`visit_no_coordinates:${v.id}`);
      }
      if (
        v.completeGpsVerification === "OUTSIDE_RADIUS" ||
        v.completeGpsVerification === "NO_FIX" ||
        v.startGpsVerification === "OUTSIDE_RADIUS" ||
        v.startGpsVerification === "NO_FIX"
      ) {
        warnings.push(`visit_gps_review:${v.id}`);
      }
    }
    if (compensationKm == null && withCoords.length >= 1) {
      warnings.push("metrics_unavailable");
    }
    return warnings;
  }

  private async getOrCreateProfile(ownerId: string) {
    return (
      (await this.prisma.userFieldProfile.findUnique({ where: { userId: ownerId } })) ??
      (await this.prisma.userFieldProfile.create({ data: { userId: ownerId } }))
    );
  }

  private async actorForOwner(ownerId: string): Promise<AuthUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: ownerId },
      select: { id: true, email: true, role: true, fullName: true },
    });
    if (!user) {
      throw new BadRequestException("User not found");
    }
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      fullName: user.fullName,
    };
  }

  async recalculateForOwner(
    ownerId: string,
    dateStr: string,
    opts?: { createIfMissing?: boolean; dryRun?: boolean },
  ) {
    const actor = await this.actorForOwner(ownerId);
    return this.recalculate(actor, dateStr, opts);
  }

  async recalculate(
    actor: AuthUser | undefined,
    dateStr: string,
    opts?: { createIfMissing?: boolean; dryRun?: boolean },
  ): Promise<FuelDayView | null> {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = actor.id;
    const date = this.parseUtcDay(dateStr);
    const createIfMissing = opts?.createIfMissing !== false;
    const dryRun = opts?.dryRun === true;

    const existing = await this.findReportForKyivDay(ownerId, dateStr);
    if (existing && isFrozenFuelStatus(existing.compensationStatus)) {
      return this.getOrCreateDay(actor, dateStr, ownerId);
    }
    if (
      !existing &&
      !shouldCreateFuelReport({
        createIfMissing,
        hasExisting: false,
        ...(await this.dayActivityFlags(ownerId, dateStr)),
      })
    ) {
      return null;
    }

    const { dayStart, dayEnd } = this.kyivVisitWindow(dateStr);
    const dayShift = await this.prisma.fieldShift.findFirst({
      where: { ownerId, date: { gte: dayStart, lte: dayEnd } },
      orderBy: { startedAt: "desc" },
    });

    const profile = await this.getOrCreateProfile(ownerId);
    const doneVisitsAll = await this.loadDoneVisitsForDay(ownerId, dateStr);
    const frozenElsewhere = await this.visitIdsFrozenOnOtherDays(ownerId, existing?.id ?? null);
    const keptIds = new Set(
      visitsForDraftSnapshot(
        doneVisitsAll.map((visit) => visit.id),
        frozenElsewhere,
      ),
    );
    const doneVisits = doneVisitsAll.filter((visit) => keptIds.has(visit.id));
    const planVisitIdsOrdered = await this.loadPlanVisitIdsOrdered(ownerId, date);
    const planVisitIds = new Set(planVisitIdsOrdered);
    const doneVisitIds = doneVisits.map((v) => v.id);

    const [plannedMetrics, factVisitsMetrics, factGpsMetrics, routeAnchors, geometryBundle] =
      await Promise.all([
        this.routePlans.getRouteMetrics(dateStr, actor),
        this.routePlans.getFactRouteMetrics(dateStr, actor),
        this.routePlans.getFactGpsRouteMetrics(dateStr, actor),
        this.routePlans.getRouteAnchors(ownerId),
        this.routePlans.getRouteGeometryBundle(dateStr, actor),
      ]);

    const rawPolylineDistanceKm = geometryBundle.factGps.quality.rawDistanceKm ?? null;
    const snappedTrackDistanceKm =
      geometryBundle.factGps.quality.snappedDistanceKm ?? factGpsMetrics.distanceKm;
    const snapFailureReason = geometryBundle.factGps.quality.snapFailureReason ?? null;
    const gpsCompensationKm = resolveUsableGpsKm({
      snappedTrackDistanceKm,
      rawPolylineDistanceKm,
    });
    const routableVisitCount = doneVisits.filter((v) => visitHasRoutableCoordinates(v)).length;
    const visitCount = doneVisits.length;
    const mobilityMode = geometryBundle.mobilityMode ?? "CAR";
    const visitTrackContradiction =
      geometryBundle.compensationWarnings?.includes("visit_closed_off_address_unconfirmed") ===
        true || geometryBundle.compensationIneligibleReason === "visit_track_contradiction";
    const { plannedAssessment, payout } = this.resolveDayPayout({
      mobilityMode,
      plannedKmRaw: plannedMetrics.distanceKm,
      plannedSource: plannedMetrics.source,
      visitRouteKm: factVisitsMetrics.distanceKm,
      planVisitIds: planVisitIdsOrdered,
      doneVisitIds,
      hasTrackingEnabledShift: geometryBundle.factGps.quality.hasTrackingEnabledShift ?? false,
      filteredSampleCount: geometryBundle.factGps.quality.sampleCount,
      coverageRatio: geometryBundle.factGps.quality.coverageRatio,
      snappedTrackDistanceKm,
      snapFailureReason,
      lastSampleAt: geometryBundle.factGps.quality.lastSampleAt ?? null,
      lastDoneVisitCompletedAt: geometryBundle.factGps.quality.lastDoneVisitCompletedAt ?? null,
      gpsFarFromDayStops: geometryBundle.factGps.quality.gpsFarFromDayStops === true,
    });
    const compensationFactKind = payout.kind;
    const compensationKm = payout.compensationKm;
    const actualKm = compensationKm;
    const plannedKm = plannedAssessment.plannedKm;
    const factMetrics = factVisitsMetrics;
    const metricsSource =
      compensationFactKind === "fact_gps"
        ? factGpsMetrics.source !== "none"
          ? factGpsMetrics.source
          : "osrm"
        : compensationFactKind === "fact_visits"
          ? factVisitsMetrics.source !== "none"
            ? factVisitsMetrics.source
            : "fallback"
          : "none";

    const completedErrands = await this.routeErrands.loadCompletedErrandsForDay(ownerId, date);
    const errandRows: FuelErrandSnapshotRow[] = completedErrands.map((e) => ({
      id: e.id,
      kind: e.kind,
      label: e.label,
      addressText: e.addressText,
      completedAt: e.completedAt.toISOString(),
      lat: e.lat,
      lng: e.lng,
      completeGpsVerification: e.completeGpsVerification,
    }));
    const snapshot = this.buildSnapshot(doneVisits, planVisitIds);
    snapshot.errands = errandRows;
    snapshot.routableVisitCount = routableVisitCount;
    snapshot.plannedMetricsSource = plannedMetrics.source;
    snapshot.factMetricsSource = factVisitsMetrics.source;
    snapshot.factVisitsMetricsSource = factVisitsMetrics.source;
    snapshot.factGpsMetricsSource = factGpsMetrics.source;
    snapshot.compensationFactKind = compensationFactKind;
    snapshot.payoutPolicy = FUEL_PAYOUT_POLICY;
    snapshot.payoutPolicyVersion = FUEL_PAYOUT_POLICY_VERSION;
    snapshot.payoutReason = payout.payoutReason;
    snapshot.payoutConfirmedStopCount = payout.confirmedStopCount;
    snapshot.payoutPlanStopCount = payout.planStopCount;
    snapshot.rawPolylineDistanceKm = rawPolylineDistanceKm;
    snapshot.snappedTrackDistanceKm = snappedTrackDistanceKm;
    snapshot.snapFailureReason = snapFailureReason;
    snapshot.trackKm = snappedTrackDistanceKm ?? gpsCompensationKm;
    snapshot.trackMetricsSource = resolveTrackMetricsSource(factGpsMetrics.source);
    snapshot.visitRouteKm = factVisitsMetrics.distanceKm;
    snapshot.gpsCapKm = payout.gpsCapKm;
    snapshot.gpsUsable = payout.gpsUsable;
    snapshot.gpsExcludedReason = payout.gpsExcludedReason;
    snapshot.compensationIneligibleReason = payout.ineligibleReason;
    snapshot.coverageRatio = geometryBundle.factGps.quality.coverageRatio ?? null;
    snapshot.filteredSampleCount = geometryBundle.factGps.quality.sampleCount;
    snapshot.droppedReasons = geometryBundle.factGps.quality.droppedReasons ?? {};
    snapshot.reanchorUsed = geometryBundle.factGps.quality.reanchorUsed ?? false;
    snapshot.plannedKmDegraded = plannedAssessment.degraded;
    snapshot.routeAnchors = {
      startLabel: routeAnchors.startLabel,
      endLabel: routeAnchors.endLabel,
      hasExplicitStart: routeAnchors.hasExplicitStart,
      hasExplicitEnd: routeAnchors.hasExplicitEnd,
      usesSettingsAnchors: routeAnchors.hasExplicitStart || routeAnchors.hasExplicitEnd,
    };

    const receiptPrices = await this.loadReceiptPrices(ownerId);
    const selectedPrice = selectFuelDayPrice(
      kyivCalendarDayYmd(dateStr),
      receiptPrices,
      asFuelPricePerLiter(profile.fuelPricePerLiter),
    );
    const { litersEstimated, amountEstimated } = estimateFuelFromKm(compensationKm, {
      fuelLitersPer100km: profile.fuelLitersPer100km,
      fuelPricePerLiter: selectedPrice.pricePerLiter,
    });
    snapshot.fuelPricePerLiter = selectedPrice.pricePerLiter;
    snapshot.fuelPriceSource = selectedPrice.source;
    snapshot.fuelPriceReceiptDate = selectedPrice.receiptDate;

    const hasShiftOrigin =
      dayShift?.originLat != null &&
      dayShift?.originLng != null &&
      Number.isFinite(dayShift.originLat) &&
      Number.isFinite(dayShift.originLng);
    const warnings = this.buildWarnings(snapshot, compensationKm, snapshot.routeAnchors, {
      hasShiftOrigin,
    });
    if (geometryBundle.factGps.quality.degradedReason === "gps_partial_coverage") {
      warnings.push("gps_partial_coverage");
    }
    const gpsWarnings = collectFuelGpsWarnings({
      hasTrackingEnabledShift: geometryBundle.factGps.quality.hasTrackingEnabledShift ?? false,
      filteredSampleCount: geometryBundle.factGps.quality.sampleCount,
      rawPolylineDistanceKm,
      coverageRatio: geometryBundle.factGps.quality.coverageRatio,
      lastSampleAt: geometryBundle.factGps.quality.lastSampleAt ?? null,
      lastDoneVisitCompletedAt: geometryBundle.factGps.quality.lastDoneVisitCompletedAt ?? null,
      snappedTrackDistanceKm,
      visitRouteDistanceKm: factVisitsMetrics.distanceKm,
      snapFailureReason,
      plannedKmWarning: plannedAssessment.warning,
      mobilityMode,
      visitTrackContradiction,
      factGpsSource: factGpsMetrics.source,
    });
    for (const w of [...payout.warnings, ...gpsWarnings, ...(geometryBundle.compensationWarnings ?? [])]) {
      if (!warnings.includes(w)) warnings.push(w);
    }
    if (
      errandRows.some(
        (e) =>
          e.completeGpsVerification &&
          e.completeGpsVerification !== "VERIFIED" &&
          e.completeGpsVerification !== "NEARBY_WARNING",
      ) &&
      !warnings.includes("errand_gps_unverified")
    ) {
      warnings.push("errand_gps_unverified");
    }
    if (plannedAssessment.warning && !warnings.includes(plannedAssessment.warning)) {
      warnings.push(plannedAssessment.warning);
    }
    if (litersEstimated != null && amountEstimated == null && selectedPrice.pricePerLiter == null) {
      warnings.push("fuel_price_missing_for_uah_estimate");
    }
    if (compensationFactKind === "none") {
      if (payout.ineligibleReason === "non_vehicle_day") {
        warnings.push("non_vehicle_day");
      } else if (payout.ineligibleReason === "plan_without_completed_visits") {
        if (!warnings.includes("plan_without_completed_visits")) {
          warnings.push("plan_without_completed_visits");
        }
      } else if (payout.ineligibleReason === "visit_track_contradiction") {
        if (!warnings.includes("visit_closed_off_address_unconfirmed")) {
          warnings.push("visit_closed_off_address_unconfirmed");
        }
      } else if (!warnings.includes("compensation_review_required")) {
        warnings.push("compensation_review_required");
      }
    }
    for (const note of fuelVisitCountNotes({
      compensationKm,
      completedVisitCount: visitCount,
      storedVisitCount: existing?.visitCount ?? null,
      frozen: false,
    })) {
      if (!warnings.includes(note)) warnings.push(note);
    }
    snapshot.warnings = visibleFuelWarnings([...new Set(warnings)], {
      completedVisitCount: visitCount,
      compensationKm,
    });

    const writeDate = await this.canonicalDateForWrite(ownerId, date, existing?.id);
    const persisted = {
      shiftId: dayShift?.id ?? undefined,
      plannedKm: plannedKm ?? undefined,
      actualKm: actualKm ?? undefined,
      compensationKm: compensationKm ?? undefined,
      litersEstimated: litersEstimated ?? undefined,
      // Always persist amount when estimate produced it (incl. metricsSource=none paths).
      amountEstimated: amountEstimated,
      metricsSource,
      visitCount,
      calculationSnapshot: snapshot as unknown as Prisma.InputJsonValue,
    };

    let report: Prisma.FuelDayReportGetPayload<Record<string, never>>;
    if (dryRun) {
      report = {
        ...(existing ?? {
          id: "dry-run",
          ownerId,
          date: writeDate,
          compensationStatus: FuelCompensationStatus.DRAFT,
          managerNote: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
        ...persisted,
        plannedKm,
        actualKm,
        compensationKm,
        litersEstimated,
        amountEstimated: amountEstimated ?? null,
        shiftId: dayShift?.id ?? existing?.shiftId ?? null,
        metricsSource,
        visitCount,
        calculationSnapshot: snapshot as unknown as Prisma.JsonValue,
      } as Prisma.FuelDayReportGetPayload<Record<string, never>>;
    } else {
      report = existing
        ? await this.prisma.fuelDayReport.update({
            where: { id: existing.id },
            data: { ...persisted, date: writeDate, plannedKm, actualKm, compensationKm, litersEstimated },
          })
        : await this.prisma.fuelDayReport.create({
            data: {
              ownerId,
              date: writeDate,
              ...persisted,
              compensationStatus: FuelCompensationStatus.DRAFT,
            },
          });

      if (dayShift && plannedKm != null && !plannedAssessment.degraded) {
        await this.prisma.fieldShift.update({
          where: { id: dayShift.id },
          data: { plannedDistanceKm: plannedKm },
        });
      }
    }

    const refuelData = await this.refuels.listForDay(actor, dateStr, ownerId);
    return {
      report,
      profile,
      breakdown: snapshot.visits,
      warnings: snapshot.warnings ?? [],
      plannedMetrics,
      factMetrics,
      factVisitsMetrics,
      factGpsMetrics,
      compensationFactKind,
      snapFailureReason: snapshot.snapFailureReason ?? geometryBundle.factGps.quality.snapFailureReason ?? null,
      rawPolylineDistanceKm: snapshot.rawPolylineDistanceKm ?? geometryBundle.factGps.quality.rawDistanceKm ?? null,
      snappedTrackDistanceKm: snapshot.snappedTrackDistanceKm ?? geometryBundle.factGps.quality.snappedDistanceKm ?? null,
      routeAnchors: snapshot.routeAnchors,
      refuels: refuelData.items,
      refuelTotals: refuelData.totals,
      mobilityMode: geometryBundle.mobilityMode ?? "CAR",
      mobilityNote: geometryBundle.mobilityNote ?? null,
      shiftId: geometryBundle.shiftId ?? dayShift?.id ?? null,
      completedVisitCount: visitCount,
      routableVisitCount,
      storedVisitCount: visitCount,
      completedErrandCount: errandRows.length,
      errands: errandRows,
    };
  }

  async getOrCreateDay(
    actor: AuthUser | undefined,
    dateStr: string,
    ownerIdOverride?: string,
    opts?: { createIfMissing?: boolean },
  ): Promise<FuelDayView> {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = await this.resolveOwnerId(actor, ownerIdOverride);
    const date = this.parseUtcDay(dateStr);

    const report = await this.findReportForKyivDay(ownerId, dateStr);

    if (!report) {
      const activity = await this.dayActivityFlags(ownerId, dateStr);
      if (
        !shouldCreateFuelReport({
          createIfMissing: opts?.createIfMissing === true,
          hasExisting: false,
          ...activity,
        })
      ) {
        throw new NotFoundException("Немає зміни, завершених візитів чи заправки за цей день");
      }
      const actorForRecalc =
        ownerId === actor.id ? actor : await this.actorForOwner(ownerId);
      const created = await this.recalculate(actorForRecalc, dateStr, { createIfMissing: true });
      if (!created) {
        throw new NotFoundException("Немає зміни, завершених візитів чи заправки за цей день");
      }
      return created;
    }

    const actorForMetrics =
      ownerId === actor.id ? actor : await this.actorForOwner(ownerId);
    const snapshot = (report.calculationSnapshot ?? { visits: [] }) as FuelCalculationSnapshot;
    const policyStale = snapshot.payoutPolicyVersion !== FUEL_PAYOUT_POLICY_VERSION;

    // Policy version bump → recalc DRAFT/REJECTED only (not SUBMITTED/APPROVED/PAID).
    if (
      (report.compensationStatus === FuelCompensationStatus.DRAFT ||
        report.compensationStatus === FuelCompensationStatus.REJECTED) &&
      policyStale
    ) {
      const actorForRecalc =
        ownerId === actor.id ? actor : await this.actorForOwner(ownerId);
      const refreshed = await this.recalculate(actorForRecalc, dateStr);
      if (!refreshed) {
        throw new NotFoundException("Немає зміни, завершених візитів чи заправки за цей день");
      }
      return refreshed;
    }

    const [
      plannedMetrics,
      factVisitsMetrics,
      factGpsMetrics,
      geometryBundle,
      planVisitIdsOrdered,
      receiptPrices,
      priceProfile,
    ] = await Promise.all([
      this.routePlans.getRouteMetrics(dateStr, actorForMetrics),
      this.routePlans.getFactRouteMetrics(dateStr, actorForMetrics),
      this.routePlans.getFactGpsRouteMetrics(dateStr, actorForMetrics),
      this.routePlans.getRouteGeometryBundle(dateStr, actorForMetrics),
      this.loadPlanVisitIdsOrdered(ownerId, date),
      this.loadReceiptPrices(ownerId),
      this.getOrCreateProfile(ownerId),
    ]);

    const doneVisitIds = (snapshot.visits ?? []).map((v) => v.id);
    const liveDone = await this.loadDoneVisitsForDay(ownerId, dateStr);
    const liveVisitIds = liveDone.map((visit) => visit.id);
    const frozenElsewhere = await this.visitIdsFrozenOnOtherDays(ownerId, report.id);
    const expectedDraftIds = visitsForDraftSnapshot(liveVisitIds, frozenElsewhere);
    const editable =
      report.compensationStatus === FuelCompensationStatus.DRAFT ||
      report.compensationStatus === FuelCompensationStatus.REJECTED;
    const visitSetStale = !sameVisitIdSet(
      doneVisitIds,
      editable ? expectedDraftIds : liveVisitIds,
    );
    const liveErrands = await this.routeErrands.loadCompletedErrandsForDay(ownerId, date);
    const liveErrandIds = liveErrands.map((e) => e.id);
    const storedErrandIds = (snapshot.errands ?? []).map((e) => e.id);
    const errandSetStale = !sameVisitIdSet(storedErrandIds, liveErrandIds);
    const mobilityMode = geometryBundle.mobilityMode ?? "CAR";
    const { payout: livePayout } = this.resolveDayPayout({
      mobilityMode,
      plannedKmRaw: plannedMetrics.distanceKm,
      plannedSource: plannedMetrics.source,
      visitRouteKm: factVisitsMetrics.distanceKm,
      planVisitIds: planVisitIdsOrdered,
      doneVisitIds,
      hasTrackingEnabledShift: geometryBundle.factGps.quality.hasTrackingEnabledShift ?? false,
      filteredSampleCount: geometryBundle.factGps.quality.sampleCount,
      coverageRatio: geometryBundle.factGps.quality.coverageRatio,
      snappedTrackDistanceKm:
        geometryBundle.factGps.quality.snappedDistanceKm ?? factGpsMetrics.distanceKm,
      snapFailureReason: geometryBundle.factGps.quality.snapFailureReason ?? null,
      lastSampleAt: geometryBundle.factGps.quality.lastSampleAt ?? null,
      lastDoneVisitCompletedAt: geometryBundle.factGps.quality.lastDoneVisitCompletedAt ?? null,
      gpsFarFromDayStops: geometryBundle.factGps.quality.gpsFarFromDayStops === true,
    });
    const liveKind = livePayout.kind;
    const liveKm = livePayout.compensationKm;
    const storedKind = snapshot.compensationFactKind;
    const storedKm = report.compensationKm;
    const kmStale =
      storedKm == null && liveKm != null
        ? true
        : storedKm != null && liveKm == null
          ? true
          : storedKm != null && liveKm != null && Math.abs(storedKm - liveKm) > 0.05;
    // Card «Маршрут по візитах» uses live factVisits; payout must not lag behind.
    const storedVisitRouteKm = snapshot.visitRouteKm ?? null;
    const liveVisitRouteKm = factVisitsMetrics.distanceKm;
    const visitRouteKmStale =
      storedVisitRouteKm == null && liveVisitRouteKm != null
        ? liveVisitRouteKm >= 0.1
        : storedVisitRouteKm != null && liveVisitRouteKm == null
          ? storedVisitRouteKm >= 0.1
          : storedVisitRouteKm != null &&
            liveVisitRouteKm != null &&
            Math.abs(storedVisitRouteKm - liveVisitRouteKm) > 0.1;
    const selectedPrice = selectFuelDayPrice(
      kyivCalendarDayYmd(dateStr),
      receiptPrices,
      asFuelPricePerLiter(priceProfile.fuelPricePerLiter),
    );
    const priceStale = editable && fuelPriceChanged(snapshot, selectedPrice);
    const completedVisitCount = liveDone.length;
    const routableVisitCount = liveDone.filter((visit) => visitHasRoutableCoordinates(visit)).length;
    const storedVisitCount = report.visitCount;
    const countStale = (storedVisitCount ?? 0) !== completedVisitCount;

    if (
      (report.compensationStatus === FuelCompensationStatus.DRAFT ||
        report.compensationStatus === FuelCompensationStatus.REJECTED) &&
      (storedKind !== liveKind ||
        kmStale ||
        visitRouteKmStale ||
        visitSetStale ||
        errandSetStale ||
        priceStale ||
        countStale)
    ) {
      const actorForRecalc =
        ownerId === actor.id ? actor : await this.actorForOwner(ownerId);
      const refreshed = await this.recalculate(actorForRecalc, dateStr);
      if (!refreshed) {
        throw new NotFoundException("Немає зміни, завершених візитів чи заправки за цей день");
      }
      return refreshed;
    }

    if (shouldMarkReportStale(report.compensationStatus, doneVisitIds, liveVisitIds)) {
      await this.markReportStale(report);
    }

    const profile = await this.getOrCreateProfile(ownerId);
    const breakdown = snapshot.visits ?? [];
    const routeAnchors = await this.routePlans.getRouteAnchors(ownerId);
    const routeAnchorsSnapshot = {
      startLabel: routeAnchors.startLabel,
      endLabel: routeAnchors.endLabel,
      hasExplicitStart: routeAnchors.hasExplicitStart,
      hasExplicitEnd: routeAnchors.hasExplicitEnd,
      usesSettingsAnchors: routeAnchors.hasExplicitStart || routeAnchors.hasExplicitEnd,
    };
    const warnings = visibleFuelWarnings(
      this.buildWarnings(
        { visits: breakdown, plannedMetricsSource: null, factMetricsSource: null },
        report.compensationKm,
        snapshot.routeAnchors,
      ),
      {
        completedVisitCount,
        compensationKm: report.compensationKm,
      },
    );
    if (storedKind !== liveKind || kmStale || visitSetStale || errandSetStale) {
      warnings.push("report_stale");
    }
    if (
      liveErrands.some(
        (e) =>
          e.completeGpsVerification &&
          e.completeGpsVerification !== "VERIFIED" &&
          e.completeGpsVerification !== "NEARBY_WARNING",
      ) &&
      !warnings.includes("errand_gps_unverified")
    ) {
      warnings.push("errand_gps_unverified");
    }
    for (const note of fuelVisitCountNotes({
      compensationKm: report.compensationKm,
      completedVisitCount,
      storedVisitCount,
      frozen: !editable,
    })) {
      if (!warnings.includes(note)) warnings.push(note);
    }

    const errandRows: FuelErrandSnapshotRow[] = liveErrands.map((e) => ({
      id: e.id,
      kind: e.kind,
      label: e.label,
      addressText: e.addressText,
      completedAt: e.completedAt.toISOString(),
      lat: e.lat,
      lng: e.lng,
      completeGpsVerification: e.completeGpsVerification,
    }));

    const refuelData = await this.refuels.listForDay(actor, dateStr, ownerId);
    return {
      report,
      profile,
      breakdown,
      warnings,
      plannedMetrics,
      factMetrics: factVisitsMetrics,
      factVisitsMetrics,
      factGpsMetrics,
      compensationFactKind: snapshot.compensationFactKind ?? liveKind,
      snapFailureReason: snapshot.snapFailureReason ?? geometryBundle.factGps.quality.snapFailureReason ?? null,
      rawPolylineDistanceKm: snapshot.rawPolylineDistanceKm ?? geometryBundle.factGps.quality.rawDistanceKm ?? null,
      snappedTrackDistanceKm: snapshot.snappedTrackDistanceKm ?? geometryBundle.factGps.quality.snappedDistanceKm ?? null,
      routeAnchors: routeAnchorsSnapshot,
      refuels: refuelData.items,
      refuelTotals: refuelData.totals,
      mobilityMode: geometryBundle.mobilityMode ?? "CAR",
      mobilityNote: geometryBundle.mobilityNote ?? null,
      shiftId: geometryBundle.shiftId ?? null,
      completedVisitCount,
      routableVisitCount,
      storedVisitCount,
      completedErrandCount: errandRows.length,
      errands: editable ? errandRows : (snapshot.errands ?? errandRows),
    };
  }

  async patchDay(
    actor: AuthUser | undefined,
    dateStr: string,
    body: { compensationStatus?: FuelCompensationStatus; managerNote?: string | null },
    requestedOwnerId?: string,
  ) {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = await this.resolveOwnerId(actor, requestedOwnerId);
    const isSelf = ownerId === actor.id;
    const isSupervisor = actor.role === UserRole.ADMIN || actor.role === UserRole.LEAD;
    const date = this.parseUtcDay(dateStr);

    const existing = await this.prisma.fuelDayReport.findUnique({
      where: { ownerId_date: { ownerId, date } },
    });
    if (!existing) {
      throw new BadRequestException("Fuel report not found; recalculate first");
    }

    const nextStatus = body.compensationStatus;
    if (nextStatus === FuelCompensationStatus.SUBMITTED) {
      if (!isSelf) {
        throw new ForbiddenException("Only the report owner can submit");
      }
      if (
        existing.compensationStatus !== FuelCompensationStatus.DRAFT &&
        existing.compensationStatus !== FuelCompensationStatus.REJECTED
      ) {
        throw new BadRequestException("Report already submitted");
      }
    } else if (
      nextStatus === FuelCompensationStatus.APPROVED ||
      nextStatus === FuelCompensationStatus.REJECTED
    ) {
      if (!isSupervisor) {
        throw new ForbiddenException("Only a lead or admin can approve or reject");
      }
      if (existing.compensationStatus !== FuelCompensationStatus.SUBMITTED) {
        throw new BadRequestException("Report must be submitted before approval");
      }
    } else if (nextStatus === FuelCompensationStatus.PAID) {
      if (actor.role !== UserRole.ADMIN) {
        throw new ForbiddenException("Only admin can mark as paid");
      }
      if (existing.compensationStatus !== FuelCompensationStatus.APPROVED) {
        throw new BadRequestException("Report must be approved before paid");
      }
    }

    const data: Prisma.FuelDayReportUpdateInput = {};
    if (body.managerNote !== undefined) {
      if (!isSelf && !isSupervisor) {
        throw new ForbiddenException("Cannot update note for this report");
      }
      data.managerNote = body.managerNote;
    }
    if (nextStatus === FuelCompensationStatus.SUBMITTED) {
      if (existing.compensationKm == null) {
        throw new BadRequestException("Cannot submit without calculated distance");
      }
      data.compensationStatus = FuelCompensationStatus.SUBMITTED;
      data.submittedAt = new Date();
    } else if (nextStatus) {
      data.compensationStatus = nextStatus;
    }

    const report = await this.prisma.fuelDayReport.update({
      where: { id: existing.id },
      data,
    });
    const profile = await this.getOrCreateProfile(ownerId);
    return { report, profile };
  }

  async deleteDay(
    actor: AuthUser | undefined,
    dateStr: string,
    ownerIdOverride?: string,
    transferTo?: string,
  ) {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = await this.resolveOwnerId(actor, ownerIdOverride);
    const report = await this.findReportForKyivDay(ownerId, dateStr);
    if (!report) throw new NotFoundException("Fuel report not found");

    const refuelCount = await this.prisma.fuelRefuelEntry.count({
      where: { fuelDayReportId: report.id },
    });
    const { dayStart, dayEnd } = this.kyivVisitWindow(dateStr);
    const siblings = await this.prisma.fuelDayReport.count({
      where: { ownerId, date: { gte: dayStart, lte: dayEnd } },
    });
    const visitIds = visitIdsFromSnapshot(report.calculationSnapshot);
    const empty =
      visitIds.length === 0 &&
      (report.visitCount == null || report.visitCount === 0) &&
      report.compensationKm == null;
    const decision = decideFuelDayDelete({
      isOwner: ownerId === actor.id,
      isSupervisor: actor.role === UserRole.ADMIN || actor.role === UserRole.LEAD,
      status: report.compensationStatus,
      refuelCount,
      duplicate: siblings > 1,
      empty,
      transferTo,
    });
    if (!decision.ok) {
      if (decision.code === "forbidden") {
        throw new ForbiddenException("Можна видалити лише свій день");
      }
      if (decision.code === "refuels") {
        throw new BadRequestException(
          "Спочатку перенесіть або видаліть заправку. Чек не зникає разом із днем",
        );
      }
      if (decision.code === "not_empty_or_duplicate") {
        throw new BadRequestException("Керівник може прибрати лише дубль або порожню чернетку");
      }
      throw new BadRequestException("Надісланий, затверджений або виплачений день не видаляється");
    }

    if (decision.transfer) {
      const targetYmd = (transferTo ?? "").trim().slice(0, 10);
      const target = await this.findReportForKyivDay(ownerId, targetYmd);
      if (!target || target.id === report.id) {
        throw new BadRequestException("Немає дня, на який можна перенести заправку");
      }
      await this.prisma.$transaction(async (tx) => {
        await tx.fuelRefuelEntry.updateMany({
          where: { fuelDayReportId: report.id },
          data: { fuelDayReportId: target.id, date: target.date },
        });
        await tx.fuelDayReport.delete({ where: { id: report.id } });
      });
    } else {
      await this.prisma.fuelDayReport.delete({ where: { id: report.id } });
    }
    return { ok: true as const };
  }

  private async findReportForKyivDay(ownerId: string, dateStr: string) {
    const { dayStart, dayEnd } = this.kyivVisitWindow(dateStr);
    const canonical = this.parseUtcDay(dateStr);
    const rows = await this.prisma.fuelDayReport.findMany({
      where: { ownerId, date: { gte: dayStart, lte: dayEnd } },
    });
    const exact = rows.find((row) => row.date.getTime() === canonical.getTime());
    const pool = rows.length > 0 ? rows : exact ? [exact] : [];
    if (pool.length === 0) {
      return this.prisma.fuelDayReport.findUnique({
        where: { ownerId_date: { ownerId, date: canonical } },
      });
    }
    const keeper = pickFuelReportKeeper(
      pool.map((row) => ({
        id: row.id,
        ownerId: row.ownerId,
        date: row.date,
        shiftId: row.shiftId,
        status: row.compensationStatus,
        visitIds: [],
        refuelIds: [],
        compensationKm: row.compensationKm,
        amountEstimated: row.amountEstimated == null ? null : Number(row.amountEstimated),
        updatedAt: row.updatedAt,
      })),
    );
    return pool.find((row) => row.id === keeper.id) ?? null;
  }

  private async canonicalDateForWrite(
    ownerId: string,
    canonical: Date,
    keepId?: string,
  ): Promise<Date> {
    const clash = await this.prisma.fuelDayReport.findUnique({
      where: { ownerId_date: { ownerId, date: canonical } },
      select: { id: true },
    });
    if (clash && clash.id !== keepId) {
      if (!keepId) return canonical;
      const current = await this.prisma.fuelDayReport.findUnique({
        where: { id: keepId },
        select: { date: true },
      });
      return current?.date ?? canonical;
    }
    return canonical;
  }

  private async dayActivityFlags(ownerId: string, dateStr: string): Promise<{
    hasShift: boolean;
    hasVisits: boolean;
    hasRefuel: boolean;
  }> {
    const { dayStart, dayEnd } = this.kyivVisitWindow(dateStr);
    const dateKey = this.parseUtcDay(dateStr);
    const [shift, visit, refuel, errand] = await Promise.all([
      this.prisma.fieldShift.findFirst({
        where: { ownerId, date: { gte: dayStart, lte: dayEnd } },
        select: { id: true },
      }),
      this.prisma.visit.findFirst({
        where: {
          ownerId,
          status: VisitStatus.DONE,
          OR: [
            { startsAt: { gte: dayStart, lte: dayEnd } },
            { startsAt: null, completedAt: { gte: dayStart, lte: dayEnd } },
          ],
        },
        select: { id: true },
      }),
      this.prisma.fuelRefuelEntry.findFirst({
        where: { ownerId, date: { gte: dayStart, lte: dayEnd } },
        select: { id: true },
      }),
      this.prisma.routeErrandStop.findFirst({
        where: { ownerId, date: dateKey, completedAt: { not: null } },
        select: { id: true },
      }),
    ]);
    return {
      hasShift: shift != null,
      hasVisits: visit != null || errand != null,
      hasRefuel: refuel != null,
    };
  }

  private async visitIdsFrozenOnOtherDays(
    ownerId: string,
    exceptReportId: string | null,
  ): Promise<Set<string>> {
    const rows = await this.prisma.fuelDayReport.findMany({
      where: {
        ownerId,
        compensationStatus: {
          in: [
            FuelCompensationStatus.SUBMITTED,
            FuelCompensationStatus.APPROVED,
            FuelCompensationStatus.PAID,
          ],
        },
        ...(exceptReportId ? { id: { not: exceptReportId } } : {}),
      },
      select: { calculationSnapshot: true },
    });
    const ids = new Set<string>();
    for (const row of rows) {
      for (const id of visitIdsFromSnapshot(row.calculationSnapshot)) ids.add(id);
    }
    return ids;
  }

  private async markReportStale(report: { id: string; calculationSnapshot: unknown }) {
    const snapshot = (report.calculationSnapshot ?? { visits: [] }) as FuelCalculationSnapshot;
    if (snapshot.warnings?.includes("report_stale")) return snapshot;
    const next = withReportStaleWarning(snapshot);
    await this.prisma.fuelDayReport.update({
      where: { id: report.id },
      data: { calculationSnapshot: next as unknown as Prisma.InputJsonValue },
    });
    return next;
  }

  async getPending(
    actor: AuthUser | undefined,
    fromStr: string,
    toStr: string,
  ) {
    if (!actor) throw new BadRequestException("User is required");
    if (actor.role !== UserRole.ADMIN && actor.role !== UserRole.LEAD) {
      throw new ForbiddenException("Only lead or admin can list pending fuel reports");
    }
    const from = kyivDayBounds(fromStr).from;
    const to = kyivDayBounds(toStr).to;
    if (to < from) {
      throw new BadRequestException("from must be <= to");
    }
    const allowed = await getAllowedOwnerIds(this.prisma, actor);
    const ownerFilter: Prisma.FuelDayReportWhereInput["ownerId"] =
      allowed === "all" ? undefined : { in: allowed };

    const reports = await this.prisma.fuelDayReport.findMany({
      where: {
        compensationStatus: FuelCompensationStatus.SUBMITTED,
        date: { gte: from, lte: to },
        ...(ownerFilter != null ? { ownerId: ownerFilter } : {}),
      },
      include: {
        owner: { select: { id: true, fullName: true, email: true } },
      },
      orderBy: [{ submittedAt: "desc" }, { date: "desc" }],
    });

    const refuelTotals = await this.refuels.getTotalsByReportIds(reports.map((r) => r.id));

    return {
      from: fromStr,
      to: toStr,
      items: reports.map((r) => ({
        report: r,
        owner: r.owner,
        refuelTotals: refuelTotals.get(r.id) ?? { count: 0, liters: 0, amount: 0 },
      })),
    };
  }

  private enumerateDateStrings(fromStr: string, toStr: string): string[] {
    const from = this.parseUtcDay(fromStr);
    const to = this.parseUtcDay(toStr);
    if (to < from) {
      throw new BadRequestException("from must be <= to");
    }
    const days: string[] = [];
    const cur = new Date(from);
    while (cur <= to) {
      days.push(cur.toISOString().slice(0, 10));
      cur.setUTCDate(cur.getUTCDate() + 1);
      if (days.length > MAX_EXPORT_DAYS) {
        throw new BadRequestException(`Range exceeds ${MAX_EXPORT_DAYS} days`);
      }
    }
    return days;
  }

  async getRange(
    actor: AuthUser | undefined,
    fromStr: string,
    toStr: string,
    ownerIdOverride?: string,
  ) {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = await this.resolveOwnerId(actor, ownerIdOverride);
    const days = this.enumerateDateStrings(fromStr, toStr);

    const actorForRecalc = ownerId === actor.id ? actor : await this.actorForOwner(ownerId);
    const rangeFrom = kyivDayBounds(fromStr).from;
    const rangeTo = kyivDayBounds(toStr).to;
    const [reportRows, shiftRows, refuelRows, visitRows] = await Promise.all([
      this.prisma.fuelDayReport.findMany({
        where: { ownerId, date: { gte: rangeFrom, lte: rangeTo } },
        select: { date: true },
      }),
      this.prisma.fieldShift.findMany({
        where: { ownerId, date: { gte: rangeFrom, lte: rangeTo } },
        select: { date: true },
      }),
      this.prisma.fuelRefuelEntry.findMany({
        where: { ownerId, date: { gte: rangeFrom, lte: rangeTo } },
        select: { date: true },
      }),
      this.prisma.visit.findMany({
        where: {
          ownerId,
          status: VisitStatus.DONE,
          OR: [
            { startsAt: { gte: rangeFrom, lte: rangeTo } },
            { startsAt: null, completedAt: { gte: rangeFrom, lte: rangeTo } },
          ],
        },
        select: { startsAt: true, completedAt: true },
      }),
    ]);
    const reportDays = new Set(reportRows.map((row) => kyivCalendarDayYmd(row.date)));
    const activeDays = new Set<string>();
    for (const row of shiftRows) activeDays.add(kyivCalendarDayYmd(row.date));
    for (const row of refuelRows) activeDays.add(kyivCalendarDayYmd(row.date));
    for (const row of visitRows) {
      const ymd = row.startsAt
        ? kyivCalendarDayYmd(row.startsAt)
        : row.completedAt
          ? kyivCalendarDayYmd(row.completedAt)
          : null;
      if (ymd) activeDays.add(ymd);
    }

    const items: Awaited<ReturnType<FieldFuelService["getOrCreateDay"]>>[] = [];
    for (const dateStr of days) {
      if (!reportDays.has(dateStr) && !activeDays.has(dateStr)) continue;
      if (!reportDays.has(dateStr)) {
        const created = await this.recalculate(actorForRecalc, dateStr, { createIfMissing: true });
        if (created) items.push(created);
      } else {
        items.push(await this.getOrCreateDay(actor, dateStr, ownerId));
      }
    }

    let totalKm = 0;
    let totalLiters = 0;
    let totalAmount = 0;
    let daysWithReport = 0;
    let daysDraft = 0;
    let daysWithoutCalc = 0;

    const dayRows = items.map((item) => {
      const r = item.report;
      if (r.compensationKm != null) {
        totalKm += r.compensationKm;
        daysWithReport += 1;
      } else {
        daysWithoutCalc += 1;
      }
      if (r.litersEstimated != null) totalLiters += r.litersEstimated;
      if (r.amountEstimated != null) totalAmount += Number(r.amountEstimated);
      if (r.compensationStatus === FuelCompensationStatus.DRAFT) daysDraft += 1;

      const refuelTotals: FuelRefuelTotals = item.refuelTotals ?? {
        count: 0,
        liters: 0,
        amount: 0,
      };

      return {
        date: kyivCalendarDayYmd(r.date),
        report: r,
        breakdown: item.breakdown,
        warnings: item.warnings,
        refuelCount: refuelTotals.count,
        refuelLitersTotal: refuelTotals.liters,
        refuelAmountTotal: refuelTotals.amount,
        completedVisitCount: item.completedVisitCount,
        routableVisitCount: item.routableVisitCount,
        storedVisitCount: item.storedVisitCount,
      };
    });

    const profile = await this.getOrCreateProfile(ownerId);
    const owner = await this.prisma.user.findUnique({
      where: { id: ownerId },
      select: { id: true, fullName: true, email: true },
    });

    return {
      from: fromStr,
      to: toStr,
      owner,
      profile,
      totals: {
        totalKm: Math.round(totalKm * 10) / 10,
        totalLiters: Math.round(totalLiters * 1000) / 1000,
        totalAmount: Math.round(totalAmount * 100) / 100,
        daysWithReport,
        daysDraft,
        daysWithoutCalc,
        dayCount: days.length,
      },
      days: dayRows,
    };
  }

  async exportReport(
    actor: AuthUser | undefined,
    fromStr: string,
    toStr: string,
    format: "csv" | "xlsx",
    ownerIdOverride?: string,
  ): Promise<StreamableFile> {
    const range = await this.getRange(actor, fromStr, toStr, ownerIdOverride);
    const managerName = range.owner?.fullName || range.owner?.email || "—";
    const vehicle = range.profile.vehicleLabel ?? "";
    const streetsByVisitId = await this.streetLabelsForSnapshots(range.days);

    const summaryRows = range.days.map((d) => ({
      Date: d.date,
      Manager: managerName,
      Visits: d.completedVisitCount ?? d.report.visitCount ?? 0,
      Streets: this.streetsCellForDay(d.report.calculationSnapshot, streetsByVisitId),
      "Plan km": d.report.plannedKm ?? "",
      "Fact km": d.report.actualKm ?? "",
      "Compensation km": d.report.compensationKm ?? "",
      Liters: d.report.litersEstimated ?? "",
      "Amount UAH": d.report.amountEstimated != null ? Number(d.report.amountEstimated) : "",
      "Refuel count": d.refuelCount ?? 0,
      "Refuel liters": d.refuelLitersTotal ?? 0,
      "Refuel amount UAH": d.refuelAmountTotal ?? 0,
      Status: d.report.compensationStatus,
      Vehicle: vehicle,
      Note: d.report.managerNote ?? "",
    }));

    const visitRows: Record<string, string | number>[] = [];
    for (const d of range.days) {
      const snapshot = (d.report.calculationSnapshot ?? { visits: [] }) as FuelCalculationSnapshot;
      for (let i = 0; i < (snapshot.visits ?? []).length; i++) {
        const v = snapshot.visits[i]!;
        visitRows.push({
          Date: d.date,
          "#": i + 1,
          Visit: v.title ?? v.id,
          Street: streetsByVisitId.get(v.id) || v.title || "",
          "Completed at": v.completedAt ?? "",
          Lat: v.lat ?? "",
          Lng: v.lng ?? "",
          "In route plan": v.includedInRoute ? "yes" : "no",
          "GPS start": v.startGpsVerification ?? "",
          "GPS complete": v.completeGpsVerification ?? "",
        });
      }
    }

    const baseName = `fuel-${fromStr}-${toStr}`;

    if (format === "csv") {
      const header = Object.keys(summaryRows[0] ?? { Date: "" }).join(",");
      const lines = summaryRows.map((row) =>
        Object.values(row)
          .map((v) => {
            const s = String(v ?? "");
            return s.includes(",") || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
          })
          .join(","),
      );
      const csv = [header, ...lines].join("\n");
      const buffer = Buffer.from("\uFEFF" + csv, "utf-8");
      return new StreamableFile(buffer, {
        type: "text/csv; charset=utf-8",
        disposition: `attachment; filename="${baseName}.csv"`,
      });
    }

    const wb = XLSX.utils.book_new();
    const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
    XLSX.utils.book_append_sheet(wb, wsSummary, "By day");
    const wsVisits = XLSX.utils.json_to_sheet(
      visitRows.length > 0 ? visitRows : [{ Date: "", Visit: "No visits" }],
    );
    XLSX.utils.book_append_sheet(wb, wsVisits, "Visits");
    const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
    return new StreamableFile(buffer, {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      disposition: `attachment; filename="${baseName}.xlsx"`,
    });
  }

  private async streetLabelsForSnapshots(
    days: Array<{ report: { calculationSnapshot: unknown } }>,
  ): Promise<Map<string, string>> {
    const ids = new Set<string>();
    for (const day of days) {
      for (const id of visitIdsFromSnapshot(day.report.calculationSnapshot)) ids.add(id);
    }
    const labels = new Map<string, string>();
    if (ids.size === 0) return labels;
    const visits = await this.prisma.visit.findMany({
      where: { id: { in: [...ids] } },
      select: {
        id: true,
        title: true,
        addressText: true,
        contact: { select: { address: true, addressInfo: true } },
        company: { select: { address: true } },
        contactAddress: { select: { city: true, addressText: true } },
        companyAddress: { select: { city: true, addressText: true } },
      },
    });
    for (const visit of visits) {
      const label = fuelPointAddressLabel(visit);
      if (label) labels.set(visit.id, label);
    }
    return labels;
  }

  private streetsCellForDay(snapshot: unknown, labels: Map<string, string>): string {
    const visits =
      snapshot && typeof snapshot === "object" && Array.isArray((snapshot as { visits?: unknown }).visits)
        ? ((snapshot as { visits: Array<{ id?: string; title?: string | null }> }).visits ?? [])
        : [];
    return fuelDayStreetsCell(
      visits.map((visit) => {
        const id = typeof visit?.id === "string" ? visit.id : "";
        return (id && labels.get(id)) || visit?.title || "";
      }),
    );
  }

  async getProfile(actor: AuthUser | undefined) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    return this.getOrCreateProfile(actor.id);
  }

  async updateProfile(
    actor: AuthUser | undefined,
    body: {
      fuelLitersPer100km?: number;
      fuelPricePerLiter?: number | null;
      vehicleLabel?: string | null;
      usePersonalCar?: boolean;
    },
  ) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    const data: Prisma.UserFieldProfileUpdateInput = {};
    if (body.fuelLitersPer100km != null && Number.isFinite(body.fuelLitersPer100km)) {
      data.fuelLitersPer100km = body.fuelLitersPer100km;
    }
    if (body.fuelPricePerLiter !== undefined) {
      data.fuelPricePerLiter =
        body.fuelPricePerLiter == null
          ? null
          : new Prisma.Decimal(body.fuelPricePerLiter);
    }
    if (body.vehicleLabel !== undefined) {
      data.vehicleLabel = body.vehicleLabel;
    }
    if (body.usePersonalCar !== undefined) {
      data.usePersonalCar = body.usePersonalCar;
    }

    const saved = await this.prisma.userFieldProfile.upsert({
      where: { userId: actor.id },
      create: {
        userId: actor.id,
        fuelLitersPer100km: body.fuelLitersPer100km ?? undefined,
        fuelPricePerLiter:
          body.fuelPricePerLiter == null ? undefined : new Prisma.Decimal(body.fuelPricePerLiter),
        vehicleLabel: body.vehicleLabel ?? undefined,
        usePersonalCar: body.usePersonalCar ?? undefined,
      },
      update: data,
    });
    if (body.fuelPricePerLiter !== undefined) {
      await this.refreshEditablePricesFromProfile(actor.id);
    }
    return saved;
  }

  private async loadReceiptPrices(ownerId: string): Promise<FuelReceiptPrice[]> {
    const rows = await this.prisma.fuelRefuelEntry.findMany({
      where: { ownerId },
      select: { id: true, date: true, amount: true, liters: true, createdAt: true },
    });
    return rows.map((row) => ({
      id: row.id,
      dateYmd: kyivCalendarDayYmd(row.date),
      amount: Number(row.amount),
      liters: Number(row.liters),
      createdAt: row.createdAt,
    }));
  }

  /** Draft and rejected days from this receipt until the next one pick up its price. */
  async refreshEditablePricesFromReceipt(ownerId: string, receiptYmd: string): Promise<void> {
    const ymd = kyivCalendarDayYmd(receiptYmd);
    const receipts = await this.loadReceiptPrices(ownerId);
    const nextYmd = receipts
      .map((receipt) => receipt.dateYmd)
      .filter((date) => date > ymd)
      .sort()[0];
    await this.recalculateEditableDays(ownerId, {
      gte: kyivDayBounds(ymd).from,
      ...(nextYmd ? { lt: kyivDayBounds(nextYmd).from } : {}),
    });
  }

  /** Profile price applies only before the first receipt. */
  async refreshEditablePricesFromProfile(ownerId: string): Promise<void> {
    const receipts = await this.loadReceiptPrices(ownerId);
    const firstYmd = receipts.map((receipt) => receipt.dateYmd).sort()[0];
    await this.recalculateEditableDays(
      ownerId,
      firstYmd ? { lt: kyivDayBounds(firstYmd).from } : {},
    );
  }

  private async recalculateEditableDays(
    ownerId: string,
    date: Prisma.DateTimeFilter,
  ): Promise<void> {
    const actor = await this.actorForOwner(ownerId);
    const rows = await this.prisma.fuelDayReport.findMany({
      where: {
        ownerId,
        compensationStatus: {
          in: [FuelCompensationStatus.DRAFT, FuelCompensationStatus.REJECTED],
        },
        ...(Object.keys(date).length > 0 ? { date } : {}),
      },
      select: { date: true },
    });
    const days = [...new Set(rows.map((row) => kyivCalendarDayYmd(row.date)))];
    for (const day of days) {
      await this.recalculate(actor, day);
    }
  }
}
