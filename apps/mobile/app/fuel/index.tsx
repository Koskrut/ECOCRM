import { useRouter } from "expo-router";
import React, { useCallback, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { useFocusEffect } from "@react-navigation/native";

import { Text } from "@/components/Themed";
import { Card } from "@/components/ui/Card";
import { IconButton } from "@/components/ui/IconButton";
import { Screen } from "@/components/ui/Screen";
import { useAuth } from "@/context/auth-context";
import { apiFetch } from "@/lib/api";
import { formatFuelCalendarLabel, formatKyivDateKey } from "@/lib/date";
import { useTheme } from "@/lib/design/theme-context";

const HOLE_WARNING = new Set([
  "gps_low_coverage",
  "gps_low_coverage_partial_payout",
  "gps_ended_before_last_visit",
  "gps_ended_early_partial_payout",
  "insufficient_gps_samples",
  "gps_snap_loop_collapse",
  "gps_implausibly_short_vs_visits",
  "gps_implausibly_long_vs_visits",
  "no_tracking_shift",
  "track_too_short",
  "gps_track_too_short",
  "gps_track_unavailable",
  "gps_track_degraded",
  "gps_track_ineligible",
  "gps_partial_coverage",
]);
import { t } from "@/lib/i18n";

type FuelRangeResponse = {
  from: string;
  to: string;
  profile: {
    fuelLitersPer100km: number;
    fuelPricePerLiter: string | number | null;
    vehicleLabel: string | null;
  };
  totals: {
    totalKm: number;
    totalLiters: number;
    totalAmount: number;
    daysWithReport: number;
    daysDraft: number;
    daysWithoutCalc: number;
  };
  days: Array<{
    date: string;
    warnings?: string[];
    refuelCount?: number;
    refuelAmountTotal?: number;
    completedVisitCount?: number;
    routableVisitCount?: number;
    storedVisitCount?: number | null;
    report: {
      compensationKm: number | null;
      litersEstimated: number | null;
      amountEstimated: string | number | null;
      compensationStatus: string;
      visitCount: number | null;
      plannedKm?: number | null;
    };
  }>;
};

const STATUS_KEYS: Record<string, string> = {
  DRAFT: "fuel.statusDraft",
  SUBMITTED: "fuel.statusSubmitted",
  APPROVED: "fuel.statusApproved",
  REJECTED: "fuel.statusRejected",
  PAID: "fuel.statusPaid",
};

function monthBounds(ym: string): { from: string; to: string } {
  const [y, m] = ym.split("-").map(Number);
  const from = `${ym}-01`;
  const last = new Date(Date.UTC(y, m, 0));
  const to = last.toISOString().slice(0, 10);
  return { from, to };
}

function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

export default function FuelMonthScreen() {
  const router = useRouter();
  const theme = useTheme();
  const { token } = useAuth();
  const [monthKey, setMonthKey] = useState(() => formatKyivDateKey().slice(0, 7));
  const [data, setData] = useState<FuelRangeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [onlyWithKm, setOnlyWithKm] = useState(false);

  const { from, to } = useMemo(() => monthBounds(monthKey), [monthKey]);

  const reload = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const r = await apiFetch<FuelRangeResponse>(
        `/field/fuel/range?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        { token },
      );
      setData(r);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [token, from, to]);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  function statusLabel(code: string): string {
    const key = STATUS_KEYS[code];
    return key ? t(key) : code;
  }

  return (
    <Screen contentStyle={styles.flex} edges={["left", "right"]}>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={{ paddingBottom: theme.spacing.xl }}
        refreshControl={
          <RefreshControl refreshing={loading} onRefresh={reload} tintColor={theme.colors.primary} />
        }>
        <View style={styles.headerRow}>
          <IconButton name="chevron-back" onPress={() => setMonthKey(shiftMonth(monthKey, -1))} />
          <Text style={theme.typography.title}>{monthKey}</Text>
          <IconButton name="chevron-forward" onPress={() => setMonthKey(shiftMonth(monthKey, 1))} />
        </View>

        <Card onPress={() => router.push("/fuel/profile")} style={{ marginBottom: theme.spacing.md }}>
          <Text style={theme.typography.bodyMedium}>
            {data?.profile.vehicleLabel || t("fuel.vehicleDefault")}
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted, marginTop: 4 }]}>
            {t("fuel.litersPer100", { value: data?.profile.fuelLitersPer100km ?? "—" })}
            {data?.profile.fuelPricePerLiter != null
              ? t("fuel.pricePerLiter", { value: Number(data.profile.fuelPricePerLiter) })
              : ""}
            {data?.profile.fuelPricePerLiter != null ? ` · ${t("fuel.priceFallbackHint")}` : ""}
          </Text>
        </Card>

        {data ? (
          <Card style={{ marginBottom: theme.spacing.md }}>
            <Text style={theme.typography.bodyMedium}>
              {t("fuel.totalsLine", {
                km: data.totals.totalKm,
                liters: data.totals.totalLiters,
                amount: data.totals.totalAmount,
              })}
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted, marginTop: 4 }]}>
              {t("fuel.daysSummary", {
                withReport: data.totals.daysWithReport,
                drafts: data.totals.daysDraft,
              })}
            </Text>
          </Card>
        ) : null}

        <Text style={[theme.typography.caption, { color: theme.colors.textMuted, marginBottom: theme.spacing.sm }]}>
          {t("fuel.exportHint")}
        </Text>

        <Pressable
          onPress={() => setOnlyWithKm((v) => !v)}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: theme.spacing.md }}>
          <View
            style={{
              width: 18,
              height: 18,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 4,
              backgroundColor: onlyWithKm ? theme.colors.primary : "transparent",
            }}
          />
          <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
            {t("fuel.filterHasCompensationKm")}
          </Text>
        </Pressable>

        {loading && !data ? <ActivityIndicator color={theme.colors.primary} style={{ marginTop: 24 }} /> : null}

        {data?.days
          .filter((d) =>
            onlyWithKm
              ? d.report.compensationKm != null && Number(d.report.compensationKm) > 0
              : true,
          )
          .map((d) => {
          const warns = d.warnings ?? [];
          const hugePlan =
            d.report.plannedKm != null && Number(d.report.plannedKm) > 500;
          const hasWarn =
            warns.some((code) => !HOLE_WARNING.has(code)) ||
            hugePlan ||
            warns.some((w) => w.startsWith("planned_km_"));
          return (
          <Card
            key={d.date}
            onPress={() => router.push(`/fuel/${d.date}`)}
            style={{
              marginBottom: theme.spacing.sm,
              ...(hasWarn
                ? { borderColor: theme.colors.warning, borderWidth: 1 }
                : null),
            }}>
            <View style={styles.dayRow}>
              <View style={styles.flex}>
                <Text style={theme.typography.bodyMedium}>
                  {formatFuelCalendarLabel(d.date)}
                  {hasWarn ? " ⚠" : ""}
                </Text>
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted, marginTop: 2 }]}>
                  {t("fuel.visitsKm", {
                    visits: d.completedVisitCount ?? d.report.visitCount ?? 0,
                    km: d.report.compensationKm ?? "—",
                  })}
                  {d.routableVisitCount != null
                    ? ` · ${t("fuel.inRoute", { count: d.routableVisitCount })}`
                    : ""}
                  {d.storedVisitCount != null &&
                  d.completedVisitCount != null &&
                  d.storedVisitCount !== d.completedVisitCount
                    ? ` · ${t("fuel.storedVisits", { count: d.storedVisitCount })}`
                    : ""}
                  {warns.includes("km_without_visits") ? ` · ${t("fuel.kmWithoutVisits")}` : ""}
                  {warns.includes("route_anchors_not_configured")
                    ? ` · ${t("fuel.routeAnchorsMissing")}`
                    : ""}
                  {hugePlan
                    ? ` · ${t("fuel.planSuspect")} (${d.report.plannedKm} км)`
                    : ""}
                  {d.refuelCount && d.refuelCount > 0
                    ? ` · ${t("fuel.refuelBadge", {
                        count: d.refuelCount,
                        amount: d.refuelAmountTotal ?? 0,
                      })}`
                    : ""}
                </Text>
              </View>
              <View style={styles.dayEnd}>
                <Text style={theme.typography.bodyMedium}>
                  {d.report.amountEstimated != null
                    ? `${Number(d.report.amountEstimated)} ${t("common.currency")}`
                    : "—"}
                </Text>
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted, marginTop: 2 }]}>
                  {statusLabel(d.report.compensationStatus)}
                </Text>
              </View>
            </View>
          </Card>
          );
        })}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 12,
  },
  dayRow: { flexDirection: "row", alignItems: "center" },
  dayEnd: { alignItems: "flex-end" },
});
