"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import {
  AnalyticsErrorPanel,
  AnalyticsFiltersBar,
  AnalyticsOverviewSkeleton,
  KpiDeltaCard,
  SimpleTable,
  formatMoneyBase,
  formatMoneyBaseFine,
  formatNumber,
  useAnalyticsFetch,
  useAnalyticsFilters,
} from "../analytics-ui";
import { deltaCountLine, deltaMoneyLine, deltaMoneyLineFine } from "../analytics-delta";
import { formatDate } from "@/lib/crmDatetime";
import { HelpHint } from "@/components/help/HelpHint";
import { CollectedPaymentsTrendChart } from "../overview/overview-charts";
import { DebtAgingBucketsChart, PaymentsBySourceTypeChart } from "./finance-charts";

type FinanceKpi = {
  collectedPayments: number;
  paymentsCount: number;
  avgPayment: number;
  debtTotal: number;
  overdueDebt: number;
  overdueOrdersCount: number;
  customersWithOverdueCount: number;
  pendingPaymentsCount: number;
};

type FinancePayload = {
  kpi: FinanceKpi;
  charts: {
    collectedPaymentsByDay: { date: string; amount: number; paymentCount: number }[];
    debtAgingBuckets: { label: string; amount: number; ordersCount: number }[];
    paymentsBySourceType: { sourceType: string; count: number; amount: number }[];
  };
  tables: {
    topDebtors: Array<{
      clientId: string | null;
      companyId: string | null;
      clientName: string | null;
      debtAmount: number;
      overdueAmount: number;
      orderCount: number;
    }>;
    overdueOrders: Array<{
      id: string;
      orderNumber: string;
      clientId: string | null;
      companyId: string | null;
      clientName: string | null;
      debtAmount: number;
      paymentDueDate: string | null;
    }>;
  };
};

type FinanceApiResponse = {
  currency?: string;
  data: FinancePayload;
  compare?: { kpi: Pick<FinanceKpi, "collectedPayments" | "paymentsCount" | "avgPayment"> };
};

type DebtorSortKey = "clientName" | "debtAmount" | "overdueAmount" | "orderCount";
type SortDir = "asc" | "desc";

export default function AnalyticsFinancePage() {
  const router = useRouter();
  const filters = useAnalyticsFilters();
  const [refreshKey, setRefreshKey] = useState(0);
  const [debtorSort, setDebtorSort] = useState<{ key: DebtorSortKey; dir: SortDir }>({
    key: "debtAmount",
    dir: "desc",
  });

  const { data, loading, error } = useAnalyticsFetch<FinanceApiResponse>(
    "finance",
    filters.querySuffix,
    refreshKey,
  );

  const kpi = data?.data.kpi;
  const currency = data?.currency === "EUR" ? "EUR" : "USD";
  const charts = data?.data.charts;
  const tables = data?.data.tables;
  const cmp = data?.compare?.kpi;

  const attentionHref = useMemo(
    () => `/analytics/attention${filters.querySuffix}`,
    [filters.querySuffix],
  );

  const sortedDebtors = useMemo(() => {
    const rows = [...(tables?.topDebtors ?? [])];
    const mul = debtorSort.dir === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      const k = debtorSort.key;
      if (k === "clientName") {
        const nameOf = (row: (typeof rows)[number]) =>
          row.clientName ?? row.clientId ?? row.companyId ?? "";
        return mul * nameOf(a).localeCompare(nameOf(b), "uk");
      }
      return mul * (Number(a[k]) - Number(b[k]));
    });
    return rows;
  }, [tables?.topDebtors, debtorSort]);

  const toggleDebtorSort = (key: DebtorSortKey) => {
    setDebtorSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { key, dir: key === "clientName" ? "asc" : "desc" },
    );
  };

  const sortMark = (key: DebtorSortKey) =>
    debtorSort.key === key ? (debtorSort.dir === "asc" ? " ↑" : " ↓") : "";

  const filtersBar = (
    <AnalyticsFiltersBar
      dateFrom={filters.dateFrom}
      dateTo={filters.dateTo}
      managerId={filters.managerId}
      managers={filters.managers}
      rangePreset={filters.rangePreset}
      comparePrev={filters.comparePrev}
      onDateFromChange={filters.setDateFrom}
      onDateToChange={filters.setDateTo}
      onManagerIdChange={filters.setManagerId}
      onRangePresetChange={filters.setRangePreset}
      onComparePrevChange={filters.setComparePrev}
    />
  );

  if (loading) {
    return (
      <div className="space-y-4">
        {filtersBar}
        <AnalyticsOverviewSkeleton />
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-4">
        {filtersBar}
        <AnalyticsErrorPanel message={error} onRetry={() => setRefreshKey((k) => k + 1)} />
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-8">
      {filtersBar}

      <section className="min-w-0">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-semibold text-zinc-900">Фінанси — KPI</h2>
          <HelpHint routeKey="analytics.finance" />
        </div>
        <p className="mt-1 text-sm text-zinc-500">
          <strong>Зібрано</strong> — період (завершені, paidAt).{" "}
          <strong>Борг / прострочення</strong> — поточний знімок операційної дебіторки, не когорта
          періоду. Дельта «vs попередній» лише для збору платежів. Заброньований дохід тут не
          показуємо.
        </p>
        <div className="mt-4 grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <KpiDeltaCard
            variant="money"
            title="Зібрані оплати"
            subtitle={`Завершені → ${currency}, paidAt у періоді`}
            tooltip="Та сама семантика, що Overview / Sales collected."
            value={formatMoneyBase(kpi?.collectedPayments, currency)}
            deltaLabel={
              filters.comparePrev
                ? deltaMoneyLine(kpi?.collectedPayments ?? 0, cmp?.collectedPayments)
                : null
            }
          />
          <KpiDeltaCard
            variant="count"
            title="Кількість оплат"
            subtitle="Кількість завершених у періоді"
            value={formatNumber(kpi?.paymentsCount)}
            deltaLabel={
              filters.comparePrev
                ? deltaCountLine(kpi?.paymentsCount ?? 0, cmp?.paymentsCount)
                : null
            }
          />
          <KpiDeltaCard
            variant="money"
            title="Середній розмір оплати"
            subtitle={`Зібрано / кількість (${currency})`}
            value={formatMoneyBaseFine(kpi?.avgPayment, currency)}
            deltaLabel={
              filters.comparePrev ? deltaMoneyLineFine(kpi?.avgPayment ?? 0, cmp?.avgPayment) : null
            }
          />
          <KpiDeltaCard
            variant="risk"
            title="Борг загалом"
            subtitle="Поточний знімок дебіторки, не за період"
            tooltip="Сума поточного операційного боргу в scope. Обраний період на цей показник не впливає."
            value={formatMoneyBase(kpi?.debtTotal, currency)}
            deltaLabel={null}
          />
          <KpiDeltaCard
            variant="risk"
            title="Прострочений борг"
            subtitle="Поточний прострочений борг за датою оплати (Київ)"
            value={formatMoneyBase(kpi?.overdueDebt, currency)}
            deltaLabel={null}
            onDrill={() => router.push(`${attentionHref}#finance-overdue`, { scroll: false })}
            drillLabel="Attention: прострочені оплати →"
          />
          <KpiDeltaCard
            variant="risk"
            title="Прострочені замовлення"
            subtitle="Замовлень з боргом і простроченням"
            value={formatNumber(kpi?.overdueOrdersCount)}
            deltaLabel={null}
          />
          <KpiDeltaCard
            variant="risk"
            title="Клієнти з простроченням"
            subtitle="Унікальні клієнти і компанії з поточним простроченням"
            value={formatNumber(kpi?.customersWithOverdueCount)}
            deltaLabel={null}
          />
          <KpiDeltaCard
            variant="risk"
            title="Оплати в очікуванні"
            subtitle="Поточні очікувані оплати в scope, не за період"
            tooltip="Платежі зі статусом PENDING на замовленнях цього scope. Обраний період на кількість не впливає."
            value={formatNumber(kpi?.pendingPaymentsCount)}
            deltaLabel={null}
          />
        </div>
      </section>

      <section className="min-w-0">
        <h2 className="text-lg font-semibold text-zinc-900">Графіки</h2>
        <p className="mt-1 text-sm text-zinc-500">
          Збір платежів — за обраний період, день за календарем Київ. Вік боргу — дні прострочення
          поточного знімку на кінець періоду (або сьогодні, якщо період ще триває).
        </p>
        <div className="mt-4 grid min-w-0 gap-4 lg:grid-cols-2">
          <CollectedPaymentsTrendChart
            rows={charts?.collectedPaymentsByDay ?? []}
            currency={currency}
            subtitle="Поточний період finance. Завершені; день paidAt за календарем Київ."
          />
          <DebtAgingBucketsChart rows={charts?.debtAgingBuckets ?? []} currency={currency} />
          <div className="lg:col-span-2">
            <PaymentsBySourceTypeChart
              rows={charts?.paymentsBySourceType ?? []}
              currency={currency}
            />
          </div>
        </div>
      </section>

      <section className="min-w-0 rounded-xl border border-amber-200/60 bg-amber-50/20 p-5 shadow-sm">
        <h2 className="text-lg font-semibold text-zinc-900">Операційні сигнали</h2>
        <p className="mt-1 text-sm text-amber-900/85">
          Борг, прострочення і очікувані оплати — поточний знімок (див. KPI). Період змінює лише
          зібрані оплати. Детальні черги:{" "}
          <Link
            href={`${attentionHref}#finance-overdue`}
            scroll={false}
            className="font-medium text-indigo-700 underline-offset-2 hover:underline"
          >
            прострочені оплати
          </Link>
          ,{" "}
          <Link
            href={`${attentionHref}#overdue-tasks`}
            scroll={false}
            className="font-medium text-indigo-700 underline-offset-2 hover:underline"
          >
            задачі
          </Link>
          .
        </p>
      </section>

      <section className="min-w-0 space-y-3">
        <h2 className="text-lg font-semibold text-zinc-900">Топ боржників (за сумою боргу)</h2>
        <p className="text-sm text-zinc-500">
          Поточний знімок: усі клієнти і компанії з боргом, включно з боргом без дати оплати. Сума
          збігається з «Борг загалом». Період на список не впливає.
        </p>
        <div className="min-w-0 overflow-x-auto">
          <table className="min-w-[640px] w-full border-collapse rounded-xl border border-zinc-200 bg-white text-sm shadow-sm">
            <thead className="bg-zinc-50 text-left text-zinc-500">
              <tr>
                <th className="px-4 py-3 font-medium">
                  <button
                    type="button"
                    className="hover:text-zinc-800"
                    onClick={() => toggleDebtorSort("clientName")}
                  >
                    Клієнт{sortMark("clientName")}
                  </button>
                </th>
                <th className="px-4 py-3 font-medium text-right">
                  <button
                    type="button"
                    className="hover:text-zinc-800"
                    onClick={() => toggleDebtorSort("debtAmount")}
                  >
                    Борг ({currency}){sortMark("debtAmount")}
                  </button>
                </th>
                <th className="px-4 py-3 font-medium text-right">
                  <button
                    type="button"
                    className="hover:text-zinc-800"
                    onClick={() => toggleDebtorSort("overdueAmount")}
                  >
                    Прострочено{sortMark("overdueAmount")}
                  </button>
                </th>
                <th className="px-4 py-3 font-medium text-right">
                  <button
                    type="button"
                    className="hover:text-zinc-800"
                    onClick={() => toggleDebtorSort("orderCount")}
                  >
                    Замовлень{sortMark("orderCount")}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {sortedDebtors.length === 0 ? (
                <tr>
                  <td className="px-4 py-6 text-zinc-500" colSpan={4}>
                    Немає даних
                  </td>
                </tr>
              ) : (
                sortedDebtors.map((row) => {
                  const partyHref = row.clientId
                    ? `/contacts?contactId=${row.clientId}`
                    : row.companyId
                      ? `/companies?companyId=${row.companyId}`
                      : null;
                  const label = row.clientName ?? row.clientId ?? row.companyId ?? "—";
                  return (
                    <tr
                      key={row.clientId ?? `company:${row.companyId}`}
                      className="border-t border-zinc-100"
                    >
                      <td className="px-4 py-3 text-zinc-900">
                        {partyHref ? (
                          <Link
                            href={partyHref}
                            className="font-medium text-indigo-700 underline-offset-2 hover:underline"
                          >
                            {label}
                          </Link>
                        ) : (
                          label
                        )}
                      </td>
                      <td className="px-4 py-3 text-right text-zinc-800">
                        {formatMoneyBase(row.debtAmount, currency)}
                      </td>
                      <td className="px-4 py-3 text-right text-zinc-800">
                        {formatMoneyBase(row.overdueAmount, currency)}
                      </td>
                      <td className="px-4 py-3 text-right text-zinc-800">
                        {formatNumber(row.orderCount)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="min-w-0 space-y-2">
        <h2 className="text-lg font-semibold text-zinc-900">Прострочені замовлення (приклад)</h2>
        <p className="text-sm text-zinc-500">
          До 50 рядків, найближчі paymentDueDate спочатку. {currency}.
        </p>
        <div className="min-w-0 overflow-x-auto">
          <SimpleTable
            rows={tables?.overdueOrders ?? []}
            columns={[
              {
                key: "orderNumber",
                title: "Замовлення",
                render: (row) => (
                  <Link
                    href={`/orders?orderId=${row.id}`}
                    className="font-medium text-indigo-700 underline-offset-2 hover:underline"
                  >
                    {row.orderNumber}
                  </Link>
                ),
              },
              {
                key: "clientName",
                title: "Клієнт",
                render: (row) => {
                  const href = row.clientId
                    ? `/contacts?contactId=${row.clientId}`
                    : row.companyId
                      ? `/companies?companyId=${row.companyId}`
                      : null;
                  const label = row.clientName ?? "—";
                  return href ? (
                    <Link
                      href={href}
                      className="text-indigo-700 underline-offset-2 hover:underline"
                    >
                      {label}
                    </Link>
                  ) : (
                    label
                  );
                },
              },
              {
                key: "debtAmount",
                title: `Борг (${currency})`,
                render: (row) => formatMoneyBase(row.debtAmount, currency),
              },
              {
                key: "paymentDueDate",
                title: "Оплата до",
                render: (row) => formatDate(row.paymentDueDate),
              },
            ]}
          />
        </div>
      </section>
    </div>
  );
}
