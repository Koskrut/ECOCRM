export const VISIT_COMPLETED_EVENT = "visit.completed";
export const SHIFT_ENDED_EVENT = "field.shift.ended";
export const FUEL_PROFILE_PRICE_CHANGED = "fuel.profile-price-changed";

export type FuelProfilePriceChangedEvent = {
  ownerId: string;
};

export type VisitCompletedEvent = {
  ownerId: string;
  /** Kyiv day the visit belongs to (startsAt, else completion). */
  dateStr: string;
  /** Completion day when it differs. Recalculate it, but do not create a new report. */
  previousDateStr?: string | null;
};

export type ShiftEndedEvent = {
  ownerId: string;
  dateStr: string;
};
