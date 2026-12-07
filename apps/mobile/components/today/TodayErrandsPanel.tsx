import React, { useCallback, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import * as Location from "expo-location";

import { Text } from "@/components/Themed";
import { AppButton } from "@/components/ui/AppButton";
import { Card } from "@/components/ui/Card";
import { Chip } from "@/components/ui/Chip";
import { SectionHeader } from "@/components/today/SectionHeader";
import { useAuth } from "@/context/auth-context";
import { useOfflineQueue } from "@/context/offline-queue-context";
import { routeErrandsApi, type RouteErrandStop, type RoutePoint } from "@/lib/api/route-errands";
import { useTheme } from "@/lib/design/theme-context";
import { isOfflineLikeError, enqueueOfflineJob } from "@/lib/offline-queue";
import { t } from "@/lib/i18n";

type Props = {
  dateKey: string;
  onChanged?: () => void;
};

export function TodayErrandsPanel({ dateKey, onChanged }: Props) {
  const theme = useTheme();
  const { token } = useAuth();
  const { flushNow } = useOfflineQueue();
  const [errands, setErrands] = useState<RouteErrandStop[]>([]);
  const [points, setPoints] = useState<RoutePoint[]>([]);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    if (!token) return;
    try {
      const [e, p] = await Promise.all([
        routeErrandsApi.listForDay(token, dateKey),
        routeErrandsApi.listPoints(token),
      ]);
      setErrands(e.errands);
      setPoints(p.points);
    } catch {
      /* ignore soft */
    }
  }, [token, dateKey]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const addPoint = async (routePointId: string) => {
    if (!token) return;
    setBusy(true);
    try {
      await routeErrandsApi.addToDay(token, dateKey, { kind: "POINT", routePointId });
      await reload();
      onChanged?.();
    } catch (e) {
      Alert.alert(t("common.error"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const addHome = async () => {
    if (!token) return;
    setBusy(true);
    try {
      await routeErrandsApi.addToDay(token, dateKey, { kind: "HOME" });
      await reload();
      onChanged?.();
    } catch (e) {
      Alert.alert(t("common.error"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const complete = async (id: string) => {
    if (!token) return;
    setBusy(true);
    const completedAt = new Date().toISOString();
    let gps: { lat?: number; lng?: number; accuracyM?: number } | null = null;
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status === "granted") {
        const fix = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        gps = {
          lat: fix.coords.latitude,
          lng: fix.coords.longitude,
          accuracyM: fix.coords.accuracy ?? undefined,
        };
      }
    } catch {
      gps = null;
    }
    const body = { completedAt, gps };
    try {
      await routeErrandsApi.complete(token, id, body);
      await reload();
      onChanged?.();
    } catch (e) {
      if (isOfflineLikeError(e)) {
        await enqueueOfflineJob("errandComplete", { errandId: id, body });
        void flushNow();
        Alert.alert(t("common.ok"), t("common.offlineQueued"));
        await reload();
        onChanged?.();
      } else {
        Alert.alert(t("common.error"), e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ marginBottom: theme.spacing.md }}>
      <SectionHeader title={t("routePoints.todayTitle")} />
      <Card>
        {errands.map((e) => (
          <View
            key={e.id}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: theme.spacing.sm,
              gap: theme.spacing.sm,
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={theme.typography.bodyMedium}>{e.label}</Text>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {e.completedAt ? t("routePoints.done") : t("routePoints.planned")}
                {e.kind === "HOME" ? " · home" : ""}
              </Text>
            </View>
            {!e.completedAt ? (
              <AppButton
                label={t("routePoints.wasThere")}
                onPress={() => void complete(e.id)}
                disabled={busy}
                variant="secondary"
              />
            ) : null}
          </View>
        ))}
        {errands.length === 0 ? (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {t("routePoints.empty")}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: theme.spacing.sm }}>
          {points.slice(0, 6).map((p) => (
            <Chip
              key={p.id}
              label={`+ ${p.label}`}
              onPress={() => {
                if (!busy) void addPoint(p.id);
              }}
            />
          ))}
          <Chip
            label={t("routePoints.addHome")}
            onPress={() => {
              if (!busy) void addHome();
            }}
          />
        </View>
      </Card>
    </View>
  );
}
