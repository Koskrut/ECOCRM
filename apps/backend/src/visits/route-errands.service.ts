import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import {
  FuelCompensationStatus,
  RouteErrandKind,
  VisitGpsVerification,
  type Prisma,
} from "@prisma/client";
import type { AuthUser } from "../auth/auth.types";
import { ERRAND_COMPLETED_EVENT } from "../field/field.events";
import { PrismaService } from "../prisma/prisma.service";
import {
  verifyVisitAgainstPlannedLocation,
  type VisitGpsPayloadInput,
} from "./visit-gps.verification";
import { assertCanAccessOwner, resolveSingleOwnerId } from "./visits-owner-scope";

const FROZEN_FUEL: FuelCompensationStatus[] = [
  FuelCompensationStatus.SUBMITTED,
  FuelCompensationStatus.APPROVED,
  FuelCompensationStatus.PAID,
];

export type RoutePointDto = {
  id: string;
  ownerId: string;
  label: string;
  addressText: string | null;
  lat: number;
  lng: number;
  radiusM: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type RoutePointHistoryDto = {
  id: string;
  fromAddressText: string | null;
  fromLat: number;
  fromLng: number;
  toAddressText: string | null;
  toLat: number;
  toLng: number;
  changedAt: string;
  changedById: string | null;
};

export type RouteErrandStopDto = {
  id: string;
  ownerId: string;
  date: string;
  kind: RouteErrandKind;
  routePointId: string | null;
  label: string;
  addressText: string | null;
  lat: number;
  lng: number;
  radiusM: number;
  position: number;
  completedAt: string | null;
  completeGpsVerification: VisitGpsVerification | null;
  completeGpsLat: number | null;
  completeGpsLng: number | null;
  completeGpsAccuracyM: number | null;
  completeDistanceToPlannedM: number | null;
  createdAt: string;
  updatedAt: string;
};

function asDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function mapPoint(p: {
  id: string;
  ownerId: string;
  label: string;
  addressText: string | null;
  lat: number;
  lng: number;
  radiusM: number;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): RoutePointDto {
  return {
    id: p.id,
    ownerId: p.ownerId,
    label: p.label,
    addressText: p.addressText,
    lat: p.lat,
    lng: p.lng,
    radiusM: p.radiusM,
    archivedAt: p.archivedAt?.toISOString() ?? null,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

function mapErrand(e: {
  id: string;
  ownerId: string;
  date: Date;
  kind: RouteErrandKind;
  routePointId: string | null;
  label: string;
  addressText: string | null;
  lat: number;
  lng: number;
  radiusM: number;
  position: number;
  completedAt: Date | null;
  completeGpsVerification: VisitGpsVerification | null;
  completeGpsLat: number | null;
  completeGpsLng: number | null;
  completeGpsAccuracyM: number | null;
  completeDistanceToPlannedM: number | null;
  createdAt: Date;
  updatedAt: Date;
}): RouteErrandStopDto {
  return {
    id: e.id,
    ownerId: e.ownerId,
    date: asDateKey(e.date),
    kind: e.kind,
    routePointId: e.routePointId,
    label: e.label,
    addressText: e.addressText,
    lat: e.lat,
    lng: e.lng,
    radiusM: e.radiusM,
    position: e.position,
    completedAt: e.completedAt?.toISOString() ?? null,
    completeGpsVerification: e.completeGpsVerification,
    completeGpsLat: e.completeGpsLat,
    completeGpsLng: e.completeGpsLng,
    completeGpsAccuracyM: e.completeGpsAccuracyM,
    completeDistanceToPlannedM: e.completeDistanceToPlannedM,
    createdAt: e.createdAt.toISOString(),
    updatedAt: e.updatedAt.toISOString(),
  };
}

@Injectable()
export class RouteErrandsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private parseDate(dateStr: string): Date {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      throw new BadRequestException("date must be YYYY-MM-DD");
    }
    const date = new Date(`${dateStr}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime())) throw new BadRequestException("Invalid date");
    return date;
  }

  private async assertDayNotFrozen(ownerId: string, date: Date): Promise<void> {
    const report = await this.prisma.fuelDayReport.findUnique({
      where: { ownerId_date: { ownerId, date } },
      select: { compensationStatus: true },
    });
    if (report && FROZEN_FUEL.includes(report.compensationStatus)) {
      throw new BadRequestException(
        "День уже відправлено / затверджено / оплачено — точки маршруту змінювати не можна",
      );
    }
  }

  /** Only the manager marks «був» on their own day. */
  private assertSelfComplete(actor: AuthUser, ownerId: string): void {
    if (actor.id !== ownerId) {
      throw new ForbiddenException("Відмітити точку може лише сам менеджер");
    }
  }

  async listPoints(
    actor: AuthUser | undefined,
    opts?: { ownerId?: string; includeArchived?: boolean },
  ): Promise<RoutePointDto[]> {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = await resolveSingleOwnerId(this.prisma, actor, opts?.ownerId);
    const rows = await this.prisma.userRoutePoint.findMany({
      where: {
        ownerId,
        ...(opts?.includeArchived ? {} : { archivedAt: null }),
      },
      orderBy: [{ label: "asc" }, { createdAt: "asc" }],
    });
    return rows.map(mapPoint);
  }

  async createPoint(
    actor: AuthUser | undefined,
    body: {
      ownerId?: string;
      label?: string;
      addressText?: string | null;
      lat?: number;
      lng?: number;
      radiusM?: number;
    },
  ): Promise<RoutePointDto> {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = await resolveSingleOwnerId(this.prisma, actor, body.ownerId);
    const label = body.label?.trim();
    if (!label) throw new BadRequestException("label is required");
    if (body.lat == null || body.lng == null || !Number.isFinite(body.lat) || !Number.isFinite(body.lng)) {
      throw new BadRequestException("lat/lng are required");
    }
    const created = await this.prisma.userRoutePoint.create({
      data: {
        ownerId,
        label,
        addressText: body.addressText?.trim() || null,
        lat: body.lat,
        lng: body.lng,
        radiusM:
          body.radiusM != null && Number.isFinite(body.radiusM) && body.radiusM > 0
            ? Math.round(body.radiusM)
            : 100,
      },
    });
    return mapPoint(created);
  }

  async updatePoint(
    actor: AuthUser | undefined,
    id: string,
    body: {
      label?: string;
      addressText?: string | null;
      lat?: number;
      lng?: number;
      radiusM?: number;
    },
  ): Promise<RoutePointDto> {
    if (!actor) throw new BadRequestException("User is required");
    const existing = await this.prisma.userRoutePoint.findUnique({ where: { id } });
    if (!existing || existing.archivedAt) throw new NotFoundException("Route point not found");
    await assertCanAccessOwner(this.prisma, actor, existing.ownerId);

    const nextLabel = body.label !== undefined ? body.label.trim() : existing.label;
    if (!nextLabel) throw new BadRequestException("label is required");
    const nextAddress =
      body.addressText !== undefined ? body.addressText?.trim() || null : existing.addressText;
    const nextLat = body.lat !== undefined ? body.lat : existing.lat;
    const nextLng = body.lng !== undefined ? body.lng : existing.lng;
    if (!Number.isFinite(nextLat) || !Number.isFinite(nextLng)) {
      throw new BadRequestException("lat/lng are required");
    }
    const nextRadius =
      body.radiusM != null && Number.isFinite(body.radiusM) && body.radiusM > 0
        ? Math.round(body.radiusM)
        : existing.radiusM;

    const addressMoved =
      Math.abs(nextLat - existing.lat) > 1e-7 ||
      Math.abs(nextLng - existing.lng) > 1e-7 ||
      (nextAddress ?? "") !== (existing.addressText ?? "");

    const updated = await this.prisma.$transaction(async (tx) => {
      if (addressMoved) {
        await tx.userRoutePointAddressHistory.create({
          data: {
            routePointId: existing.id,
            fromAddressText: existing.addressText,
            fromLat: existing.lat,
            fromLng: existing.lng,
            toAddressText: nextAddress,
            toLat: nextLat,
            toLng: nextLng,
            changedById: actor.id,
          },
        });
      }
      return tx.userRoutePoint.update({
        where: { id },
        data: {
          label: nextLabel,
          addressText: nextAddress,
          lat: nextLat,
          lng: nextLng,
          radiusM: nextRadius,
        },
      });
    });
    return mapPoint(updated);
  }

  async archivePoint(actor: AuthUser | undefined, id: string): Promise<RoutePointDto> {
    if (!actor) throw new BadRequestException("User is required");
    const existing = await this.prisma.userRoutePoint.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException("Route point not found");
    await assertCanAccessOwner(this.prisma, actor, existing.ownerId);
    if (existing.archivedAt) return mapPoint(existing);
    const updated = await this.prisma.userRoutePoint.update({
      where: { id },
      data: { archivedAt: new Date() },
    });
    return mapPoint(updated);
  }

  async listPointHistory(
    actor: AuthUser | undefined,
    id: string,
  ): Promise<RoutePointHistoryDto[]> {
    if (!actor) throw new BadRequestException("User is required");
    const existing = await this.prisma.userRoutePoint.findUnique({
      where: { id },
      select: { ownerId: true },
    });
    if (!existing) throw new NotFoundException("Route point not found");
    await assertCanAccessOwner(this.prisma, actor, existing.ownerId);
    const rows = await this.prisma.userRoutePointAddressHistory.findMany({
      where: { routePointId: id },
      orderBy: { changedAt: "desc" },
      take: 50,
    });
    return rows.map((r) => ({
      id: r.id,
      fromAddressText: r.fromAddressText,
      fromLat: r.fromLat,
      fromLng: r.fromLng,
      toAddressText: r.toAddressText,
      toLat: r.toLat,
      toLng: r.toLng,
      changedAt: r.changedAt.toISOString(),
      changedById: r.changedById,
    }));
  }

  async listErrandsForDay(
    actor: AuthUser | undefined,
    dateStr: string,
    opts?: { ownerId?: string },
  ): Promise<RouteErrandStopDto[]> {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = await resolveSingleOwnerId(this.prisma, actor, opts?.ownerId);
    const date = this.parseDate(dateStr);
    const rows = await this.prisma.routeErrandStop.findMany({
      where: { ownerId, date },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    });
    return rows.map(mapErrand);
  }

  async addErrand(
    actor: AuthUser | undefined,
    dateStr: string,
    body: {
      ownerId?: string;
      kind?: "POINT" | "HOME";
      routePointId?: string;
      label?: string;
    },
  ): Promise<RouteErrandStopDto> {
    if (!actor) throw new BadRequestException("User is required");
    const ownerId = await resolveSingleOwnerId(this.prisma, actor, body.ownerId);
    const date = this.parseDate(dateStr);
    await this.assertDayNotFrozen(ownerId, date);

    const kind = body.kind === "HOME" ? RouteErrandKind.HOME : RouteErrandKind.POINT;
    let label: string;
    let addressText: string | null = null;
    let lat: number;
    let lng: number;
    let radiusM = 100;
    let routePointId: string | null = null;

    if (kind === RouteErrandKind.HOME) {
      const user = await this.prisma.user.findUnique({
        where: { id: ownerId },
        select: {
          routeStartLat: true,
          routeStartLng: true,
          routeStartLabel: true,
          routeEndLat: true,
          routeEndLng: true,
          routeEndLabel: true,
        },
      });
      const homeLat = user?.routeStartLat ?? user?.routeEndLat ?? null;
      const homeLng = user?.routeStartLng ?? user?.routeEndLng ?? null;
      if (homeLat == null || homeLng == null) {
        throw new BadRequestException(
          "Немає домашньої адреси в профілі (Маршрут візитів → старт/фініш)",
        );
      }
      lat = homeLat;
      lng = homeLng;
      label = body.label?.trim() || user?.routeStartLabel || user?.routeEndLabel || "Дім";
      addressText = user?.routeStartLabel || user?.routeEndLabel || null;
    } else {
      const pointId = body.routePointId?.trim();
      if (!pointId) throw new BadRequestException("routePointId is required");
      const point = await this.prisma.userRoutePoint.findFirst({
        where: { id: pointId, ownerId, archivedAt: null },
      });
      if (!point) throw new NotFoundException("Route point not found");
      routePointId = point.id;
      label = body.label?.trim() || point.label;
      addressText = point.addressText;
      lat = point.lat;
      lng = point.lng;
      radiusM = point.radiusM;
    }

    const maxPos = await this.prisma.routeErrandStop.aggregate({
      where: { ownerId, date },
      _max: { position: true },
    });
    const position = (maxPos._max.position ?? 0) + 1;

    const created = await this.prisma.routeErrandStop.create({
      data: {
        ownerId,
        date,
        kind,
        routePointId,
        label,
        addressText,
        lat,
        lng,
        radiusM,
        position,
      },
    });
    return mapErrand(created);
  }

  async removeErrand(actor: AuthUser | undefined, id: string): Promise<{ ok: true }> {
    if (!actor) throw new BadRequestException("User is required");
    const existing = await this.prisma.routeErrandStop.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException("Errand stop not found");
    await assertCanAccessOwner(this.prisma, actor, existing.ownerId);
    await this.assertDayNotFrozen(existing.ownerId, existing.date);
    await this.prisma.routeErrandStop.delete({ where: { id } });
    return { ok: true };
  }

  async completeErrand(
    actor: AuthUser | undefined,
    id: string,
    body?: {
      completedAt?: string | Date | null;
      gps?: VisitGpsPayloadInput | null;
    },
  ): Promise<RouteErrandStopDto> {
    if (!actor) throw new BadRequestException("User is required");
    const existing = await this.prisma.routeErrandStop.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException("Errand stop not found");
    await assertCanAccessOwner(this.prisma, actor, existing.ownerId);
    this.assertSelfComplete(actor, existing.ownerId);
    await this.assertDayNotFrozen(existing.ownerId, existing.date);

    let completedAt = new Date();
    if (body?.completedAt != null) {
      const parsed =
        body.completedAt instanceof Date ? body.completedAt : new Date(body.completedAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException("Invalid completedAt");
      }
      completedAt = parsed;
    }

    const { verification, distanceToPlannedM } = verifyVisitAgainstPlannedLocation({
      visitLat: existing.lat,
      visitLng: existing.lng,
      radiusM: existing.radiusM,
      payload: body?.gps ?? null,
    });

    const updated = await this.prisma.routeErrandStop.update({
      where: { id },
      data: {
        completedAt,
        completeGpsVerification: verification,
        completeGpsLat: body?.gps?.lat ?? null,
        completeGpsLng: body?.gps?.lng ?? null,
        completeGpsAccuracyM: body?.gps?.accuracyM ?? null,
        completeDistanceToPlannedM: distanceToPlannedM,
        // Freeze card coords into the stop again at complete time if POINT was edited mid-day.
        ...(existing.routePointId
          ? await this.freshPointSnapshot(existing.routePointId)
          : {}),
      },
    });
    void this.eventEmitter.emitAsync(ERRAND_COMPLETED_EVENT, {
      ownerId: updated.ownerId,
      dateStr: asDateKey(updated.date),
    });
    return mapErrand(updated);
  }

  private async freshPointSnapshot(
    routePointId: string,
  ): Promise<Partial<Prisma.RouteErrandStopUpdateInput>> {
    const point = await this.prisma.userRoutePoint.findUnique({ where: { id: routePointId } });
    if (!point || point.archivedAt) return {};
    return {
      label: point.label,
      addressText: point.addressText,
      lat: point.lat,
      lng: point.lng,
      radiusM: point.radiusM,
    };
  }

  async uncompleteErrand(actor: AuthUser | undefined, id: string): Promise<RouteErrandStopDto> {
    if (!actor) throw new BadRequestException("User is required");
    const existing = await this.prisma.routeErrandStop.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException("Errand stop not found");
    await assertCanAccessOwner(this.prisma, actor, existing.ownerId);
    this.assertSelfComplete(actor, existing.ownerId);
    await this.assertDayNotFrozen(existing.ownerId, existing.date);
    const updated = await this.prisma.routeErrandStop.update({
      where: { id },
      data: {
        completedAt: null,
        completeGpsVerification: null,
        completeGpsLat: null,
        completeGpsLng: null,
        completeGpsAccuracyM: null,
        completeDistanceToPlannedM: null,
      },
    });
    void this.eventEmitter.emitAsync(ERRAND_COMPLETED_EVENT, {
      ownerId: updated.ownerId,
      dateStr: asDateKey(updated.date),
    });
    return mapErrand(updated);
  }

  /** Completed errands for fuel/fact geometry (ordered by completedAt). */
  async loadCompletedErrandsForDay(
    ownerId: string,
    date: Date,
  ): Promise<
    Array<{
      id: string;
      label: string;
      lat: number;
      lng: number;
      completedAt: Date;
      completeGpsVerification: VisitGpsVerification | null;
      addressText: string | null;
      kind: RouteErrandKind;
    }>
  > {
    const rows = await this.prisma.routeErrandStop.findMany({
      where: { ownerId, date, completedAt: { not: null } },
      orderBy: [{ completedAt: "asc" }, { position: "asc" }],
    });
    return rows
      .filter((r): r is typeof r & { completedAt: Date } => r.completedAt != null)
      .map((r) => ({
        id: r.id,
        label: r.label,
        lat: r.lat,
        lng: r.lng,
        completedAt: r.completedAt,
        completeGpsVerification: r.completeGpsVerification,
        addressText: r.addressText,
        kind: r.kind,
      }));
  }

  /** All errands for planned map / Google Maps (ordered by position). */
  async loadPlannedErrandsForDay(
    ownerId: string,
    date: Date,
  ): Promise<
    Array<{
      id: string;
      label: string;
      lat: number;
      lng: number;
      position: number;
      completedAt: Date | null;
      kind: RouteErrandKind;
    }>
  > {
    const rows = await this.prisma.routeErrandStop.findMany({
      where: { ownerId, date },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    });
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      lat: r.lat,
      lng: r.lng,
      position: r.position,
      completedAt: r.completedAt,
      kind: r.kind,
    }));
  }
}
