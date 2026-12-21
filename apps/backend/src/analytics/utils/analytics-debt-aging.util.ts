import { kyivDaysPastDue } from "../../orders/order-status-sync.mapper";

export const DEBT_AGING_BUCKET_LABELS = ["1-7", "8-14", "15-30", "31-60", "61+"] as const;

export type DebtAgingBucket = { label: string; amount: number; ordersCount: number };

function bucketIndex(daysPastDue: number): number {
  if (daysPastDue <= 7) return 0;
  if (daysPastDue <= 14) return 1;
  if (daysPastDue <= 30) return 2;
  if (daysPastDue <= 60) return 3;
  return 4;
}

/**
 * Overdue debt by Kyiv calendar days past paymentDueDate as of `asOf`.
 * An order due on `asOf` itself is not overdue yet; the first bucket starts the next day.
 * `amount` must already be in the base currency.
 */
export function buildDebtAgingBuckets(
  orders: Iterable<{ amount: number; paymentDueDate: Date | null }>,
  asOf: Date,
): DebtAgingBucket[] {
  const buckets: DebtAgingBucket[] = DEBT_AGING_BUCKET_LABELS.map((label) => ({
    label,
    amount: 0,
    ordersCount: 0,
  }));
  for (const o of orders) {
    if (!o.paymentDueDate || !(o.amount > 0)) continue;
    const days = kyivDaysPastDue(o.paymentDueDate, asOf);
    if (days < 1) continue;
    const b = buckets[bucketIndex(days)]!;
    b.amount += o.amount;
    b.ordersCount += 1;
  }
  return buckets.map((b) => ({ ...b, amount: Math.round(b.amount * 100) / 100 }));
}
