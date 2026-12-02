import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import type { LocationSource, Prisma, VisitOutcome, VisitStatus } from "@prisma/client";
import { buildVisitOwnerFilter, assertCanAccessOwner } from "./visits-owner-scope";
import {
  UserRole,
  VisitStatus as VisitStatusEnum,
  VisitOutcome as VisitOutcomeEnum,
  LocationSource as LocationSourceEnum,
  VisitGpsEventKind,
  VisitGpsVerification,
} from "@prisma/client";
import type { AuthUser } from "../auth/auth.types";
import { kyivDayBounds } from "../crm-timezone";
import { fuelRecalcDays, parseClientCompletedAt } from "../field/field-fuel-day";
import { ActivitiesService } from "../activities/activities.service";
import { PrismaService } from "../prisma/prisma.service";
import { VISIT_COMPLETED_EVENT } from "../field/field.events";
import type { VisitGpsPayloadInput } from "./visit-gps.verification";
import { verifyVisitAgainstPlannedLocation } from "./visit-gps.verification";
import { formatEntityAddressLine } from "../common/entity-address.util";
import {
  getPhoneCandidatesForLookup,
  getPhoneNormalizedDigits,
} from "../common/phone.utils";
import { ContactsService } from "../contacts/contacts.service";
import { SettingsService } from "../settings/settings.service";
import { resolvePrimaryRegionForManager } from "../settings/org-chart-region-resolver";
import { dualWriteCompleteGpsToActiveShift } from "./visit-complete-gps-track";

type CreateVisitInput = {
  contactId?: string | null;
  companyId?: string | null;
  contactAddressId?: string | null;
  companyAddressId?: string | null;
  title?: string | null;
  phone?: string | null;
  addressText?: string | null;
  lat?: number | null;
  lng?: number | null;
  locationSource?: LocationSource | null;
  purpose?: string | null;
};

type UpdateVisitInput = {
  title?: string | null;
  phone?: string | null;
  addressText?: string | null;
  lat?: number | null;
  lng?: number | null;
  contactAddressId?: string | null;
  companyAddressId?: string | null;
  locationSource?: LocationSource | null;
  status?: VisitStatus | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  durationMin?: number | null;
  note?: string | null;
  purpose?: string | null;
  resultNote?: string;
};

type CompleteVisitInput = {
  outcome: string;
  resultNote: string;
  nextActionAt?: Date | null;
  nextActionNote?: string | null;
  completedAt?: string | null;
};

type LogAdHocVisitInput = {
  phone: string;
  firstName: string;
  lastName: string;
  outcome: string;
  resultNote: string;
  completedAt?: string | null;
};

@Injectable()
export class VisitsService {
  private readonly logger = new Logger(VisitsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly activitiesService: ActivitiesService,
    private readonly eventEmitter: EventEmitter2,
    private readonly contactsService: ContactsService,
    private readonly settings: SettingsService,
  ) {}

  private async assertVisitAccess(visit: { ownerId: string }, actor: AuthUser): Promise<void> {
    await assertCanAccessOwner(this.prisma, actor, visit.ownerId);
  }

  /** Visit has an explicit meeting point that must not be overwritten from the client card. */
  private visitHasCustomLocation(visit: {
    locationSource: LocationSource;
    contactAddressId?: string | null;
    companyAddressId?: string | null;
    addressText?: string | null;
    lat?: number | null;
    lng?: number | null;
  }): boolean {
    if (
      visit.locationSource === LocationSourceEnum.GEOCODED ||
      visit.locationSource === LocationSourceEnum.PIN_ADJUSTED ||
      visit.locationSource === LocationSourceEnum.GPS_SET
    ) {
      return true;
    }
    if (visit.lat != null && visit.lng != null && !visit.contactAddressId && !visit.companyAddressId) {
      return true;
    }
    if (visit.addressText?.trim() && !visit.contactAddressId && !visit.companyAddressId) {
      return true;
    }
    return false;
  }

  private normalizeClientRecordedAt(v: VisitGpsPayloadInput["clientRecordedAt"]): Date | null {
    if (v == null) return null;
    const d = typeof v === "string" ? new Date(v) : v;
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
    return d;
  }

  private async persistVisitGpsLine(
    tx: Prisma.TransactionClient,
    input: {
      visitId: string;
      kind: VisitGpsEventKind;
      verification: VisitGpsVerification;
      distanceToPlannedM: number | null;
      payload: VisitGpsPayloadInput | null;
    },
  ) {
    const p = input.payload;
    await tx.visitGpsEvent.create({
      data: {
        visitId: input.visitId,
        kind: input.kind,
        verification: input.verification,
        distanceToPlannedM:
          typeof input.distanceToPlannedM === "number" && Number.isFinite(input.distanceToPlannedM)
            ? input.distanceToPlannedM
            : undefined,
        lat: typeof p?.lat === "number" && Number.isFinite(p.lat) ? p.lat : undefined,
        lng: typeof p?.lng === "number" && Number.isFinite(p.lng) ? p.lng : undefined,
        accuracyM: typeof p?.accuracyM === "number" && Number.isFinite(p.accuracyM) ? p.accuracyM : undefined,
        clientRecordedAt: this.normalizeClientRecordedAt(p?.clientRecordedAt) ?? undefined,
        permissionState: typeof p?.permissionState === "string" ? p.permissionState : undefined,
        locationProvider: typeof p?.locationProvider === "string" ? p.locationProvider : undefined,
      },
    });
  }

  private async createVisitPlanActivity(
    visit: { contactId?: string | null; companyId?: string | null },
    startsAt: Date,
    actor: AuthUser,
  ) {
    const planBody = `Заплановано на ${startsAt.toLocaleString("uk-UA")}`;
    if (visit.contactId) {
      return this.activitiesService.createForContact(
        visit.contactId,
        {
          type: "MEETING",
          title: "Зустріч (план)",
          body: planBody,
          occurredAt: startsAt.toISOString(),
        },
        actor,
      );
    }
    if (visit.companyId) {
      return this.activitiesService.createForCompany(
        visit.companyId,
        {
          type: "MEETING",
          title: "Зустріч (план)",
          body: planBody,
          occurredAt: startsAt.toISOString(),
        },
        actor,
      );
    }
    return null;
  }

  private async syncVisitResultActivity(
    visit: { activityId?: string | null; contactId?: string | null; companyId?: string | null },
    body: CompleteVisitInput,
    now: Date,
    actor: AuthUser,
    visitId: string,
  ) {
    const activityBody = body.resultNote.trim();
    const activityTitle = `Зустріч (${body.outcome})`;
    if (visit.activityId) {
      await this.prisma.activity.update({
        where: { id: visit.activityId },
        data: {
          title: activityTitle,
          body: activityBody,
          occurredAt: now,
        },
      });
      return;
    }
    if (visit.contactId) {
      await this.activitiesService.createForContact(
        visit.contactId,
        {
          type: "MEETING",
          title: activityTitle,
          body: activityBody,
          occurredAt: now.toISOString(),
        },
        actor,
      );
      return;
    }
    if (visit.companyId) {
      await this.activitiesService.createForCompany(
        visit.companyId,
        {
          type: "MEETING",
          title: activityTitle,
          body: activityBody,
          occurredAt: now.toISOString(),
        },
        actor,
      );
      return;
    }
    this.logger.warn(`Visit ${visitId} has no linked entity for timeline activity sync`);
  }

  async create(body: CreateVisitInput, actor: AuthUser | undefined) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }

    const ownerId = actor.id;
    const contactId = body.contactId ?? null;
    const companyId = body.companyId ?? null;

    let contact: {
      id: string;
      phone: string | null;
      address: string | null;
      lat: number | null;
      lng: number | null;
    } | null = null;
    if (contactId) {
      contact = await this.prisma.contact.findUnique({
        where: { id: contactId },
        select: { id: true, phone: true, address: true, lat: true, lng: true },
      });
      if (!contact) {
        throw new NotFoundException("Contact not found");
      }
    }

    let company: { id: string; lat: number | null; lng: number | null; address: string | null } | null = null;
    if (companyId) {
      company = await this.prisma.company.findUnique({
        where: { id: companyId },
        select: { id: true, lat: true, lng: true, address: true },
      });
      if (!company) {
        throw new NotFoundException("Company not found");
      }
    }

    let contactAddress: {
      id: string;
      contactId: string;
      city: string | null;
      addressText: string;
      lat: number | null;
      lng: number | null;
    } | null = null;
    if (body.contactAddressId) {
      if (!contactId) {
        throw new BadRequestException("contactAddressId requires contactId");
      }
      contactAddress = await this.prisma.contactAddress.findFirst({
        where: { id: body.contactAddressId, contactId },
      });
      if (!contactAddress) {
        throw new NotFoundException("Contact address not found");
      }
    }

    let companyAddress: {
      id: string;
      companyId: string;
      city: string | null;
      addressText: string;
      lat: number | null;
      lng: number | null;
    } | null = null;
    if (body.companyAddressId) {
      if (!companyId) {
        throw new BadRequestException("companyAddressId requires companyId");
      }
      companyAddress = await this.prisma.companyAddress.findFirst({
        where: { id: body.companyAddressId, companyId },
      });
      if (!companyAddress) {
        throw new NotFoundException("Company address not found");
      }
    }

    const effectiveLat =
      body.lat ??
      contactAddress?.lat ??
      companyAddress?.lat ??
      contact?.lat ??
      company?.lat ??
      null;
    const effectiveLng =
      body.lng ??
      contactAddress?.lng ??
      companyAddress?.lng ??
      contact?.lng ??
      company?.lng ??
      null;
    if ((contactId ?? companyId) && (effectiveLat == null || effectiveLng == null)) {
      throw new BadRequestException(
        "Нельзя запланировать встречу: в карточке не заданы координаты (адрес/карта).",
      );
    }

    if (contactId) {
      const existingBacklog = await this.prisma.visit.findFirst({
        where: {
          ownerId,
          contactId,
          status: VisitStatusEnum.PLANNED_UNASSIGNED,
        },
        select: { id: true },
      });
      if (existingBacklog) {
        throw new BadRequestException(
          "У этого контакта уже есть визит в планах (backlog). Добавить второй нельзя.",
        );
      }
    }

    let addressText = body.addressText ?? undefined;
    let phone = body.phone ?? undefined;
    let locationSource: LocationSource | undefined;

    if (!addressText && contactAddress) {
      addressText = formatEntityAddressLine(contactAddress.city, contactAddress.addressText);
      locationSource = LocationSourceEnum.FROM_CONTACT;
    } else if (!addressText && companyAddress) {
      addressText = formatEntityAddressLine(companyAddress.city, companyAddress.addressText);
      locationSource = LocationSourceEnum.FROM_CONTACT;
    } else if (!addressText && contact?.address) {
      addressText = contact.address;
      locationSource = LocationSourceEnum.FROM_CONTACT;
    } else if (!addressText && company?.address) {
      addressText = company.address;
      locationSource = LocationSourceEnum.FROM_CONTACT;
    }

    if (!phone && contact?.phone) {
      phone = contact.phone;
    }

    if (!locationSource && body.lat != null && body.lng != null) {
      locationSource = LocationSourceEnum.GEOCODED;
    }
    if (
      !locationSource &&
      body.lat == null &&
      body.lng == null &&
      contact?.lat != null &&
      contact?.lng != null
    ) {
      locationSource = LocationSourceEnum.FROM_CONTACT;
    }
    if (body.locationSource) {
      locationSource = body.locationSource;
    }

    const data: Prisma.VisitCreateInput = {
      owner: { connect: { id: ownerId } },
      contact: contactId ? { connect: { id: contactId } } : undefined,
      company: companyId ? { connect: { id: companyId } } : undefined,
      contactAddress: contactAddress ? { connect: { id: contactAddress.id } } : undefined,
      companyAddress: companyAddress ? { connect: { id: companyAddress.id } } : undefined,
      title: body.title ?? undefined,
      phone: phone ?? undefined,
      addressText: addressText ?? undefined,
      lat: effectiveLat ?? undefined,
      lng: effectiveLng ?? undefined,
      locationSource: locationSource ?? LocationSourceEnum.NONE,
      status: VisitStatusEnum.PLANNED_UNASSIGNED,
      purpose: body.purpose?.trim() ? body.purpose.trim() : undefined,
    };

    const visit = await this.prisma.visit.create({
      data,
      include: {
        contact: {
          select: { firstName: true, lastName: true, middleName: true },
        },
      },
    });
    return visit;
  }

  async getBacklog(actor: AuthUser | undefined): Promise<Prisma.VisitGetPayload<{ }>[]> {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    return this.prisma.visit.findMany({
      where: {
        ownerId: actor.id,
        status: VisitStatusEnum.PLANNED_UNASSIGNED,
      },
      orderBy: { createdAt: "desc" },
      include: {
        contact: {
          select: { firstName: true, lastName: true, middleName: true },
        },
        company: {
          select: { id: true, name: true },
        },
      },
    });
  }

  async getById(id: string, actor: AuthUser | undefined) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    const visit = await this.prisma.visit.findUnique({
      where: { id },
      include: {
        contact: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            middleName: true,
            phone: true,
          },
        },
        company: {
          select: { id: true, name: true, phone: true },
        },
      },
    });
    if (!visit) {
      throw new NotFoundException("Visit not found");
    }
    await this.assertVisitAccess(visit, actor);
    return visit;
  }

  async getDay(dateStr: string, actor: AuthUser | undefined, requestedOwnerId?: string) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    if (!dateStr) {
      throw new BadRequestException("date is required");
    }
    let dayStart: Date;
    let dayEnd: Date;
    try {
      ({ from: dayStart, to: dayEnd } = kyivDayBounds(dateStr));
    } catch {
      throw new BadRequestException("Invalid date");
    }
    const ownerFilter = await buildVisitOwnerFilter(this.prisma, actor, requestedOwnerId);

    return this.prisma.visit.findMany({
      where: {
        ...(ownerFilter !== undefined ? { ownerId: ownerFilter } : {}),
        OR: [
          {
            status: {
              in: [VisitStatusEnum.SCHEDULED, VisitStatusEnum.IN_PROGRESS, VisitStatusEnum.DONE],
            },
            startsAt: { gte: dayStart, lte: dayEnd },
          },
          {
            status: VisitStatusEnum.DONE,
            startsAt: null,
            completedAt: { gte: dayStart, lte: dayEnd },
          },
        ],
      },
      orderBy: { startsAt: "asc" },
      include: {
        owner: { select: { id: true, fullName: true, email: true } },
        contact: { select: { firstName: true, lastName: true } },
        company: { select: { id: true, name: true } },
      },
    });
  }

  async update(id: string, body: UpdateVisitInput, actor: AuthUser | undefined) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    const existing = await this.prisma.visit.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Visit not found");
    }

    await this.assertVisitAccess(existing, actor);

    const data: Prisma.VisitUpdateInput = {};

    if (body.title !== undefined) data.title = body.title;
    if (body.phone !== undefined) data.phone = body.phone;
    if (body.addressText !== undefined) data.addressText = body.addressText;
    if (body.lat !== undefined) data.lat = body.lat;
    if (body.lng !== undefined) data.lng = body.lng;
    if (body.locationSource !== undefined && body.locationSource !== null) {
      data.locationSource = body.locationSource;
    }

    if (body.contactAddressId !== undefined) {
      if (body.contactAddressId === null) {
        data.contactAddress = { disconnect: true };
      } else {
        if (!existing.contactId) {
          throw new BadRequestException("contactAddressId requires contactId on visit");
        }
        const contactAddress = await this.prisma.contactAddress.findFirst({
          where: { id: body.contactAddressId, contactId: existing.contactId },
        });
        if (!contactAddress) {
          throw new NotFoundException("Contact address not found");
        }
        data.contactAddress = { connect: { id: contactAddress.id } };
        if (body.addressText === undefined && contactAddress.lat != null && contactAddress.lng != null) {
          data.addressText = formatEntityAddressLine(contactAddress.city, contactAddress.addressText);
          data.lat = contactAddress.lat;
          data.lng = contactAddress.lng;
        }
        if (body.locationSource === undefined) {
          data.locationSource = LocationSourceEnum.FROM_CONTACT;
        }
      }
    }

    if (body.companyAddressId !== undefined) {
      if (body.companyAddressId === null) {
        data.companyAddress = { disconnect: true };
      } else {
        if (!existing.companyId) {
          throw new BadRequestException("companyAddressId requires companyId on visit");
        }
        const companyAddress = await this.prisma.companyAddress.findFirst({
          where: { id: body.companyAddressId, companyId: existing.companyId },
        });
        if (!companyAddress) {
          throw new NotFoundException("Company address not found");
        }
        data.companyAddress = { connect: { id: companyAddress.id } };
        if (body.addressText === undefined && companyAddress.lat != null && companyAddress.lng != null) {
          data.addressText = formatEntityAddressLine(companyAddress.city, companyAddress.addressText);
          data.lat = companyAddress.lat;
          data.lng = companyAddress.lng;
        }
        if (body.locationSource === undefined) {
          data.locationSource = LocationSourceEnum.FROM_CONTACT;
        }
      }
    }

    if (body.durationMin !== undefined && body.durationMin !== null) {
      const value = Math.max(5, Math.trunc(body.durationMin));
      data.durationMin = value;
    }

    if (body.note !== undefined) {
      data.note = body.note;
    }
    if (body.purpose !== undefined) {
      data.purpose = body.purpose?.trim() ?? null;
    }

    if (body.resultNote !== undefined) {
      if (existing.status !== VisitStatusEnum.DONE) {
        throw new BadRequestException("resultNote can only be updated on completed visits");
      }
      const trimmed = body.resultNote.trim();
      if (!trimmed) {
        throw new BadRequestException("resultNote is required");
      }
      data.resultNote = trimmed;
    }

    // Determine next status and times
    let nextStatus = existing.status;
    if (body.status) {
      if (existing.status === VisitStatusEnum.DONE) {
        throw new BadRequestException("Cannot change status of a completed visit");
      }
      if (body.status === VisitStatusEnum.PLANNED_UNASSIGNED && existing.contactId) {
        const otherBacklog = await this.prisma.visit.findFirst({
          where: {
            ownerId: existing.ownerId,
            contactId: existing.contactId,
            status: VisitStatusEnum.PLANNED_UNASSIGNED,
            id: { not: id },
          },
          select: { id: true },
        });
        if (otherBacklog) {
          throw new BadRequestException(
            "У этого контакта уже есть визит в планах (backlog). Добавить второй нельзя.",
          );
        }
      }
      nextStatus = body.status;
      data.status = body.status;
    }

    const nextStartsAt = body.startsAt ?? existing.startsAt ?? null;
    const nextEndsAt = body.endsAt ?? existing.endsAt ?? null;

    if (body.startsAt !== undefined) data.startsAt = body.startsAt;
    if (body.endsAt !== undefined) data.endsAt = body.endsAt;

    // If visit becomes SCHEDULED and still has no coordinates, try to pull them from the contact
    const isBecomingScheduled = nextStatus === VisitStatusEnum.SCHEDULED;
    const hasCoordsInPayload = body.lat !== undefined || body.lng !== undefined;
    const hasExistingCoords = existing.lat != null && existing.lng != null;

    const skipCardAutofill = this.visitHasCustomLocation(existing);

    if (
      isBecomingScheduled &&
      !hasCoordsInPayload &&
      !hasExistingCoords &&
      !skipCardAutofill &&
      existing.contactId
    ) {
      const contact = await this.prisma.contact.findUnique({
        where: { id: existing.contactId },
        select: { lat: true, lng: true, address: true },
      });
      if (contact?.lat != null && contact?.lng != null) {
        data.lat = contact.lat;
        data.lng = contact.lng;
        if (data.addressText === undefined && existing.addressText == null && contact.address) {
          data.addressText = contact.address;
        }
        if (body.locationSource === undefined && existing.locationSource === LocationSourceEnum.NONE) {
          data.locationSource = LocationSourceEnum.FROM_CONTACT;
        }
      }
    }

    if (
      isBecomingScheduled &&
      !hasCoordsInPayload &&
      !hasExistingCoords &&
      !skipCardAutofill &&
      existing.companyId
    ) {
      const company = await this.prisma.company.findUnique({
        where: { id: existing.companyId },
        select: { lat: true, lng: true, address: true },
      });
      if (company?.lat != null && company?.lng != null) {
        data.lat = company.lat;
        data.lng = company.lng;
        if (data.addressText === undefined && existing.addressText == null && company.address) {
          data.addressText = company.address;
        }
      }
    }

    if (nextStatus === VisitStatusEnum.SCHEDULED) {
      const finalLat = (data.lat !== undefined ? data.lat : existing.lat) ?? null;
      const finalLng = (data.lng !== undefined ? data.lng : existing.lng) ?? null;
      if (finalLat == null || finalLng == null) {
        throw new BadRequestException(
          "Нельзя запланировать встречу: в карточке не заданы координаты (адрес/карта).",
        );
      }
      if (!nextStartsAt || !nextEndsAt) {
        throw new BadRequestException("startsAt and endsAt are required for SCHEDULED visits");
      }
      if ((existing.contactId || existing.companyId) && !existing.activityId) {
        try {
          const activity = await this.createVisitPlanActivity(existing, nextStartsAt, actor);
          if (activity?.id) {
            data.activity = { connect: { id: activity.id } };
          }
        } catch (err) {
          this.logger.warn(
            `Failed to create plan activity for visit ${id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const updated = await this.prisma.visit.update({
      where: { id },
      data,
    });

    if (body.resultNote !== undefined && (existing.contactId || existing.companyId)) {
      const outcome = existing.outcome ?? "SUCCESS";
      const occurredAt = existing.completedAt ?? new Date();
      try {
        await this.syncVisitResultActivity(
          existing,
          { outcome, resultNote: body.resultNote.trim() },
          occurredAt,
          actor,
          id,
        );
      } catch (err) {
        this.logger.warn(
          `Failed to sync timeline activity after resultNote update for visit ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return updated;
  }

  async startVisit(id: string, actor: AuthUser | undefined, gpsPayload?: VisitGpsPayloadInput) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    const existing = await this.prisma.visit.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Visit not found");
    }
    await this.assertVisitAccess(existing, actor);
    if (existing.status === VisitStatusEnum.DONE || existing.status === VisitStatusEnum.CANCELED) {
      throw new BadRequestException("Cannot start a completed or canceled visit");
    }
    const now = new Date();

    /** No geo payload → keep legacy web behaviour (no VisitGpsEvent / no verification fields). */
    if (gpsPayload === undefined) {
      return this.prisma.visit.update({
        where: { id },
        data: {
          status: VisitStatusEnum.IN_PROGRESS,
          startedAt: existing.startedAt ?? now,
        },
      });
    }

    const { verification, distanceToPlannedM } = verifyVisitAgainstPlannedLocation({
      visitLat: existing.lat,
      visitLng: existing.lng,
      radiusM: existing.radiusM,
      payload: gpsPayload,
    });

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.persistVisitGpsLine(tx, {
        visitId: id,
        kind: VisitGpsEventKind.START,
        verification,
        distanceToPlannedM,
        payload: gpsPayload ?? null,
      });
      return tx.visit.update({
        where: { id },
        data: {
          status: VisitStatusEnum.IN_PROGRESS,
          startedAt: existing.startedAt ?? now,
          startGpsVerification: verification,
        },
      });
    });
    return updated;
  }

  async completeVisit(
    id: string,
    body: CompleteVisitInput,
    actor: AuthUser | undefined,
    gpsPayload?: VisitGpsPayloadInput,
  ) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    const existing = await this.prisma.visit.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Visit not found");
    }
    await this.assertVisitAccess(existing, actor);
    if (!body.resultNote || body.resultNote.trim() === "") {
      throw new BadRequestException("resultNote is required");
    }
    const validOutcomes = Object.values(VisitOutcomeEnum) as string[];
    if (!body.outcome || !validOutcomes.includes(body.outcome)) {
      throw new BadRequestException("Invalid outcome");
    }
    const outcomeValue = body.outcome as (typeof VisitOutcomeEnum)[keyof typeof VisitOutcomeEnum];
    const now = new Date();
    const completedAt = parseClientCompletedAt(body.completedAt, now) ?? now;

    const completeDataBase = {
      status: VisitStatusEnum.DONE,
      completedAt,
      startedAt: existing.startedAt ?? completedAt,
      outcome: outcomeValue,
      resultNote: body.resultNote.trim(),
      nextActionAt: body.nextActionAt ?? undefined,
      nextActionNote: body.nextActionNote?.trim() ?? undefined,
    } satisfies Prisma.VisitUpdateInput;

    const updated =
      gpsPayload === undefined
        ? await this.prisma.visit.update({
            where: { id },
            data: completeDataBase,
          })
        : await (async () => {
            const { verification, distanceToPlannedM } = verifyVisitAgainstPlannedLocation({
              visitLat: existing.lat,
              visitLng: existing.lng,
              radiusM: existing.radiusM,
              payload: gpsPayload,
            });
            return this.prisma.$transaction(async (tx) => {
              await this.persistVisitGpsLine(tx, {
                visitId: id,
                kind: VisitGpsEventKind.COMPLETE,
                verification,
                distanceToPlannedM,
                payload: gpsPayload,
              });
              return tx.visit.update({
                where: { id },
                data: {
                  ...completeDataBase,
                  completeGpsVerification: verification,
                },
              });
            });
          })();

    if (existing.contactId || existing.companyId) {
      try {
        await this.syncVisitResultActivity(existing, body, completedAt, actor, id);
      } catch (err) {
        this.logger.warn(
          `Failed to create/update timeline activity for visit ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (gpsPayload) {
      const lat =
        typeof gpsPayload.lat === "number" && Number.isFinite(gpsPayload.lat) ? gpsPayload.lat : null;
      const lng =
        typeof gpsPayload.lng === "number" && Number.isFinite(gpsPayload.lng) ? gpsPayload.lng : null;
      if (lat != null && lng != null) {
        try {
          const clientRecordedAt =
            this.normalizeClientRecordedAt(gpsPayload.clientRecordedAt) ?? now;
          const dayRef = existing.startsAt ?? completedAt;
          const result = await dualWriteCompleteGpsToActiveShift(this.prisma, {
            ownerId: existing.ownerId,
            lat,
            lng,
            accuracyM: gpsPayload.accuracyM,
            clientRecordedAt,
            dayRef,
          });
          if (result.created) {
            this.logger.log(
              `completeVisit dual-write GPS sample visitId=${id} ownerId=${existing.ownerId}`,
            );
          } else {
            this.logger.log(
              `completeVisit dual-write GPS skipped visitId=${id} reason=${result.reason ?? "unknown"}`,
            );
          }
        } catch (err) {
          this.logger.warn(
            `completeVisit dual-write GPS failed visitId=${id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    this.emitFuelRecalc(updated);

    return updated;
  }

  async logAdHocVisit(
    body: LogAdHocVisitInput,
    actor: AuthUser | undefined,
    gpsPayload?: VisitGpsPayloadInput,
  ) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }

    const phone = body.phone?.trim();
    if (!phone) {
      throw new BadRequestException("phone required");
    }

    let firstName = body.firstName?.trim() ?? "";
    let lastName = body.lastName?.trim() ?? "";
    if (!firstName && !lastName) {
      throw new BadRequestException("firstName or lastName required");
    }
    if (!firstName) firstName = "—";
    if (!lastName) lastName = "—";

    if (!body.resultNote?.trim()) {
      throw new BadRequestException("resultNote is required");
    }
    const validOutcomes = Object.values(VisitOutcomeEnum) as string[];
    if (!body.outcome || !validOutcomes.includes(body.outcome)) {
      throw new BadRequestException("Invalid outcome");
    }
    const outcomeValue = body.outcome as VisitOutcome;
    const completeInput: CompleteVisitInput = {
      outcome: body.outcome,
      resultNote: body.resultNote.trim(),
    };

    const phoneNorm = getPhoneNormalizedDigits(phone);
    if (!phoneNorm) {
      throw new BadRequestException("phone must contain digits");
    }

    const ownerId = actor.id;
    const now = new Date();
    const completedAt = parseClientCompletedAt(body.completedAt, now) ?? now;
    const gpsLat =
      typeof gpsPayload?.lat === "number" && Number.isFinite(gpsPayload.lat) ? gpsPayload.lat : null;
    const gpsLng =
      typeof gpsPayload?.lng === "number" && Number.isFinite(gpsPayload.lng) ? gpsPayload.lng : null;

    let contactId: string;
    let contactPhone: string | null = phone;
    let contactLat: number | null = gpsLat;
    let contactLng: number | null = gpsLng;
    let contactAddress: string | null = null;

    let existingContact: { id: string } | null = null;
    for (const candidate of getPhoneCandidatesForLookup(phoneNorm)) {
      existingContact = await this.contactsService.findContactByPhone(candidate);
      if (existingContact) break;
    }

    if (existingContact) {
      const full = await this.prisma.contact.findUnique({
        where: { id: existingContact.id },
        select: { id: true, phone: true, lat: true, lng: true, address: true },
      });
      if (!full) {
        throw new NotFoundException("Contact not found");
      }
      contactId = full.id;
      contactPhone = full.phone;
      contactLat = gpsLat ?? full.lat;
      contactLng = gpsLng ?? full.lng;
      contactAddress = full.address;
    } else {
      const org = await this.settings.getOrgChartStructure();
      const region = resolvePrimaryRegionForManager(org, ownerId);
      const created = await this.contactsService.create(
        {
          firstName,
          lastName,
          phone,
          region,
          lat: gpsLat,
          lng: gpsLng,
          ownerId,
        },
        actor,
      );
      contactId = created.id;
      contactPhone = created.phone ?? phone;
      contactLat = created.lat ?? gpsLat;
      contactLng = created.lng ?? gpsLng;
      contactAddress = created.address ?? null;
    }

    let visit = await this.prisma.visit.findFirst({
      where: {
        ownerId,
        contactId,
        status: VisitStatusEnum.PLANNED_UNASSIGNED,
      },
    });

    const effectiveLat = gpsLat ?? contactLat ?? visit?.lat ?? null;
    const effectiveLng = gpsLng ?? contactLng ?? visit?.lng ?? null;
    const locationSource =
      effectiveLat != null && effectiveLng != null
        ? LocationSourceEnum.FROM_CONTACT
        : LocationSourceEnum.NONE;

    if (!visit) {
      visit = await this.prisma.visit.create({
        data: {
          owner: { connect: { id: ownerId } },
          contact: { connect: { id: contactId } },
          phone: contactPhone ?? undefined,
          addressText: contactAddress ?? undefined,
          lat: effectiveLat ?? undefined,
          lng: effectiveLng ?? undefined,
          locationSource,
          status: VisitStatusEnum.PLANNED_UNASSIGNED,
          durationMin: 60,
        },
      });
    }

    const completeDataBase = {
      status: VisitStatusEnum.DONE,
      completedAt,
      startedAt: visit.startedAt ?? completedAt,
      ...(visit.startsAt ? { startsAt: visit.startsAt } : {}),
      endsAt: visit.endsAt ?? new Date(completedAt.getTime() + 60 * 60_000),
      outcome: outcomeValue,
      resultNote: body.resultNote.trim(),
      phone: contactPhone ?? visit.phone ?? undefined,
      addressText: contactAddress ?? visit.addressText ?? undefined,
      lat: effectiveLat ?? visit.lat ?? undefined,
      lng: effectiveLng ?? visit.lng ?? undefined,
      locationSource,
    } satisfies Prisma.VisitUpdateInput;

    const visitForActivity = {
      activityId: visit.activityId,
      contactId,
      companyId: visit.companyId,
    };

    const updated =
      gpsPayload === undefined
        ? await this.prisma.visit.update({
            where: { id: visit.id },
            data: completeDataBase,
            include: {
              contact: {
                select: { firstName: true, lastName: true, middleName: true },
              },
            },
          })
        : await (async () => {
            const { verification, distanceToPlannedM } = verifyVisitAgainstPlannedLocation({
              visitLat: effectiveLat ?? visit.lat,
              visitLng: effectiveLng ?? visit.lng,
              radiusM: visit.radiusM,
              payload: gpsPayload,
            });
            return this.prisma.$transaction(async (tx) => {
              await this.persistVisitGpsLine(tx, {
                visitId: visit.id,
                kind: VisitGpsEventKind.COMPLETE,
                verification,
                distanceToPlannedM,
                payload: gpsPayload,
              });
              return tx.visit.update({
                where: { id: visit.id },
                data: {
                  ...completeDataBase,
                  completeGpsVerification: verification,
                },
                include: {
                  contact: {
                    select: { firstName: true, lastName: true, middleName: true },
                  },
                },
              });
            });
          })();

    try {
      await this.syncVisitResultActivity(visitForActivity, completeInput, completedAt, actor, visit.id);
    } catch (err) {
      this.logger.warn(
        `Failed to create/update timeline activity for ad-hoc visit ${visit.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.emitFuelRecalc(updated);

    return updated;
  }

  private emitFuelRecalc(visit: {
    ownerId: string;
    startsAt: Date | null;
    completedAt: Date | null;
  }) {
    const { dateStr, previousDateStr } = fuelRecalcDays(visit);
    if (!dateStr) return;
    void this.eventEmitter.emitAsync(VISIT_COMPLETED_EVENT, {
      ownerId: visit.ownerId,
      dateStr,
      previousDateStr,
    });
  }

  async listHistory(
    q: {
      from?: string;
      to?: string;
      ownerId?: string;
      page?: number;
      pageSize?: number;
    },
    actor: AuthUser | undefined,
  ) {
    if (!actor) {
      throw new BadRequestException("User is required");
    }
    const page = Math.max(1, Math.trunc(q.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.trunc(q.pageSize ?? 50)));
    const skip = (page - 1) * pageSize;

    const where: Prisma.VisitWhereInput = {
      status: VisitStatusEnum.DONE,
      completedAt: { not: null },
    };

    if (q.from || q.to) {
      where.completedAt = {};
      if (q.from) {
        const d = new Date(q.from);
        if (!Number.isNaN(d.getTime())) (where.completedAt as Prisma.DateTimeFilter).gte = d;
      }
      if (q.to) {
        const d = new Date(q.to);
        if (!Number.isNaN(d.getTime())) (where.completedAt as Prisma.DateTimeFilter).lte = d;
      }
    }

    if (actor.role === UserRole.MANAGER || actor.role === UserRole.USER) {
      where.ownerId = actor.id;
    } else if (actor.role === UserRole.ADMIN) {
      if (q.ownerId) where.ownerId = q.ownerId;
    } else if (actor.role === UserRole.LEAD) {
      const team = await this.prisma.user.findMany({
        where: { leadId: actor.id },
        select: { id: true },
      });
      const allowedIds = new Set([actor.id, ...team.map((t) => t.id)]);
      if (q.ownerId) {
        if (!allowedIds.has(q.ownerId)) {
          throw new ForbiddenException("Cannot view this user's visit history");
        }
        where.ownerId = q.ownerId;
      } else {
        where.ownerId = { in: [...allowedIds] };
      }
    }

    const [total, items] = await this.prisma.$transaction([
      this.prisma.visit.count({ where }),
      this.prisma.visit.findMany({
        where,
        orderBy: { completedAt: "desc" },
        skip,
        take: pageSize,
        include: {
          owner: { select: { id: true, fullName: true, email: true } },
          contact: { select: { id: true, firstName: true, lastName: true, phone: true } },
          company: { select: { id: true, name: true, phone: true } },
        },
      }),
    ]);

    return { items, total, page, pageSize };
  }
}

