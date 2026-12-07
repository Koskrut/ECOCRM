import { useFocusEffect } from "@react-navigation/native";
import { useRouter } from "expo-router";
import React, { useCallback, useState } from "react";
import { Alert, RefreshControl, ScrollView, StyleSheet, TextInput, View } from "react-native";

import { Text } from "@/components/Themed";
import { AppButton } from "@/components/ui/AppButton";
import { Card } from "@/components/ui/Card";
import { Screen } from "@/components/ui/Screen";
import { SectionTitle } from "@/components/ui/SectionTitle";
import { useAuth } from "@/context/auth-context";
import { routeErrandsApi, type RoutePoint } from "@/lib/api/route-errands";
import { useTheme } from "@/lib/design/theme-context";
import { t } from "@/lib/i18n";

export default function RoutePointsScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { token } = useAuth();
  const [points, setPoints] = useState<RoutePoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [label, setLabel] = useState("");
  const [lat, setLat] = useState("");
  const [lng, setLng] = useState("");
  const [address, setAddress] = useState("");

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const res = await routeErrandsApi.listPoints(token);
      setPoints(res.points);
    } catch (e) {
      Alert.alert(t("common.error"), e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [token]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const add = async () => {
    if (!token) return;
    const name = label.trim();
    const la = Number(lat.replace(",", "."));
    const ln = Number(lng.replace(",", "."));
    if (!name || !Number.isFinite(la) || !Number.isFinite(ln)) {
      Alert.alert(t("common.error"), t("routePoints.needLabelCoords"));
      return;
    }
    try {
      await routeErrandsApi.createPoint(token, {
        label: name,
        addressText: address.trim() || null,
        lat: la,
        lng: ln,
      });
      setLabel("");
      setLat("");
      setLng("");
      setAddress("");
      await load();
    } catch (e) {
      Alert.alert(t("common.error"), e instanceof Error ? e.message : String(e));
    }
  };

  const archive = async (id: string) => {
    if (!token) return;
    try {
      await routeErrandsApi.archivePoint(token, id);
      await load();
    } catch (e) {
      Alert.alert(t("common.error"), e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={{ padding: theme.spacing.md, gap: theme.spacing.md }}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} />}
      >
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {t("routePoints.hint")}
        </Text>
        <SectionTitle title={t("routePoints.list")} />
        {points.map((p) => (
          <Card key={p.id}>
            <Text style={theme.typography.bodyMedium}>{p.label}</Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {p.addressText || `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`}
            </Text>
            <AppButton
              label={t("routePoints.archive")}
              variant="secondary"
              onPress={() => void archive(p.id)}
              style={{ marginTop: theme.spacing.sm }}
            />
          </Card>
        ))}
        {points.length === 0 && !loading ? (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {t("routePoints.empty")}
          </Text>
        ) : null}

        <SectionTitle title={t("routePoints.add")} />
        <Card>
          <Text style={theme.typography.caption}>{t("routePoints.label")}</Text>
          <TextInput
            value={label}
            onChangeText={setLabel}
            placeholder="Нова пошта"
            style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.text }]}
          />
          <Text style={[theme.typography.caption, { marginTop: theme.spacing.sm }]}>
            {t("routePoints.address")}
          </Text>
          <TextInput
            value={address}
            onChangeText={setAddress}
            placeholder="вул. …"
            style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.text }]}
          />
          <View style={{ flexDirection: "row", gap: theme.spacing.sm, marginTop: theme.spacing.sm }}>
            <View style={{ flex: 1 }}>
              <Text style={theme.typography.caption}>Lat</Text>
              <TextInput
                value={lat}
                onChangeText={setLat}
                keyboardType="decimal-pad"
                style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.text }]}
              />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={theme.typography.caption}>Lng</Text>
              <TextInput
                value={lng}
                onChangeText={setLng}
                keyboardType="decimal-pad"
                style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.text }]}
              />
            </View>
          </View>
          <AppButton
            label={t("routePoints.save")}
            onPress={() => void add()}
            style={{ marginTop: theme.spacing.md }}
          />
        </Card>
        <AppButton label={t("common.back")} variant="secondary" onPress={() => router.back()} />
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  input: {
    marginTop: 4,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
});
