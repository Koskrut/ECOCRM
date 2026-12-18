import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { Request } from "express";
import type { AuthUser } from "../auth/auth.types";
import { Roles } from "../auth/roles.decorator";
import { RequirePermission } from "../rbac/permissions.decorator";
import { PermissionKeys } from "../rbac/rbac.constants";
import { UsersService } from "./users.service";
import { kyivTodayYmd, parseOptionalBirthDate } from "./user-profile.util";

@Controller("users")
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  async list(@Req() req: Request & { user?: AuthUser }, @Query("scope") scope?: string) {
    return { items: await this.usersService.listUsers(req.user, scope) };
  }

  @Get(":id/dismiss-impact")
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async dismissImpact(@Param("id") id: string) {
    return this.usersService.getDismissImpact(id);
  }

  @Post(":id/dismiss")
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async dismiss(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    const user = await this.usersService.dismissUser(id, req.user);
    return { user };
  }

  @Post(":id/restore")
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async restore(@Param("id") id: string) {
    const user = await this.usersService.restoreUser(id);
    return { user };
  }

  @Patch("me")
  async updateMe(@Req() req: Request & { user?: AuthUser }, @Body() body: Record<string, unknown>) {
    if (!req.user) throw new ForbiddenException("User is not authenticated");
    const user = await this.usersService.updateSelf(req.user, body ?? {});
    return { user };
  }

  @Post(":id/equipment")
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async createEquipment(@Param("id") id: string, @Body() body: Record<string, unknown>) {
    const item = await this.usersService.createEquipment(id, {
      name: body?.name,
      serialNumber: body?.serialNumber,
    });
    return { item };
  }

  @Patch(":id/equipment/:itemId")
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async updateEquipment(
    @Param("id") id: string,
    @Param("itemId") itemId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const item = await this.usersService.updateEquipment(id, itemId, {
      name: body?.name,
      serialNumber: body?.serialNumber,
    });
    return { item };
  }

  @Delete(":id/equipment/:itemId")
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async deleteEquipment(@Param("id") id: string, @Param("itemId") itemId: string) {
    return this.usersService.deleteEquipment(id, itemId);
  }

  @Get(":id")
  async getOne(@Param("id") id: string, @Req() req: Request & { user?: AuthUser }) {
    const user = await this.usersService.getUserById(id, req.user);
    return { user };
  }

  @Post()
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async create(@Body() body: Record<string, unknown>) {
    const birth = parseOptionalBirthDate(body.birthDate, kyivTodayYmd());
    if (!birth.ok) throw new BadRequestException(birth.error);
    const user = await this.usersService.createUser({
      email: String(body.email ?? ""),
      username: body.username != null ? String(body.username) : undefined,
      fullName: body.fullName != null ? String(body.fullName) : "",
      firstName: body.firstName != null ? String(body.firstName) : undefined,
      lastName: body.lastName != null ? String(body.lastName) : undefined,
      password: body.password != null ? String(body.password) : undefined,
      role: body.role != null ? String(body.role) : undefined,
      isActive: body.isActive !== undefined ? Boolean(body.isActive) : undefined,
      birthDate: birth.date ?? undefined,
    });

    return { user };
  }

  @Patch(":id")
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async update(@Param("id") id: string, @Body() body: Record<string, unknown>) {
    const birth = parseOptionalBirthDate(body.birthDate, kyivTodayYmd());
    if (!birth.ok) throw new BadRequestException(birth.error);
    const numOrNull = (v: unknown): number | null | undefined => {
      if (v === undefined) return undefined;
      if (v === null || v === "") return null;
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const strOrNull = (v: unknown): string | null | undefined => {
      if (v === undefined) return undefined;
      if (v === null || v === "") return null;
      return String(v);
    };
    const user = await this.usersService.updateUser(id, {
      email: body.email != null ? String(body.email) : undefined,
      username:
        body.username === undefined
          ? undefined
          : body.username === null || body.username === ""
            ? null
            : String(body.username),
      fullName: body.fullName != null ? String(body.fullName) : undefined,
      birthDate: birth.date,
      firstName: body.firstName != null ? String(body.firstName) : undefined,
      password:
        body.password === undefined || body.password === null
          ? undefined
          : String(body.password).trim() === ""
            ? undefined
            : String(body.password),
      routeStartLat: numOrNull(body.routeStartLat),
      routeStartLng: numOrNull(body.routeStartLng),
      routeEndLat: numOrNull(body.routeEndLat),
      routeEndLng: numOrNull(body.routeEndLng),
      routeStartLabel: strOrNull(body.routeStartLabel),
      routeEndLabel: strOrNull(body.routeEndLabel),
      leadId:
        body.leadId === undefined
          ? undefined
          : body.leadId === null || body.leadId === ""
            ? null
            : String(body.leadId),
      fuelLitersPer100km:
        body.fuelLitersPer100km === undefined || body.fuelLitersPer100km === ""
          ? undefined
          : (numOrNull(body.fuelLitersPer100km) ?? undefined),
      fuelPricePerLiter:
        body.fuelPricePerLiter === undefined
          ? undefined
          : body.fuelPricePerLiter === null || body.fuelPricePerLiter === ""
            ? null
            : (numOrNull(body.fuelPricePerLiter) as number | null),
      vehicleLabel: strOrNull(body.vehicleLabel),
      usePersonalCar:
        body.usePersonalCar === undefined ? undefined : Boolean(body.usePersonalCar),
      baseSalaryUah:
        body.baseSalaryUah === undefined || body.baseSalaryUah === ""
          ? undefined
          : (numOrNull(body.baseSalaryUah) ?? undefined),
      amortizationUahPerKm:
        body.amortizationUahPerKm === undefined || body.amortizationUahPerKm === ""
          ? undefined
          : (numOrNull(body.amortizationUahPerKm) ?? undefined),
      bonusThresholdUsd:
        body.bonusThresholdUsd === undefined
          ? undefined
          : body.bonusThresholdUsd === null || body.bonusThresholdUsd === ""
            ? null
            : (numOrNull(body.bonusThresholdUsd) as number | null),
      bonusPercentUpTo:
        body.bonusPercentUpTo === undefined
          ? undefined
          : body.bonusPercentUpTo === null || body.bonusPercentUpTo === ""
            ? null
            : (numOrNull(body.bonusPercentUpTo) as number | null),
      bonusPercentAbove:
        body.bonusPercentAbove === undefined
          ? undefined
          : body.bonusPercentAbove === null || body.bonusPercentAbove === ""
            ? null
            : (numOrNull(body.bonusPercentAbove) as number | null),
    });

    return { user };
  }

  @Patch(":id/role")
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async updateRole(@Param("id") id: string, @Body() body: Record<string, unknown>) {
    const user = await this.usersService.updateRole(id, String(body.role ?? ""));
    return { user };
  }

  @Delete(":id")
  @Roles(UserRole.ADMIN)
  @RequirePermission(PermissionKeys.UsersManage)
  async remove(@Param("id") id: string) {
    return this.usersService.deleteUser(id);
  }
}
