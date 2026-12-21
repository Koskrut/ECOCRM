import { Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { SettingsService } from "../../settings/settings.service";
import type { AnalyticsScope } from "../analytics-scope.service";
import { buildPaymentPeriodWhere } from "../utils/analytics-filter.builder";
import {
  kyivDayKey,
  previousPeriodOfSameLength,
  type ResolvedPeriod,
} from "../utils/analytics-date.util";
import {
  getBaseCurrency,
  paymentToBase,
  safeNum,
  toBaseCurrency,
} from "../utils/analytics-currency.util";
import { buildDebtAgingBuckets } from "../utils/analytics-debt-aging.util";
import {
  buildClientAdvanceOrderWhere,
  buildCompanyOnlyDebtOrderWhere,
  buildReceivablesDebtOrderWhere,
  buildSnapshotOverdueDebtOrderWhere,
} from "../../receivables/receivables-scope.util";
import { aggregateClientFinance, sumClientFinanceByContact } from "../../finance/client-finance";

export type FinanceKpi = {
  /** COMPLETED payments in period → base currency (same semantics as Overview/Sales collected). */
  collectedPayments: number;
  /** Count of COMPLETED payments in period. */
  paymentsCount: number;
  /** collectedPayments / paymentsCount (base currency). */
  avgPayment: number;
  /** Current operational debt snapshot in base currency. Not filtered by the selected period. */
  debtTotal: number;
  /** Current overdue debt snapshot (Kyiv due date). Not filtered by the selected period. */
  overdueDebt: number;
  /** Current overdue operational orders (Kyiv due date). Not filtered by the selected period. */
  overdueOrdersCount: number;
  /** Distinct clients with at least one current overdue operational order. */
  customersWithOverdueCount: number;
  /** Current PENDING payments on orders in scope. Not filtered by the selected period. */
  pendingPaymentsCount: number;
};

export type FinanceCharts = {
  /** Keyed by Kyiv calendar day of paidAt. */
  collectedPaymentsByDay: { date: string; amount: number; paymentCount: number }[];
  /** Overdue debt by Kyiv days past paymentDueDate, as of min(period end, now). */
  debtAgingBuckets: { label: string; amount: number; ordersCount: number }[];
  /** COMPLETED payments in period by sourceType (BANK / CASH). */
  paymentsBySourceType: { sourceType: string; count: number; amount: number }[];
};

export type FinanceTopDebtorRow = {
  clientId: string | null;
  /** Set when the debt sits on a company with no contact. */
  companyId: string | null;
  clientName: string | null;
  debtAmount: number;
  overdueAmount: number;
  orderCount: number;
};

export type FinanceOverdueOrderRow = {
  id: string;
  orderNumber: string;
  clientId: string | null;
  companyId: string | null;
  clientName: string | null;
  debtAmount: number;
  paymentDueDate: string | null;
};

export type FinancePayload = {
  kpi: FinanceKpi;
  charts: FinanceCharts;
  tables: {
    topDebtors: FinanceTopDebtorRow[];
    overdueOrders: FinanceOverdueOrderRow[];
  };
};

export type FinanceComparePayload = {
  kpi: Pick<FinanceKpi, "collectedPayments" | "paymentsCount" | "avgPayment">;
};

@Injectable()
export class AnalyticsFinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  async getFinance(
    period: ResolvedPeriod,
    scope: AnalyticsScope,
    opts?: { compare?: boolean },
  ): Promise<{
    period: ResolvedPeriod;
    currency: string;
    data: FinancePayload;
    compare?: FinanceComparePayload;
  }> {
    const rates = await this.settings.getExchangeRates();
    const currency = getBaseCurrency(rates);
    if (scope.emptyTeam) {
      const empty = this.emptyPayload();
      return {
        period,
        currency,
        data: empty,
        compare: opts?.compare
          ? {
              kpi: { collectedPayments: 0, paymentsCount: 0, avgPayment: 0 },
            }
          : undefined,
      };
    }
    const data = await this.compute(period, scope, rates);
    const result: {
      period: ResolvedPeriod;
      currency: string;
      data: FinancePayload;
      compare?: FinanceComparePayload;
    } = {
      period,
      currency,
      data,
    };
    if (opts?.compare) {
      const prev = await this.compute(
        previousPeriodOfSameLength(period.from, period.to),
        scope,
        rates,
      );
      result.compare = {
        kpi: {
          collectedPayments: prev.kpi.collectedPayments,
          paymentsCount: prev.kpi.paymentsCount,
          avgPayment: prev.kpi.avgPayment,
        },
      };
    }
    return result;
  }

  private emptyPayload(): FinancePayload {
    const z: FinanceKpi = {
      collectedPayments: 0,
      paymentsCount: 0,
      avgPayment: 0,
      debtTotal: 0,
      overdueDebt: 0,
      overdueOrdersCount: 0,
      customersWithOverdueCount: 0,
      pendingPaymentsCount: 0,
    };
    return {
      kpi: z,
      charts: {
        collectedPaymentsByDay: [],
        debtAgingBuckets: [],
        paymentsBySourceType: [],
      },
      tables: { topDebtors: [], overdueOrders: [] },
    };
  }

  private async compute(
    period: ResolvedPeriod,
    scope: AnalyticsScope,
    rates: Awaited<ReturnType<SettingsService["getExchangeRates"]>>,
  ): Promise<FinancePayload> {
    const now = new Date();
    const asOf = period.to < now ? period.to : now;
    const snapshotDebtWhere = buildReceivablesDebtOrderWhere(scope);
    const snapshotOverdueWhere = buildSnapshotOverdueDebtOrderWhere(scope, asOf);
    const companyDebtWhere = buildCompanyOnlyDebtOrderWhere(scope);
    const orderOwnerFilter: Prisma.OrderWhereInput = {};
    if (scope.orderScope.managerId) orderOwnerFilter.ownerId = scope.orderScope.managerId;
    else if (scope.orderScope.allowedOwnerIds !== undefined) {
      orderOwnerFilter.ownerId = { in: scope.orderScope.allowedOwnerIds };
    }
    const paymentWhere = buildPaymentPeriodWhere(period.from, period.to, orderOwnerFilter);

    // PERF: period payments loaded for aggregates + day/source breakdown — same pattern as overview collected series.
    const [
      paymentsRows,
      debtOrdersWithDue,
      advanceOrders,
      overdueOrdersRows,
      overdueOrdersCount,
      distinctOverdueClients,
      distinctOverdueCompanies,
      pendingPaymentsCount,
      companyDebtOrders,
    ] = await Promise.all([
      this.prisma.payment.findMany({
        where: paymentWhere,
        select: { paidAt: true, amount: true, currency: true, amountUsd: true, sourceType: true },
      }),
      this.prisma.order.findMany({
        where: snapshotDebtWhere,
        select: {
          id: true,
          debtAmount: true,
          creditAmount: true,
          paidAmount: true,
          currency: true,
          paymentDueDate: true,
          orderStage: true,
          legacySource: true,
          clientId: true,
          client: { select: { firstName: true, lastName: true } },
        },
      }),
      this.prisma.order.findMany({
        where: buildClientAdvanceOrderWhere(scope),
        select: {
          clientId: true,
          debtAmount: true,
          creditAmount: true,
          paidAmount: true,
          currency: true,
          paymentDueDate: true,
          orderStage: true,
          legacySource: true,
        },
      }),
      this.prisma.order.findMany({
        where: snapshotOverdueWhere,
        take: 50,
        orderBy: { paymentDueDate: "asc" },
        select: {
          id: true,
          orderNumber: true,
          debtAmount: true,
          currency: true,
          paymentDueDate: true,
          clientId: true,
          companyId: true,
          client: { select: { firstName: true, lastName: true } },
          company: { select: { name: true } },
        },
      }),
      this.prisma.order.count({ where: snapshotOverdueWhere }),
      this.prisma.order.findMany({
        where: { AND: [snapshotOverdueWhere, { clientId: { not: null } }] },
        distinct: ["clientId"],
        select: { clientId: true },
      }),
      this.prisma.order.findMany({
        where: { AND: [snapshotOverdueWhere, { clientId: null, companyId: { not: null } }] },
        distinct: ["companyId"],
        select: { companyId: true },
      }),
      this.prisma.payment.count({
        where: { status: "PENDING", order: orderOwnerFilter },
      }),
      this.prisma.order.findMany({
        where: companyDebtWhere,
        select: {
          companyId: true,
          debtAmount: true,
          creditAmount: true,
          paidAmount: true,
          currency: true,
          paymentDueDate: true,
          orderStage: true,
          legacySource: true,
          company: { select: { name: true } },
        },
      }),
    ]);

    const financeClientIds = [
      ...new Set(
        [...debtOrdersWithDue, ...advanceOrders]
          .map((o) => o.clientId)
          .filter((id): id is string => !!id),
      ),
    ];
    const balanceRows =
      financeClientIds.length > 0
        ? await this.prisma.clientBalance.findMany({
            where: { holderKind: "CONTACT", holderId: { in: financeClientIds } },
            select: { holderId: true, amount: true, currency: true },
          })
        : [];
    const clientFinance = sumClientFinanceByContact(
      [...debtOrdersWithDue, ...advanceOrders],
      balanceRows,
      rates,
      asOf,
    );

    let collectedPayments = 0;
    const byDay = new Map<string, { amount: number; paymentCount: number }>();
    const bySource = new Map<string, { amount: number; count: number }>();

    for (const p of paymentsRows) {
      const cur = (p.currency || "USD").trim().toUpperCase();
      const amount = paymentToBase(p.amountUsd, p.amount, cur, rates);
      collectedPayments += amount;
      const date = kyivDayKey(p.paidAt);
      const prevD = byDay.get(date) ?? { amount: 0, paymentCount: 0 };
      prevD.amount += amount;
      prevD.paymentCount += 1;
      byDay.set(date, prevD);
      const st = p.sourceType;
      const prevS = bySource.get(st) ?? { amount: 0, count: 0 };
      prevS.amount += amount;
      prevS.count += 1;
      bySource.set(st, prevS);
    }

    const paymentsCount = paymentsRows.length;
    const collectedPaymentsByDay = Array.from(byDay.entries())
      .map(([date, v]) => ({ date, amount: v.amount, paymentCount: v.paymentCount }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const paymentsBySourceType = Array.from(bySource.entries())
      .map(([sourceType, v]) => ({ sourceType, count: v.count, amount: v.amount }))
      .sort((a, b) => b.amount - a.amount);

    const companyById = new Map<string, typeof companyDebtOrders>();
    for (const order of companyDebtOrders) {
      if (!order.companyId) continue;
      const list = companyById.get(order.companyId) ?? [];
      list.push(order);
      companyById.set(order.companyId, list);
    }
    let companyDebtTotal = 0;
    let companyOverdueTotal = 0;
    const companyDebtorRows: FinanceTopDebtorRow[] = [];
    for (const [companyId, list] of companyById) {
      const snap = aggregateClientFinance(list, [], rates, asOf);
      companyDebtTotal += snap.netDebt;
      companyOverdueTotal += snap.overdue;
      if (snap.netDebt > 0 || snap.overdue > 0) {
        companyDebtorRows.push({
          clientId: null,
          companyId,
          clientName: list[0]?.company?.name ?? null,
          debtAmount: snap.netDebt,
          overdueAmount: snap.overdue,
          orderCount: snap.ordersWithDebtCount,
        });
      }
    }
    const roundMoney = (n: number) => Math.round(n * 100) / 100;
    const debtTotal = roundMoney(clientFinance.debtTotal + companyDebtTotal);
    const overdueDebt = roundMoney(clientFinance.overdueTotal + companyOverdueTotal);

    const debtAgingBuckets = buildDebtAgingBuckets(
      [...debtOrdersWithDue, ...companyDebtOrders].map((o) => ({
        amount: toBaseCurrency(safeNum(o.debtAmount), o.currency, rates),
        paymentDueDate: o.paymentDueDate,
      })),
      asOf,
    );

    const clientNames = new Map<string, string | null>();
    for (const o of debtOrdersWithDue) {
      if (!o.clientId || clientNames.has(o.clientId)) continue;
      clientNames.set(
        o.clientId,
        o.client ? [o.client.firstName, o.client.lastName].filter(Boolean).join(" ") : null,
      );
    }
    const topDebtors: FinanceTopDebtorRow[] = [
      ...[...clientFinance.byClient.entries()]
        .filter(([, snap]) => snap.netDebt > 0 || snap.overdue > 0)
        .map(([clientId, snap]) => ({
          clientId,
          companyId: null,
          clientName: clientNames.get(clientId) ?? null,
          debtAmount: snap.netDebt,
          overdueAmount: snap.overdue,
          orderCount: snap.ordersWithDebtCount,
        })),
      ...companyDebtorRows,
    ].sort((a, b) => b.debtAmount - a.debtAmount || b.overdueAmount - a.overdueAmount);

    const overdueOrders: FinanceOverdueOrderRow[] = overdueOrdersRows.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      clientId: o.clientId,
      companyId: o.companyId,
      clientName:
        (o.client ? [o.client.firstName, o.client.lastName].filter(Boolean).join(" ") : null) ||
        o.company?.name ||
        null,
      debtAmount: toBaseCurrency(safeNum(o.debtAmount), o.currency, rates),
      paymentDueDate: o.paymentDueDate?.toISOString() ?? null,
    }));

    const customersWithOverdueCount =
      distinctOverdueClients.length + distinctOverdueCompanies.length;

    const kpi: FinanceKpi = {
      collectedPayments,
      paymentsCount,
      avgPayment: paymentsCount > 0 ? collectedPayments / paymentsCount : 0,
      debtTotal,
      overdueDebt,
      overdueOrdersCount,
      customersWithOverdueCount,
      pendingPaymentsCount,
    };

    return {
      kpi,
      charts: {
        collectedPaymentsByDay,
        debtAgingBuckets,
        paymentsBySourceType,
      },
      tables: { topDebtors, overdueOrders },
    };
  }
}
