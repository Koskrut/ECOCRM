import { Prisma } from "@prisma/client";

/** Pure estimate for compensation ₴ (not receipt totals). */
export function estimateFuelFromKm(
  compensationKm: number | null | undefined,
  profile: {
    fuelLitersPer100km: number;
    fuelPricePerLiter: Prisma.Decimal | number | string | null | undefined;
  },
): { litersEstimated: number | null; amountEstimated: Prisma.Decimal | null } {
  if (compensationKm == null || !Number.isFinite(compensationKm)) {
    return { litersEstimated: null, amountEstimated: null };
  }
  const liters = (compensationKm * profile.fuelLitersPer100km) / 100;
  if (!Number.isFinite(liters)) {
    return { litersEstimated: null, amountEstimated: null };
  }
  const litersRounded = Math.round(liters * 1000) / 1000;
  const rawPrice = profile.fuelPricePerLiter;
  if (rawPrice == null || rawPrice === "") {
    return { litersEstimated: litersRounded, amountEstimated: null };
  }
  const priceNum =
    typeof rawPrice === "number" ? rawPrice : Number(String(rawPrice));
  if (!Number.isFinite(priceNum) || priceNum <= 0) {
    return { litersEstimated: litersRounded, amountEstimated: null };
  }
  const amount = new Prisma.Decimal(litersRounded).mul(priceNum);
  return { litersEstimated: litersRounded, amountEstimated: amount };
}

export type FuelReceiptPrice = {
  dateYmd: string;
  amount: number;
  liters: number;
  createdAt?: Date | string | null;
  id?: string;
};

export type FuelDayPrice = {
  pricePerLiter: number | null;
  source: "receipt" | "profile" | "none";
  receiptDate: string | null;
};

/** Receipt price is this receipt's amount / liters. Not a monthly average. */
export function receiptPricePerLiter(amount: number, liters: number): number | null {
  if (!Number.isFinite(amount) || !Number.isFinite(liters) || liters <= 0 || amount <= 0) {
    return null;
  }
  return amount / liters;
}

export function asFuelPricePerLiter(
  raw: Prisma.Decimal | number | string | null | undefined,
): number | null {
  if (raw == null || raw === "") return null;
  const price = typeof raw === "number" ? raw : Number(String(raw));
  if (!Number.isFinite(price) || price <= 0) return null;
  return price;
}

function receiptInstant(value: Date | string | null | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" && value) {
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

/**
 * Price for a Kyiv day: the latest receipt on that date or earlier.
 * It holds until the day before the next receipt. No such receipt → profile price.
 */
export function selectFuelDayPrice(
  dayYmd: string,
  receipts: readonly FuelReceiptPrice[],
  profilePrice: number | null,
): FuelDayPrice {
  const eligible = receipts
    .map((receipt) => ({
      ...receipt,
      price: receiptPricePerLiter(receipt.amount, receipt.liters),
    }))
    .filter(
      (receipt) =>
        receipt.price != null &&
        receipt.dateYmd <= dayYmd &&
        /^\d{4}-\d{2}-\d{2}$/.test(receipt.dateYmd),
    );
  eligible.sort((a, b) => {
    if (a.dateYmd !== b.dateYmd) return a.dateYmd < b.dateYmd ? 1 : -1;
    const created = receiptInstant(b.createdAt) - receiptInstant(a.createdAt);
    if (created !== 0) return created;
    return (b.id ?? "").localeCompare(a.id ?? "");
  });
  const latest = eligible[0];
  if (latest?.price != null) {
    return { pricePerLiter: latest.price, source: "receipt", receiptDate: latest.dateYmd };
  }
  const fallback = asFuelPricePerLiter(profilePrice);
  if (fallback != null) {
    return { pricePerLiter: fallback, source: "profile", receiptDate: null };
  }
  return { pricePerLiter: null, source: "none", receiptDate: null };
}

/** Report-only figure. Does not replace the price of a day. */
export function litersWeightedFuelPrice(
  receipts: readonly { amount: number; liters: number }[],
): number | null {
  let liters = 0;
  let amount = 0;
  for (const receipt of receipts) {
    if (receiptPricePerLiter(receipt.amount, receipt.liters) == null) continue;
    liters += receipt.liters;
    amount += receipt.amount;
  }
  if (liters <= 0) return null;
  return amount / liters;
}

export function fuelPriceChanged(
  stored: { fuelPricePerLiter?: number | null; fuelPriceSource?: string | null } | null | undefined,
  next: FuelDayPrice,
): boolean {
  if (!stored?.fuelPriceSource) return true;
  if (stored.fuelPriceSource !== next.source) return true;
  const previous = stored.fuelPricePerLiter ?? null;
  const upcoming = next.pricePerLiter;
  if (previous == null && upcoming == null) return false;
  if (previous == null || upcoming == null) return true;
  return Math.abs(previous - upcoming) > 0.0001;
}
