import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import type { AuthUser } from "../auth/auth.types";
import { RequireModule } from "../modules/gating/require-module.decorator";
import { ModuleIds } from "../modules/module-ids";
import { RouteErrandsService } from "./route-errands.service";

@Controller("route-errands")
@RequireModule(ModuleIds.Visits)
export class RouteErrandsController {
  constructor(private readonly errands: RouteErrandsService) {}

  @Get("points")
  async listPoints(
    @Query("ownerId") ownerId: string | undefined,
    @Query("includeArchived") includeArchived: string | undefined,
    @Req() req: Request & { user?: AuthUser },
  ) {
    const points = await this.errands.listPoints(req.user, {
      ownerId,
      includeArchived: includeArchived === "1" || includeArchived === "true",
    });
    return { points };
  }

  @Post("points")
  async createPoint(
    @Body()
    body: {
      ownerId?: string;
      label?: string;
      addressText?: string | null;
      lat?: number;
      lng?: number;
      radiusM?: number;
    },
    @Req() req: Request & { user?: AuthUser },
  ) {
    const point = await this.errands.createPoint(req.user, body ?? {});
    return { point };
  }

  @Patch("points/:id")
  async updatePoint(
    @Param("id") id: string,
    @Body()
    body: {
      label?: string;
      addressText?: string | null;
      lat?: number;
      lng?: number;
      radiusM?: number;
    },
    @Req() req: Request & { user?: AuthUser },
  ) {
    const point = await this.errands.updatePoint(req.user, id, body ?? {});
    return { point };
  }

  @Delete("points/:id")
  async archivePoint(
    @Param("id") id: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    const point = await this.errands.archivePoint(req.user, id);
    return { point };
  }

  @Get("points/:id/history")
  async pointHistory(
    @Param("id") id: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    const history = await this.errands.listPointHistory(req.user, id);
    return { history };
  }

  @Get()
  async listForDay(
    @Query("date") date: string,
    @Query("ownerId") ownerId: string | undefined,
    @Req() req: Request & { user?: AuthUser },
  ) {
    const errands = await this.errands.listErrandsForDay(req.user, date, { ownerId });
    return { errands };
  }

  @Post()
  async add(
    @Query("date") date: string,
    @Body()
    body: {
      ownerId?: string;
      kind?: "POINT" | "HOME";
      routePointId?: string;
      label?: string;
    },
    @Req() req: Request & { user?: AuthUser },
  ) {
    const errand = await this.errands.addErrand(req.user, date, body ?? {});
    return { errand };
  }

  @Delete(":id")
  async remove(
    @Param("id") id: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    return this.errands.removeErrand(req.user, id);
  }

  @Post(":id/complete")
  async complete(
    @Param("id") id: string,
    @Body()
    body: {
      completedAt?: string;
      gps?: {
        lat?: number;
        lng?: number;
        accuracyM?: number;
        clientRecordedAt?: string;
        permissionState?: string;
        locationProvider?: string;
      } | null;
    },
    @Req() req: Request & { user?: AuthUser },
  ) {
    const errand = await this.errands.completeErrand(req.user, id, body ?? {});
    return { errand };
  }

  @Post(":id/uncomplete")
  async uncomplete(
    @Param("id") id: string,
    @Req() req: Request & { user?: AuthUser },
  ) {
    const errand = await this.errands.uncompleteErrand(req.user, id);
    return { errand };
  }
}
