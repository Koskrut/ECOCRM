import { Injectable, Logger } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";
import {
  ERRAND_COMPLETED_EVENT,
  FUEL_PROFILE_PRICE_CHANGED,
  SHIFT_ENDED_EVENT,
  VISIT_COMPLETED_EVENT,
  type ErrandCompletedEvent,
  type FuelProfilePriceChangedEvent,
  type ShiftEndedEvent,
  type VisitCompletedEvent,
} from "./field.events";
import { FieldFuelService } from "./field-fuel.service";

@Injectable()
export class FieldFuelListener {
  private readonly logger = new Logger(FieldFuelListener.name);

  constructor(private readonly fuel: FieldFuelService) {}

  @OnEvent(VISIT_COMPLETED_EVENT, { async: true })
  async onVisitCompleted(payload: VisitCompletedEvent) {
    const dates = [payload.dateStr];
    if (payload.previousDateStr && payload.previousDateStr !== payload.dateStr) {
      dates.push(payload.previousDateStr);
    }
    try {
      for (const dateStr of dates) {
        await this.fuel.recalculateForOwner(payload.ownerId, dateStr, {
          createIfMissing: dateStr === payload.dateStr,
        });
      }
    } catch (err) {
      this.logger.warn(
        `Fuel recalc failed for ${payload.ownerId} ${payload.dateStr}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  @OnEvent(ERRAND_COMPLETED_EVENT, { async: true })
  async onErrandCompleted(payload: ErrandCompletedEvent) {
    try {
      await this.fuel.recalculateForOwner(payload.ownerId, payload.dateStr, {
        createIfMissing: true,
      });
    } catch (err) {
      this.logger.warn(
        `Fuel recalc after errand failed for ${payload.ownerId} ${payload.dateStr}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  @OnEvent(FUEL_PROFILE_PRICE_CHANGED, { async: true })
  async onProfilePriceChanged(payload: FuelProfilePriceChangedEvent) {
    try {
      await this.fuel.refreshEditablePricesFromProfile(payload.ownerId);
    } catch (err) {
      this.logger.warn(
        `Fuel price refresh after profile change failed for ${payload.ownerId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  @OnEvent(SHIFT_ENDED_EVENT, { async: true })
  async onShiftEnded(payload: ShiftEndedEvent) {
    try {
      await this.fuel.recalculateForOwner(payload.ownerId, payload.dateStr);
    } catch (err) {
      this.logger.warn(
        `Fuel recalc after shift end failed for ${payload.ownerId} ${payload.dateStr}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
