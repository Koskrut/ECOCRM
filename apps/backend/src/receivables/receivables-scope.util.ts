import type { OrderStage, Prisma, ReceivablesReconcileStatus } from "@prisma/client";
import type { AnalyticsScope } from "../analytics/analytics-scope.service";
import { financialOverdueWhere } from "../orders/order-status-sync.mapper";
import {
  CLOSED_CASH_ORDER_STAGES,
  PRE_SHIP_PAYMENT_STAGES,
  RECEIVABLES_DEBT_ORDER_STAGES,
} from "./receivables.constants";

export const RECEIVABLES_EXCLUDED_LEGACY_SOURCES = ["bitrix"] as const;

/** CRM operational debt: exclude Bitrix legacy imports from reconciliation. */
export function excludeBitrixLegacyWhere(): Prisma.OrderWhereInput {
  return {
    OR: [{ legacySource: null }, { legacySource: { not: "bitrix" } }],
  };
}

/** Canonical operational receivables stages + non-legacy filter (shared across UI surfaces). */
export function buildOperationalDebtOrderWhere(
  extra?: Prisma.OrderWhereInput,
): Prisma.OrderWhereInput {
  const parts: Prisma.OrderWhereInput[] = [
    { orderStage: { in: [...RECEIVABLES_DEBT_ORDER_STAGES] } },
    excludeBitrixLegacyWhere(),
  ];
  if (extra) parts.push(extra);
  return { AND: parts };
}

export function isOperationalDebtOrder(order: {
  orderStage?: OrderStage | null;
  legacySource?: string | null;
}): boolean {
  if (order.legacySource === "bitrix") return false;
  return (
    order.orderStage != null &&
    RECEIVABLES_DEBT_ORDER_STAGES.includes(order.orderStage)
  );
}

/** New, awaiting payment, awaiting stock, confirmed. Not a receivable yet. */
export function isPreShipPaymentOrder(order: {
  orderStage?: OrderStage | null;
  legacySource?: string | null;
}): boolean {
  if (order.legacySource === "bitrix") return false;
  return (
    order.orderStage != null &&
    PRE_SHIP_PAYMENT_STAGES.includes(order.orderStage)
  );
}

/** Early-stage orders that already have money. Their unpaid remainder stays out of debt. */
export function buildPreShipPaidOrderWhere(
  scope?: AnalyticsScope | null,
  extra?: Prisma.OrderWhereInput,
): Prisma.OrderWhereInput {
  const filter: Prisma.OrderWhereInput = {
    OR: [{ paidAmount: { gt: 0 } }, { creditAmount: { gt: 0 } }],
    clientId: { not: null },
    ...extra,
  };
  if (scope) applyOrderOwnerScope(filter, scope);
  return {
    AND: [
      { orderStage: { in: [...PRE_SHIP_PAYMENT_STAGES] } },
      excludeBitrixLegacyWhere(),
      filter,
    ],
  };
}

/** Canceled / refused orders that still hold client cash. */
export function buildClosedCashOrderWhere(
  scope?: AnalyticsScope | null,
  extra?: Prisma.OrderWhereInput,
): Prisma.OrderWhereInput {
  const filter: Prisma.OrderWhereInput = {
    OR: [{ paidAmount: { gt: 0 } }, { creditAmount: { gt: 0 } }],
    clientId: { not: null },
    ...extra,
  };
  if (scope) applyOrderOwnerScope(filter, scope);
  return {
    AND: [
      { orderStage: { in: [...CLOSED_CASH_ORDER_STAGES] } },
      excludeBitrixLegacyWhere(),
      filter,
    ],
  };
}

/** Pre-ship payments plus canceled/refused cash — all non-receivable client money on orders. */
export function buildClientAdvanceOrderWhere(
  scope?: AnalyticsScope | null,
  extra?: Prisma.OrderWhereInput,
): Prisma.OrderWhereInput {
  const filter: Prisma.OrderWhereInput = {
    OR: [{ paidAmount: { gt: 0 } }, { creditAmount: { gt: 0 } }],
    clientId: { not: null },
    ...extra,
  };
  if (scope) applyOrderOwnerScope(filter, scope);
  return {
    AND: [
      {
        orderStage: {
          in: [...PRE_SHIP_PAYMENT_STAGES, ...CLOSED_CASH_ORDER_STAGES],
        },
      },
      excludeBitrixLegacyWhere(),
      filter,
    ],
  };
}

function applyOrderOwnerScope(extra: Prisma.OrderWhereInput, scope: AnalyticsScope): void {
  if (scope.orderScope.managerId) {
    extra.ownerId = scope.orderScope.managerId;
  } else if (scope.orderScope.allowedOwnerIds !== undefined) {
    extra.ownerId = { in: scope.orderScope.allowedOwnerIds };
  }
}

function buildReceivablesDebtOrderBase(scope: AnalyticsScope): Prisma.OrderWhereInput {
  const extra: Prisma.OrderWhereInput = {
    OR: [{ debtAmount: { gt: 0 } }, { creditAmount: { gt: 0 } }],
    clientId: { not: null },
  };
  applyOrderOwnerScope(extra, scope);
  return buildOperationalDebtOrderWhere(extra);
}

export function buildReceivablesDebtOrderWhere(scope: AnalyticsScope): Prisma.OrderWhereInput {
  return buildReceivablesDebtOrderBase(scope);
}

/** Operational debt on a company that has no contact. Contact wallets do not apply. */
export function buildCompanyOnlyDebtOrderWhere(scope: AnalyticsScope): Prisma.OrderWhereInput {
  const extra: Prisma.OrderWhereInput = {
    OR: [{ debtAmount: { gt: 0 } }, { creditAmount: { gt: 0 } }],
    clientId: null,
    companyId: { not: null },
  };
  applyOrderOwnerScope(extra, scope);
  return buildOperationalDebtOrderWhere(extra);
}

/** Operational orders that still have debt. Credit-only orders are excluded. */
export function buildReceivablesPositiveDebtOrderWhere(scope: AnalyticsScope): Prisma.OrderWhereInput {
  const extra: Prisma.OrderWhereInput = {
    debtAmount: { gt: 0 },
    clientId: { not: null },
  };
  applyOrderOwnerScope(extra, scope);
  return buildOperationalDebtOrderWhere(extra);
}

/**
 * Bitrix imports are excluded from operational debt. This filter must not reuse
 * that exclusion, or the legacy total is always empty.
 */
export function buildBitrixLegacyDebtOrderWhere(scope: AnalyticsScope): Prisma.OrderWhereInput {
  const extra: Prisma.OrderWhereInput = {
    debtAmount: { gt: 0 },
    clientId: { not: null },
    legacySource: "bitrix",
  };
  applyOrderOwnerScope(extra, scope);
  return {
    AND: [
      {
        OR: [
          { orderStage: { in: [...RECEIVABLES_DEBT_ORDER_STAGES] } },
          { orderStage: null },
        ],
      },
      extra,
    ],
  };
}

export function buildReceivablesContactWhere(scope: AnalyticsScope): Prisma.ContactWhereInput {
  if (scope.orderScope.managerId) {
    return { ownerId: scope.orderScope.managerId };
  }
  if (scope.orderScope.allowedOwnerIds !== undefined) {
    return { ownerId: { in: scope.orderScope.allowedOwnerIds } };
  }
  return {};
}

export function computeReconcileStatus(
  amount1C: number,
  amountCRM: number,
  contactId: string | null,
  has1C: boolean,
  tolerance: number,
): ReceivablesReconcileStatus {
  if (!has1C && amountCRM > tolerance) return "ONLY_CRM";
  if (has1C && !contactId) return "ONLY_1C";
  const delta = amount1C - amountCRM;
  if (Math.abs(delta) <= tolerance) return "ALIGNED";
  if (delta > tolerance) return "DELTA_1C_MORE";
  return "DELTA_CRM_MORE";
}

export function isReceivablesDeltaStatus(status: ReceivablesReconcileStatus): boolean {
  return status !== "ALIGNED";
}

export function buildOverdueDebtOrderWhere(
  scope: AnalyticsScope,
  now = new Date(),
): Prisma.OrderWhereInput {
  return {
    AND: [buildReceivablesDebtOrderWhere(scope), financialOverdueWhere(now)],
  };
}

/** Contact debt and company-only debt that is overdue as of `now`. */
export function buildSnapshotOverdueDebtOrderWhere(
  scope: AnalyticsScope,
  now = new Date(),
): Prisma.OrderWhereInput {
  return {
    OR: [
      { AND: [buildOverdueDebtOrderWhere(scope, now), { debtAmount: { gt: 0 } }] },
      {
        AND: [buildCompanyOnlyDebtOrderWhere(scope), financialOverdueWhere(now)],
      },
    ],
  };
}

export function buildBitrixLegacyOverdueDebtOrderWhere(scope: AnalyticsScope): Prisma.OrderWhereInput {
  return {
    AND: [buildBitrixLegacyDebtOrderWhere(scope), financialOverdueWhere()],
  };
}
