import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import {
  CallQueueItemStatus,
  ConversationStatus,
  Prisma,
  TaskStatus,
  UserRole,
} from "@prisma/client";
import type { AuthUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { SettingsService } from "../settings/settings.service";
import {
  allocateUniqueUsername,
  normalizeUsername,
  usernameBaseFromEmail,
} from "../auth/username.util";
import { FUEL_PROFILE_PRICE_CHANGED } from "../field/field.events";
import { validatePersonalBonusTriplet } from "../payroll/payroll-accrual.util";
import { kyivTodayYmd, parseOptionalBirthDate } from "./user-profile.util";

const OPEN_TASK_STATUSES: TaskStatus[] = [TaskStatus.OPEN, TaskStatus.IN_PROGRESS];
const OPEN_CONVERSATION_STATUSES: ConversationStatus[] = [
  ConversationStatus.OPEN,
  ConversationStatus.PENDING,
];
const ACTIVE_CALL_QUEUE_STATUSES: CallQueueItemStatus[] = [
  CallQueueItemStatus.PENDING,
  CallQueueItemStatus.CLAIMED,
];

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly events: EventEmitter2,
  ) {}

  private userListInclude = {
    fieldProfile: {
      select: {
        fuelLitersPer100km: true,
        fuelPricePerLiter: true,
        vehicleLabel: true,
        usePersonalCar: true,
      },
    },
    payrollProfile: {
      select: {
        baseSalaryUah: true,
        amortizationUahPerKm: true,
        bonusThresholdUsd: true,
        bonusPercentUpTo: true,
        bonusPercentAbove: true,
      },
    },
  } as const;

  private canActorAccessUser(actor: AuthUser | undefined, targetUserId: string, leadId: string | null) {
    if (!actor || actor.role === UserRole.ADMIN) return true;
    if (actor.id === targetUserId) return true;
    if (actor.role === UserRole.LEAD && leadId === actor.id) return true;
    return false;
  }

  async listUsers(actor?: AuthUser, scope?: string) {
    if (scope === "assignees") {
      return this.listAssignees();
    }
    const orderBy = { createdAt: "desc" as const };
    if (!actor || actor.role === UserRole.ADMIN) {
      return this.prisma.user.findMany({ orderBy, include: this.userListInclude });
    }
    if (actor.role === UserRole.LEAD) {
      return this.prisma.user.findMany({
        where: { OR: [{ id: actor.id }, { leadId: actor.id }] },
        orderBy,
        include: this.userListInclude,
      });
    }
    return this.prisma.user.findMany({
      where: { id: actor.id },
      orderBy,
      include: this.userListInclude,
    });
  }

  /** Active users for task assignee pickers — any authenticated user may assign to any colleague. */
  async listAssignees() {
    return this.prisma.user.findMany({
      where: { isActive: true },
      orderBy: [{ fullName: "asc" }, { createdAt: "desc" }],
      select: { id: true, fullName: true, email: true, role: true },
    });
  }

  private userDetailInclude() {
    return {
      ...this.userListInclude,
      equipment: {
        orderBy: { createdAt: "asc" as const },
        select: { id: true, name: true, serialNumber: true, createdAt: true },
      },
    };
  }

  async getUserById(id: string, actor?: AuthUser) {
    if (!id) throw new BadRequestException("id is required");
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: this.userDetailInclude(),
    });
    if (!user) throw new NotFoundException("User not found");
    if (!this.canActorAccessUser(actor, user.id, user.leadId)) {
      throw new ForbiddenException("Access denied");
    }
    return user;
  }

  async createUser(payload: {
    email: string;
    username?: string;
    password?: string;
    passwordHash?: string;
    fullName?: string;
    firstName?: string;
    lastName?: string;
    role?: string;
    isActive?: boolean;
    birthDate?: Date | null;
  }) {
    if (!payload?.email) throw new BadRequestException("email is required");

    // Временно без bcrypt: чтобы просто поднять проект.
    // Позже заменим на bcrypt/argon2.
    const passwordHashValue =
      payload.passwordHash ?? (payload.password ? `plain:${payload.password}` : "");

    const emailNorm = payload.email.trim().toLowerCase();
    const usernameTaken = async (candidate: string) =>
      Boolean(await this.prisma.user.findUnique({ where: { username: candidate } }));

    let username: string;
    if (payload.username?.trim()) {
      username = normalizeUsername(payload.username);
      if (await usernameTaken(username)) {
        throw new BadRequestException("username already taken");
      }
    } else {
      username = await allocateUniqueUsername(usernameTaken, usernameBaseFromEmail(emailNorm));
    }

    return this.prisma.user.create({
      data: {
        email: emailNorm,
        username,
        passwordHash: passwordHashValue,
        fullName: payload.fullName ?? "",
        birthDate: payload.birthDate === undefined ? undefined : payload.birthDate,
        role: (payload.role as UserRole) ?? undefined,
        isActive: payload.isActive ?? undefined,
      },
      include: this.userListInclude,
    });
  }

  async updateUser(
    id: string,
    payload: {
      email?: string;
      username?: string | null;
      password?: string;
      fullName?: string;
      birthDate?: Date | null;
      firstName?: string;
      lastName?: string;
      isActive?: boolean;
      routeStartLat?: number | null;
      routeStartLng?: number | null;
      routeEndLat?: number | null;
      routeEndLng?: number | null;
      routeStartLabel?: string | null;
      routeEndLabel?: string | null;
      leadId?: string | null;
      fuelLitersPer100km?: number;
      fuelPricePerLiter?: number | null;
      vehicleLabel?: string | null;
      usePersonalCar?: boolean;
      baseSalaryUah?: number;
      amortizationUahPerKm?: number;
      bonusThresholdUsd?: number | null;
      bonusPercentUpTo?: number | null;
      bonusPercentAbove?: number | null;
    },
  ) {
    if (!id) throw new BadRequestException("id is required");

    const data: Prisma.UserUpdateInput = {
      email: payload.email ?? undefined,
      fullName: payload.fullName ?? undefined,
      birthDate: payload.birthDate,
    };

    // isActive is controlled only via dismiss/restore — ignore on PATCH.

    if (payload.username !== undefined) {
      if (payload.username === null || payload.username === "") {
        data.username = null;
      } else {
        const u = normalizeUsername(payload.username);
        const taken = await this.prisma.user.findFirst({
          where: { username: u, id: { not: id } },
        });
        if (taken) throw new BadRequestException("username already taken");
        data.username = u;
      }
    }

    if (payload.password !== undefined) {
      const p = payload.password.trim();
      if (p.length > 0) {
        data.passwordHash = `plain:${p}`;
      }
      // If password is an empty string, treat it as "not provided" to avoid wiping passwordHash.
    }

    const setCoord = (v: number | null | undefined) =>
      v === undefined ? undefined : v === null ? null : v;
    if (payload.routeStartLat !== undefined) data.routeStartLat = setCoord(payload.routeStartLat);
    if (payload.routeStartLng !== undefined) data.routeStartLng = setCoord(payload.routeStartLng);
    if (payload.routeEndLat !== undefined) data.routeEndLat = setCoord(payload.routeEndLat);
    if (payload.routeEndLng !== undefined) data.routeEndLng = setCoord(payload.routeEndLng);
    if (payload.routeStartLabel !== undefined) data.routeStartLabel = payload.routeStartLabel;
    if (payload.routeEndLabel !== undefined) data.routeEndLabel = payload.routeEndLabel;

    if (payload.leadId !== undefined) {
      if (payload.leadId === id) {
        throw new BadRequestException("leadId cannot be the same as user id");
      }
      if (payload.leadId) {
        const lead = await this.prisma.user.findUnique({
          where: { id: payload.leadId },
          select: { id: true, role: true },
        });
        if (!lead) throw new BadRequestException("Lead user not found");
        if (lead.role !== "LEAD" && lead.role !== "ADMIN") {
          throw new BadRequestException("leadId must reference a LEAD or ADMIN user");
        }
      }
      await this.settings.syncOrgChartForUserLeadChange(id, payload.leadId);
    }

    const dataPruned = Object.fromEntries(
      Object.entries(data).filter(([, v]) => v !== undefined),
    ) as Prisma.UserUpdateInput;

    const hasFuelPayload =
      payload.fuelLitersPer100km !== undefined ||
      payload.fuelPricePerLiter !== undefined ||
      payload.vehicleLabel !== undefined ||
      payload.usePersonalCar !== undefined;

    if (hasFuelPayload) {
      if (
        payload.fuelLitersPer100km !== undefined &&
        (!Number.isFinite(payload.fuelLitersPer100km) || payload.fuelLitersPer100km <= 0)
      ) {
        throw new BadRequestException("fuelLitersPer100km must be a positive number");
      }
      const profileData: Prisma.UserFieldProfileUpdateInput = {};
      if (payload.fuelLitersPer100km !== undefined) {
        profileData.fuelLitersPer100km = payload.fuelLitersPer100km;
      }
      if (payload.fuelPricePerLiter !== undefined) {
        profileData.fuelPricePerLiter =
          payload.fuelPricePerLiter == null
            ? null
            : new Prisma.Decimal(payload.fuelPricePerLiter);
      }
      if (payload.vehicleLabel !== undefined) {
        profileData.vehicleLabel = payload.vehicleLabel;
      }
      if (payload.usePersonalCar !== undefined) {
        profileData.usePersonalCar = payload.usePersonalCar;
      }
      await this.prisma.userFieldProfile.upsert({
        where: { userId: id },
        create: {
          userId: id,
          fuelLitersPer100km: payload.fuelLitersPer100km ?? 8,
          fuelPricePerLiter:
            payload.fuelPricePerLiter == null
              ? undefined
              : new Prisma.Decimal(payload.fuelPricePerLiter),
          vehicleLabel: payload.vehicleLabel ?? undefined,
          usePersonalCar: payload.usePersonalCar ?? undefined,
        },
        update: profileData,
      });
      if (payload.fuelPricePerLiter !== undefined) {
        this.events.emit(FUEL_PROFILE_PRICE_CHANGED, { ownerId: id });
      }
    }

    const hasPayrollPayload =
      payload.baseSalaryUah !== undefined ||
      payload.amortizationUahPerKm !== undefined ||
      payload.bonusThresholdUsd !== undefined ||
      payload.bonusPercentUpTo !== undefined ||
      payload.bonusPercentAbove !== undefined;

    if (hasPayrollPayload) {
      const existing = await this.prisma.userPayrollProfile.findUnique({ where: { userId: id } });
      const nextThreshold =
        payload.bonusThresholdUsd !== undefined
          ? payload.bonusThresholdUsd
          : existing?.bonusThresholdUsd == null
            ? null
            : Number(existing.bonusThresholdUsd);
      const nextUpTo =
        payload.bonusPercentUpTo !== undefined
          ? payload.bonusPercentUpTo
          : existing?.bonusPercentUpTo == null
            ? null
            : Number(existing.bonusPercentUpTo);
      const nextAbove =
        payload.bonusPercentAbove !== undefined
          ? payload.bonusPercentAbove
          : existing?.bonusPercentAbove == null
            ? null
            : Number(existing.bonusPercentAbove);

      const triplet = validatePersonalBonusTriplet({
        bonusThresholdUsd: nextThreshold,
        bonusPercentUpTo: nextUpTo,
        bonusPercentAbove: nextAbove,
      });
      if (!triplet.ok) throw new BadRequestException(triplet.message);

      if (payload.baseSalaryUah !== undefined && (!(Number.isFinite(payload.baseSalaryUah) && payload.baseSalaryUah >= 0))) {
        throw new BadRequestException("baseSalaryUah must be a non-negative number");
      }
      if (
        payload.amortizationUahPerKm !== undefined &&
        (!(Number.isFinite(payload.amortizationUahPerKm) && payload.amortizationUahPerKm >= 0))
      ) {
        throw new BadRequestException("amortizationUahPerKm must be a non-negative number");
      }

      const payrollUpdate: Prisma.UserPayrollProfileUpdateInput = {};
      if (payload.baseSalaryUah !== undefined) {
        payrollUpdate.baseSalaryUah = new Prisma.Decimal(payload.baseSalaryUah);
      }
      if (payload.amortizationUahPerKm !== undefined) {
        payrollUpdate.amortizationUahPerKm = new Prisma.Decimal(payload.amortizationUahPerKm);
      }
      if (payload.bonusThresholdUsd !== undefined) {
        payrollUpdate.bonusThresholdUsd =
          payload.bonusThresholdUsd == null ? null : new Prisma.Decimal(payload.bonusThresholdUsd);
      }
      if (payload.bonusPercentUpTo !== undefined) {
        payrollUpdate.bonusPercentUpTo =
          payload.bonusPercentUpTo == null ? null : new Prisma.Decimal(payload.bonusPercentUpTo);
      }
      if (payload.bonusPercentAbove !== undefined) {
        payrollUpdate.bonusPercentAbove =
          payload.bonusPercentAbove == null ? null : new Prisma.Decimal(payload.bonusPercentAbove);
      }

      await this.prisma.userPayrollProfile.upsert({
        where: { userId: id },
        create: {
          userId: id,
          baseSalaryUah: new Prisma.Decimal(payload.baseSalaryUah ?? 0),
          amortizationUahPerKm: new Prisma.Decimal(payload.amortizationUahPerKm ?? 0),
          bonusThresholdUsd:
            nextThreshold == null ? null : new Prisma.Decimal(nextThreshold),
          bonusPercentUpTo: nextUpTo == null ? null : new Prisma.Decimal(nextUpTo),
          bonusPercentAbove: nextAbove == null ? null : new Prisma.Decimal(nextAbove),
        },
        update: payrollUpdate,
      });
    }

    if (Object.keys(dataPruned).length === 0) {
      return this.prisma.user.findUniqueOrThrow({
        where: { id },
        include: this.userListInclude,
      });
    }
    return this.prisma.user.update({
      where: { id },
      data: dataPruned,
      include: this.userListInclude,
    });
  }

  async updateRole(id: string, role: string) {
    if (!id) throw new BadRequestException("id is required");
    if (!role) throw new BadRequestException("role is required");

    const r = role as UserRole;
    const user = await this.prisma.user.update({
      where: { id },
      data: { role: r },
    });
    await this.settings.syncOrgChartClearLeadSlotIfDemoted(id, r);
    return user;
  }

  async getDismissImpact(id: string) {
    if (!id) throw new BadRequestException("id is required");
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: { id: true, isActive: true },
    });
    if (!user) throw new NotFoundException("User not found");

    const [openTasks, pendingCallQueueItems, openConversations, directReports, warehouses] =
      await Promise.all([
        this.prisma.task.count({
          where: { assigneeId: id, status: { in: OPEN_TASK_STATUSES } },
        }),
        this.prisma.callQueueItem.count({
          where: { assigneeId: id, status: { in: ACTIVE_CALL_QUEUE_STATUSES } },
        }),
        this.prisma.conversation.count({
          where: {
            assignedToUserId: id,
            status: { in: OPEN_CONVERSATION_STATUSES },
          },
        }),
        this.prisma.user.count({ where: { leadId: id, isActive: true } }),
        this.prisma.warehouse.count({ where: { responsibleUserId: id } }),
      ]);

    return {
      openTasks,
      pendingCallQueueItems,
      openConversations,
      directReports,
      warehouses,
    };
  }

  async dismissUser(id: string, actor: AuthUser | undefined) {
    if (!id) throw new BadRequestException("id is required");
    if (actor?.id === id) {
      throw new BadRequestException("Cannot dismiss yourself");
    }

    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException("User not found");
    if (!user.isActive) throw new BadRequestException("User is already dismissed");

    if (user.role === UserRole.ADMIN) {
      const otherActiveAdmins = await this.prisma.user.count({
        where: { role: UserRole.ADMIN, isActive: true, id: { not: id } },
      });
      if (otherActiveAdmins === 0) {
        throw new BadRequestException("Cannot dismiss the last active administrator");
      }
    }

    await this.settings.syncOrgChartRemoveUserFromAllSlots(id);

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: { isActive: false, dismissedAt: new Date(), leadId: null },
      });
      await tx.user.updateMany({
        where: { leadId: id },
        data: { leadId: null },
      });
      await tx.warehouse.updateMany({
        where: { responsibleUserId: id },
        data: { responsibleUserId: null },
      });
      await tx.conversation.updateMany({
        where: {
          assignedToUserId: id,
          status: { in: OPEN_CONVERSATION_STATUSES },
        },
        data: { assignedToUserId: null },
      });
      await tx.conversationCollaborator.deleteMany({
        where: { userId: id },
      });
    });

    return this.prisma.user.findUniqueOrThrow({
      where: { id },
      include: this.userListInclude,
    });
  }

  async restoreUser(id: string) {
    if (!id) throw new BadRequestException("id is required");
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException("User not found");
    if (user.isActive) throw new BadRequestException("User is already active");

    return this.prisma.user.update({
      where: { id },
      data: { isActive: true, dismissedAt: null },
      include: this.userListInclude,
    });
  }

  async deleteUser(id: string) {
    if (!id) throw new BadRequestException("id is required");
    await this.settings.syncOrgChartRemoveUserFromAllSlots(id);
    return this.prisma.user.delete({ where: { id } });
  }

  async updateSelf(actor: AuthUser | undefined, body: Record<string, unknown>) {
    if (!actor?.id) throw new ForbiddenException("User is not authenticated");

    const payload: {
      fullName?: string;
      birthDate?: Date | null;
      password?: string;
      routeStartLat?: number | null;
      routeStartLng?: number | null;
      routeEndLat?: number | null;
      routeEndLng?: number | null;
      routeStartLabel?: string | null;
      routeEndLabel?: string | null;
      vehicleLabel?: string | null;
      usePersonalCar?: boolean;
    } = {};

    if (body.fullName !== undefined) {
      const name = String(body.fullName ?? "").trim();
      if (!name) throw new BadRequestException("fullName is required");
      payload.fullName = name;
    }

    const birth = parseOptionalBirthDate(body.birthDate, kyivTodayYmd());
    if (!birth.ok) throw new BadRequestException(birth.error);
    if (birth.date !== undefined) payload.birthDate = birth.date;

    if (body.password !== undefined && body.password !== null && String(body.password).trim() !== "") {
      const password = String(body.password).trim();
      if (password.length < 6) {
        throw new BadRequestException("password must be at least 6 characters");
      }
      payload.password = password;
    }

    const start = this.parseCoordPair(body.routeStartLat, body.routeStartLng);
    if (start) {
      payload.routeStartLat = start.lat;
      payload.routeStartLng = start.lng;
    }
    const end = this.parseCoordPair(body.routeEndLat, body.routeEndLng);
    if (end) {
      payload.routeEndLat = end.lat;
      payload.routeEndLng = end.lng;
    }

    if (body.routeStartLabel !== undefined) payload.routeStartLabel = this.optionalLabel(body.routeStartLabel);
    if (body.routeEndLabel !== undefined) payload.routeEndLabel = this.optionalLabel(body.routeEndLabel);
    if (body.vehicleLabel !== undefined) payload.vehicleLabel = this.optionalLabel(body.vehicleLabel);
    if (body.usePersonalCar !== undefined) payload.usePersonalCar = Boolean(body.usePersonalCar);

    await this.updateUser(actor.id, payload);
    return this.getUserById(actor.id, actor);
  }

  async createEquipment(userId: string, input: { name: unknown; serialNumber: unknown }) {
    await this.assertUserExists(userId);
    const name = String(input.name ?? "").trim();
    if (!name) throw new BadRequestException("name is required");
    return this.prisma.userEquipment.create({
      data: { userId, name, serialNumber: this.optionalLabel(input.serialNumber) },
      select: { id: true, name: true, serialNumber: true, createdAt: true },
    });
  }

  async updateEquipment(
    userId: string,
    itemId: string,
    input: { name?: unknown; serialNumber?: unknown },
  ) {
    const existing = await this.prisma.userEquipment.findFirst({ where: { id: itemId, userId } });
    if (!existing) throw new NotFoundException("Equipment not found");
    const data: Prisma.UserEquipmentUpdateInput = {};
    if (input.name !== undefined) {
      const name = String(input.name ?? "").trim();
      if (!name) throw new BadRequestException("name is required");
      data.name = name;
    }
    if (input.serialNumber !== undefined) data.serialNumber = this.optionalLabel(input.serialNumber);
    return this.prisma.userEquipment.update({
      where: { id: itemId },
      data,
      select: { id: true, name: true, serialNumber: true, createdAt: true },
    });
  }

  async deleteEquipment(userId: string, itemId: string) {
    const existing = await this.prisma.userEquipment.findFirst({ where: { id: itemId, userId } });
    if (!existing) throw new NotFoundException("Equipment not found");
    await this.prisma.userEquipment.delete({ where: { id: itemId } });
    return { ok: true as const };
  }

  private async assertUserExists(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new NotFoundException("User not found");
  }

  private optionalLabel(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    return text === "" ? null : text;
  }

  private parseCoordPair(
    latRaw: unknown,
    lngRaw: unknown,
  ): { lat: number | null; lng: number | null } | undefined {
    if (latRaw === undefined && lngRaw === undefined) return undefined;
    const parseOne = (value: unknown): number | null => {
      if (value === null || value === undefined || value === "") return null;
      const n = typeof value === "number" ? value : Number(String(value).replace(",", "."));
      if (!Number.isFinite(n)) throw new BadRequestException("Invalid coordinate");
      return n;
    };
    const lat = parseOne(latRaw);
    const lng = parseOne(lngRaw);
    if ((lat == null) !== (lng == null)) {
      throw new BadRequestException("Both coordinates are required for a route point");
    }
    return { lat, lng };
  }
}
