import { Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { SettingsService, type ExchangeRates } from "../../settings/settings.service";
import type { AnalyticsScope } from "../analytics-scope.service";
import {
  buildLeadPeriodWhere,
  buildPaymentPeriodWhere,
  buildPeriodOrderWhere,
  buildPeriodPipelineOrderWhere,
} from "../utils/analytics-filter.builder";
import { buildTaskOverdueWhere } from "../../tasks/tasks-attention.util";
import {
  buildStuckOrdersBaseWhere,
  filterStuckOrders,
  STUCK_ORDERS_CANDIDATE_CAP,
} from "../../orders/orders-attention.util";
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
import {
  buildClientAdvanceOrderWhere,
  buildCompanyOnlyDebtOrderWhere,
  buildReceivablesDebtOrderWhere,
  buildSnapshotOverdueDebtOrderWhere,
} from "../../receivables/receivables-scope.util";
import { aggregateClientFinance, sumClientFinanceByContact } from "../../finance/client-finance";

export type OverviewCharts = {
  bookedRevenueByDay: { date: string; amount: number; ordersCount: number }[];
  collectedPaymentsByDay: { date: string; amount: number; paymentCount: number }[];
  ordersByStage: { stage: string; count: number }[];
};

export type OverviewPayload = {
  kpi: {
    bookedRevenue: number;
    collectedPayments: number;
    ordersCount: number;
    avgCheck: number;
    debtTotal: number;
    overdueDebt: number;
    /** WON / leads created in period (%). Proxy only — not order conversion; UI label: WON share (proxy). */
    leadConversionProxy: number;
    leadsCreatedCount: number;
  };
  charts: OverviewCharts;
  attention: {
    crm: {
      overdueTasksCount: number;
      stuckOrdersCount: number;
      leadsWithoutTouchCount: number;
    };
    finance: { overdueOrdersCount: number; overdueDebtAmount: number };
  };
};

@Injectable()
export class AnalyticsOverviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * `compare` returns **only** `kpi` for the previous window (`previousPeriodOfSameLength`), same scope.
   * Charts and the `attention` block are omitted from `compare` (UI does not show prior-period deltas there).
   */
  async getOverview(
    period: ResolvedPeriod,
    scope: AnalyticsScope,
    opts?: { compare?: boolean },
  ): Promise<{
    period: ResolvedPeriod;
    currency: string;
    data: OverviewPayload;
    compare?: { kpi: OverviewPayload["kpi"] };
  }> {
    if (scope.emptyTeam) {
      const rates = await this.settings.getExchangeRates();
      const empty = this.emptyPayload();
      return {
        period,
        currency: getBaseCurrency(rates),
        data: empty,
        compare: opts?.compare ? { kpi: empty.kpi } : undefined,
      };
    }
    const rates = await this.settings.getExchangeRates();
    const data = await this.computePayload(period, scope, rates);
    const result: {
      period: ResolvedPeriod;
      currency: string;
      data: OverviewPayload;
      compare?: { kpi: OverviewPayload["kpi"] };
    } = {
      period,
      currency: getBaseCurrency(rates),
      data,
    };
    if (opts?.compare) {
      const prev = await this.computePayload(
        previousPeriodOfSameLength(period.from, period.to),
        scope,
        rates,
      );
      result.compare = { kpi: prev.kpi };
    }
    return result;
  }

  private emptyPayload(): OverviewPayload {
    const emptyCharts: OverviewCharts = {
      bookedRevenueByDay: [],
      collectedPaymentsByDay: [],
      ordersByStage: [],
    };
    return {
      kpi: {
        bookedRevenue: 0,
        collectedPayments: 0,
        ordersCount: 0,
        avgCheck: 0,
        debtTotal: 0,
        overdueDebt: 0,
        leadConversionProxy: 0,
        leadsCreatedCount: 0,
      },
      charts: emptyCharts,
      attention: {
        crm: { overdueTasksCount: 0, stuckOrdersCount: 0, leadsWithoutTouchCount: 0 },
        finance: { overdueOrdersCount: 0, overdueDebtAmount: 0 },
      },
    };
  }

  private async computePayload(
    period: ResolvedPeriod,
    scope: AnalyticsScope,
    rates: ExchangeRates,
  ): Promise<OverviewPayload> {
    const orderWhere = buildPeriodOrderWhere(period.from, period.to, scope.orderScope);
    const pipelineOrderWhere = buildPeriodPipelineOrderWhere(
      period.from,
      period.to,
      scope.orderScope,
    );
    const now = new Date();
    const asOf = period.to < now ? period.to : now;
    const snapshotDebtWhere = buildReceivablesDebtOrderWhere(scope);
    const overduePaymentsWhere = buildSnapshotOverdueDebtOrderWhere(scope, asOf);
    const overdueTaskWhere = buildTaskOverdueWhere({
      managerId: scope.orderScope.managerId,
      allowedAssigneeIds: scope.allowedAssigneeIds,
    });

    const orderOwnerPrismaWhere: Prisma.OrderWhereInput = {};
    if (scope.orderScope.managerId) orderOwnerPrismaWhere.ownerId = scope.orderScope.managerId;
    else if (scope.orderScope.allowedOwnerIds !== undefined) {
      orderOwnerPrismaWhere.ownerId = { in: scope.orderScope.allowedOwnerIds };
    }

    const paymentWhere = buildPaymentPeriodWhere(period.from, period.to, orderOwnerPrismaWhere);
    const leadWhere = buildLeadPeriodWhere(period.from, period.to, {
      actor: scope.orderScope.actor,
      allowedOwnerIds: scope.orderScope.allowedOwnerIds,
      managerId: scope.orderScope.managerId,
    });

    // PERF: loads all matching orders/payments in-window for aggregates + day charts. If this becomes hot,
    // consider SQL GROUP BY day / materialized rollups (not done here).
    const [
      ordersForRevenue,
      ordersCount,
      paymentsRows,
      ordersByStageRows,
      debtOrders,
      advanceOrders,
      overdueDebtOrders,
      leadsTotal,
      leadsWon,
      overdueTasksCount,
      stuckCount,
      leadsNoTouchCount,
      overdueOrdersCount,
      companyDebtOrders,
    ] = await Promise.all([
      this.prisma.order.findMany({
        where: orderWhere,
        select: {
          createdAt: true,
          totalAmount: true,
          returnAdjustmentAmount: true,
          currency: true,
        },
      }),
      this.prisma.order.count({ where: orderWhere }),
      this.prisma.payment.findMany({
        where: paymentWhere,
        select: { paidAt: true, amount: true, currency: true, amountUsd: true },
      }),
      this.prisma.order.groupBy({
        by: ["orderStage"],
        where: pipelineOrderWhere,
        _count: { id: true },
      }),
      this.prisma.order.findMany({
        where: snapshotDebtWhere,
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
        where: overduePaymentsWhere,
        select: { debtAmount: true, currency: true },
      }),
      this.prisma.lead.count({ where: leadWhere }),
      this.prisma.lead.count({ where: { ...leadWhere, status: "WON" } }),
      this.prisma.task.count({ where: overdueTaskWhere }),
      this.countStuckOrders(scope, period),
      this.countLeadsWithoutTouch(scope, period),
      this.prisma.order.count({ where: overduePaymentsWhere }),
      this.prisma.order.findMany({
        where: buildCompanyOnlyDebtOrderWhere(scope),
        select: {
          companyId: true,
          debtAmount: true,
          creditAmount: true,
          paidAmount: true,
          currency: true,
          paymentDueDate: true,
          orderStage: true,
          legacySource: true,
        },
      }),
    ]);

    let bookedRevenue = 0;
    const byOrderCurrency: Record<string, number> = {};
    for (const o of ordersForRevenue) {
      const cur = (o.currency || "USD").trim().toUpperCase();
      byOrderCurrency[cur] = (byOrderCurrency[cur] ?? 0) + 1;
      bookedRevenue += toBaseCurrency(
        Math.max(0, safeNum(o.totalAmount) - safeNum(o.returnAdjustmentAmount)),
        cur,
        rates,
      );
    }

    let collectedPayments = 0;
    const byPaymentCurrency: Record<string, number> = {};
    for (const p of paymentsRows) {
      const cur = (p.currency || "USD").trim().toUpperCase();
      byPaymentCurrency[cur] = (byPaymentCurrency[cur] ?? 0) + 1;
      collectedPayments += paymentToBase(p.amountUsd, p.amount, cur, rates);
    }

    const financeClientIds = [
      ...new Set(
        [...debtOrders, ...advanceOrders].map((o) => o.clientId).filter((id): id is string => !!id),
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
      [...debtOrders, ...advanceOrders],
      balanceRows,
      rates,
      asOf,
    );
    const companyById = new Map<string, typeof companyDebtOrders>();
    for (const order of companyDebtOrders) {
      if (!order.companyId) continue;
      const list = companyById.get(order.companyId) ?? [];
      list.push(order);
      companyById.set(order.companyId, list);
    }
    let companyDebtTotal = 0;
    let companyOverdueTotal = 0;
    for (const list of companyById.values()) {
      const snap = aggregateClientFinance(list, [], rates, asOf);
      companyDebtTotal += snap.netDebt;
      companyOverdueTotal += snap.overdue;
    }
    const roundMoney = (n: number) => Math.round(n * 100) / 100;
    const debtTotal = roundMoney(clientFinance.debtTotal + companyDebtTotal);
    const overdueDebt = roundMoney(clientFinance.overdueTotal + companyOverdueTotal);
    let overdueDebtAmount = 0;
    for (const o of overdueDebtOrders) {
      overdueDebtAmount += toBaseCurrency(safeNum(o.debtAmount), o.currency, rates);
    }

    const charts: OverviewCharts = {
      bookedRevenueByDay: this.buildBookedRevenueByDay(ordersForRevenue, rates),
      collectedPaymentsByDay: this.buildCollectedPaymentsByDay(paymentsRows, rates),
      ordersByStage: ordersByStageRows
        .map((r) => ({
          stage: r.orderStage ?? "UNKNOWN",
          count: r._count.id,
        }))
        .sort((a, b) => b.count - a.count),
    };

    return {
      kpi: {
        bookedRevenue,
        collectedPayments,
        ordersCount,
        avgCheck: ordersCount > 0 ? bookedRevenue / ordersCount : 0,
        debtTotal,
        overdueDebt,
        leadConversionProxy: leadsTotal > 0 ? Math.round((leadsWon / leadsTotal) * 10000) / 100 : 0,
        leadsCreatedCount: leadsTotal,
      },
      charts,
      attention: {
        crm: {
          overdueTasksCount,
          stuckOrdersCount: stuckCount,
          leadsWithoutTouchCount: leadsNoTouchCount,
        },
        finance: {
          overdueOrdersCount,
          overdueDebtAmount,
        },
      },
    };
  }

  private buildBookedRevenueByDay(
    orders: Array<{
      createdAt: Date;
      totalAmount: number;
      returnAdjustmentAmount: number;
      currency: string;
    }>,
    rates: ExchangeRates,
  ): OverviewCharts["bookedRevenueByDay"] {
    const byDay = new Map<string, { amount: number; ordersCount: number }>();
    for (const o of orders) {
      const date = kyivDayKey(o.createdAt);
      const cur = (o.currency || "USD").trim().toUpperCase();
      const amount = toBaseCurrency(
        Math.max(0, safeNum(o.totalAmount) - safeNum(o.returnAdjustmentAmount)),
        cur,
        rates,
      );
      const prev = byDay.get(date) ?? { amount: 0, ordersCount: 0 };
      prev.amount += amount;
      prev.ordersCount += 1;
      byDay.set(date, prev);
    }
    return Array.from(byDay.entries())
      .map(([date, v]) => ({ date, amount: v.amount, ordersCount: v.ordersCount }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  private buildCollectedPaymentsByDay(
    payments: Array<{
      paidAt: Date | null;
      amount: unknown;
      currency: string;
      amountUsd: unknown;
    }>,
    rates: ExchangeRates,
  ): OverviewCharts["collectedPaymentsByDay"] {
    const byDay = new Map<string, { amount: number; paymentCount: number }>();
    for (const p of payments) {
      if (!p.paidAt) continue;
      const date = kyivDayKey(p.paidAt);
      const cur = (p.currency || "USD").trim().toUpperCase();
      const amount = paymentToBase(p.amountUsd, p.amount, cur, rates);
      const prev = byDay.get(date) ?? { amount: 0, paymentCount: 0 };
      prev.amount += amount;
      prev.paymentCount += 1;
      byDay.set(date, prev);
    }
    return Array.from(byDay.entries())
      .map(([date, v]) => ({ date, amount: v.amount, paymentCount: v.paymentCount }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  private async countStuckOrders(scope: AnalyticsScope, period: ResolvedPeriod): Promise<number> {
    const where = buildStuckOrdersBaseWhere(period, {
      managerId: scope.orderScope.managerId,
      allowedOwnerIds: scope.orderScope.allowedOwnerIds,
    });
    const orders = await this.prisma.order.findMany({
      where,
      take: STUCK_ORDERS_CANDIDATE_CAP,
      select: {
        id: true,
        updatedAt: true,
        statusHistory: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { createdAt: true },
        },
      },
    });
    return filterStuckOrders(orders, period.to).length;
  }

  private async countLeadsWithoutTouch(
    scope: AnalyticsScope,
    period: ResolvedPeriod,
  ): Promise<number> {
    const asOf = period.to;
    const cutoffNew = new Date(asOf);
    cutoffNew.setDate(cutoffNew.getDate() - 3);
    const cutoffIp = new Date(asOf);
    cutoffIp.setDate(cutoffIp.getDate() - 7);
    const newUpper = period.to < cutoffNew ? period.to : cutoffNew;
    const ipUpper = period.to < cutoffIp ? period.to : cutoffIp;

    const ownerFilter: Prisma.LeadWhereInput = {};
    if (scope.orderScope.managerId) ownerFilter.ownerId = scope.orderScope.managerId;
    else if (scope.orderScope.allowedOwnerIds && scope.orderScope.allowedOwnerIds.length > 0) {
      ownerFilter.OR = [{ ownerId: { in: scope.orderScope.allowedOwnerIds } }, { ownerId: null }];
    }

    const [newLeads, ipLeads] = await Promise.all([
      this.prisma.lead.count({
        where: {
          ...ownerFilter,
          status: "NEW",
          createdAt: { gte: period.from, lte: newUpper },
          NOT: { activities: { some: { createdAt: { gte: cutoffNew } } } },
        },
      }),
      this.prisma.lead.count({
        where: {
          ...ownerFilter,
          status: "IN_PROGRESS",
          createdAt: { gte: period.from, lte: ipUpper },
          NOT: { activities: { some: { createdAt: { gte: cutoffIp } } } },
        },
      }),
    ]);
    return newLeads + ipLeads;
  }
}
