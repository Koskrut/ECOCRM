"use client";

import { useEffect, useState } from "react";
import { UserRound } from "lucide-react";
import { PageShell } from "@/components/PageShell";
import { PageLoading, useToast } from "@/components/feedback";
import { EntitySection } from "@/components/sections/EntitySection";
import { EmployeeEquipmentSection } from "@/components/users/EmployeeEquipmentSection";
import { EmployeeRoutePointsSection } from "@/app/employees/EmployeeRoutePointsSection";
import { RouteAddressInput } from "@/app/employees/RouteAddressInput";
import { useRouteAddressField } from "@/app/employees/useRouteAddressField";
import { apiHttp } from "@/lib/api/client";
import { getUserFriendlyApiError } from "@/lib/api/errors";
import { authApi } from "@/lib/api/resources/auth";
import { usersApi, type User } from "@/lib/api/resources/users";
import { formatUserRole } from "@/lib/roleLabels";
import { strings } from "@/locales";

const t = strings.employees.modal;
const pageT = strings.profile;

const labelClass = "block text-sm font-medium text-zinc-700";
const controlClass =
  "mt-1 w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm outline-none transition-colors focus:border-zinc-400 disabled:bg-zinc-100";

function birthDateToInput(value: string | null | undefined): string {
  if (!value) return "";
  return String(value).slice(0, 10);
}

function todayInputValue(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function parseCoord(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed.replace(",", "."));
  return Number.isFinite(n) ? n : undefined;
}

export default function ProfilePage() {
  const { pushToast } = useToast();
  const [userId, setUserId] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [role, setRole] = useState("");
  const [fullName, setFullName] = useState("");
  const [birthDate, setBirthDate] = useState("");
  const [password, setPassword] = useState("");
  const [vehicleLabel, setVehicleLabel] = useState("");
  const [usePersonalCar, setUsePersonalCar] = useState(true);
  const [mapsApiKey, setMapsApiKey] = useState<string | null>(null);
  const [mapsConfigError, setMapsConfigError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const routeStart = useRouteAddressField(mapsApiKey, true);
  const routeEnd = useRouteAddressField(mapsApiKey, true);

  const applyUser = (user: User) => {
    setEmail(user.email ?? "");
    setUsername(user.username ?? "");
    setRole(user.role ?? "");
    setFullName(user.fullName ?? "");
    setBirthDate(birthDateToInput(user.birthDate));
    setVehicleLabel(user.fieldProfile?.vehicleLabel ?? "");
    setUsePersonalCar(user.fieldProfile?.usePersonalCar !== false);
    routeStart.reset({
      label: user.routeStartLabel ?? "",
      lat: user.routeStartLat != null ? String(user.routeStartLat) : "",
      lng: user.routeStartLng != null ? String(user.routeStartLng) : "",
    });
    routeEnd.reset({
      label: user.routeEndLabel ?? "",
      lat: user.routeEndLat != null ? String(user.routeEndLat) : "",
      lng: user.routeEndLng != null ? String(user.routeEndLng) : "",
    });
  };

  useEffect(() => {
    let cancelled = false;
    void apiHttp
      .get<{ mapsApiKey?: string | null }>("/settings/google-maps/public")
      .then((res) => {
        if (cancelled) return;
        const key = res.data?.mapsApiKey ?? null;
        setMapsApiKey(key);
        setMapsConfigError(key ? null : t.mapsConfigMissing);
      })
      .catch(() => {
        if (cancelled) return;
        setMapsApiKey(null);
        setMapsConfigError(t.mapsConfigFailed);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void authApi
      .me()
      .then(async (me) => {
        const id = me.user?.id;
        if (!id) throw new Error(t.failed);
        const user = await usersApi.get(id);
        if (cancelled) return;
        setUserId(id);
        applyUser(user);
      })
      .catch((e) => {
        if (!cancelled) setError(getUserFriendlyApiError(e, t.failed));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // Address reset is stable enough for the initial load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async () => {
    if (!fullName.trim()) {
      setError(pageT.nameRequired);
      return;
    }
    if (birthDate && birthDate > todayInputValue()) {
      setError(t.birthDateFuture);
      return;
    }
    if (password.trim().length > 0 && password.trim().length < 6) {
      setError(t.passwordMin);
      return;
    }
    const startLat = parseCoord(routeStart.lat);
    const startLng = parseCoord(routeStart.lng);
    const endLat = parseCoord(routeEnd.lat);
    const endLng = parseCoord(routeEnd.lng);
    if (
      (routeStart.lat.trim() !== "" && startLat === undefined) ||
      (routeStart.lng.trim() !== "" && startLng === undefined) ||
      (routeEnd.lat.trim() !== "" && endLat === undefined) ||
      (routeEnd.lng.trim() !== "" && endLng === undefined)
    ) {
      setError(t.coordsInvalid(t.lat));
      return;
    }
    if ((startLat == null) !== (startLng == null) || (endLat == null) !== (endLng == null)) {
      setError(t.coordsPairRequired);
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const user = await usersApi.updateSelf({
        fullName: fullName.trim(),
        birthDate: birthDate.trim() || null,
        ...(password.trim() ? { password: password.trim() } : {}),
        routeStartLat: startLat ?? null,
        routeStartLng: startLng ?? null,
        routeEndLat: endLat ?? null,
        routeEndLng: endLng ?? null,
        routeStartLabel: routeStart.label.trim() || null,
        routeEndLabel: routeEnd.label.trim() || null,
        vehicleLabel: vehicleLabel.trim() || null,
        usePersonalCar,
      });
      applyUser(user);
      setPassword("");
      window.dispatchEvent(new Event("crm-profile-updated"));
      pushToast(t.saved, "success");
    } catch (e) {
      setError(getUserFriendlyApiError(e, t.failed));
    } finally {
      setSaving(false);
    }
  };

  return (
    <PageShell title={pageT.pageTitle} subtitle={pageT.pageSubtitle} icon={UserRound}>
      {loading ? (
        <PageLoading inline />
      ) : (
        <div className="max-w-3xl space-y-4">
          {error ? (
            <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>
          ) : null}

          <EntitySection title={pageT.sectionPersonal}>
            <div className="space-y-3">
              <ReadOnly label={t.email} value={email} />
              <ReadOnly label={t.username} value={username || "—"} />
              <ReadOnly label={t.role} value={formatUserRole(role)} />
              <div>
                <label className={labelClass}>{t.fullName}</label>
                <input
                  className={controlClass}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  disabled={saving}
                  autoComplete="name"
                />
              </div>
              <div>
                <label className={labelClass}>{t.birthDate}</label>
                <input
                  type="date"
                  className={controlClass}
                  value={birthDate}
                  max={todayInputValue()}
                  onChange={(e) => setBirthDate(e.target.value)}
                  disabled={saving}
                />
              </div>
              <div>
                <label className={labelClass}>{t.passwordOptional}</label>
                <p className="mt-0.5 text-xs text-zinc-500">{t.passwordOptionalHint}</p>
                <input
                  type="password"
                  className={controlClass}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={saving}
                  autoComplete="new-password"
                />
              </div>
            </div>
          </EntitySection>

          {userId ? <EmployeeEquipmentSection userId={userId} canEdit={false} /> : null}

          <EntitySection title={t.routeTitle}>
            <p className="text-xs text-zinc-500">{t.routeHint}</p>
            <div className="mt-3 space-y-3">
              <RouteAddressInput
                label={t.routeStart}
                placeholder={t.routeStartPlaceholder}
                value={routeStart.label}
                disabled={saving}
                mapsApiKey={mapsApiKey}
                mapsConfigHint={mapsConfigError}
                suggestionsOpen={routeStart.suggestionsOpen}
                suggestions={routeStart.suggestions}
                lookupLoading={routeStart.lookupLoading}
                geocodeLoading={routeStart.geocodeLoading}
                error={routeStart.error}
                addressHint={routeStart.hint}
                onChange={routeStart.onLabelChange}
                onFocus={routeStart.onFocus}
                onBlur={routeStart.onBlur}
                onSelectSuggestion={(s) => void routeStart.selectSuggestion(s)}
                statusSearching={t.searchingAddresses}
                statusGeocoding={t.geocoding}
              />
              <RouteAddressInput
                label={t.routeEnd}
                descriptionHint={t.routeEndHint}
                placeholder={t.routeEndPlaceholder}
                value={routeEnd.label}
                disabled={saving}
                mapsApiKey={mapsApiKey}
                mapsConfigHint={mapsConfigError}
                suggestionsOpen={routeEnd.suggestionsOpen}
                suggestions={routeEnd.suggestions}
                lookupLoading={routeEnd.lookupLoading}
                geocodeLoading={routeEnd.geocodeLoading}
                error={routeEnd.error}
                addressHint={routeEnd.hint}
                onChange={routeEnd.onLabelChange}
                onFocus={routeEnd.onFocus}
                onBlur={routeEnd.onBlur}
                onSelectSuggestion={(s) => void routeEnd.selectSuggestion(s)}
                statusSearching={t.searchingAddresses}
                statusGeocoding={t.geocoding}
              />
            </div>
          </EntitySection>

          {userId ? (
            <EmployeeRoutePointsSection
              ownerId={userId}
              mapsApiKey={mapsApiKey}
              mapsHint={mapsConfigError}
              disabled={saving}
            />
          ) : null}

          <EntitySection title={pageT.sectionVehicle}>
            <label className={labelClass}>{t.vehicleLabel}</label>
            <input
              className={controlClass}
              value={vehicleLabel}
              onChange={(e) => setVehicleLabel(e.target.value)}
              disabled={saving}
              placeholder={t.vehicleLabelPlaceholder}
            />
            <label className="mt-3 flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={usePersonalCar}
                onChange={(e) => setUsePersonalCar(e.target.checked)}
                disabled={saving}
              />
              <span>
                <span className="text-sm font-medium text-zinc-900">{t.usePersonalCar}</span>
                <span className="mt-0.5 block text-xs text-zinc-500">{t.usePersonalCarHint}</span>
              </span>
            </label>
          </EntitySection>

          <div className="flex justify-end">
            <button type="button" className="btn-primary" disabled={saving || !userId} onClick={() => void save()}>
              {saving ? t.saving : t.save}
            </button>
          </div>
        </div>
      )}
    </PageShell>
  );
}

function ReadOnly({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs font-medium text-zinc-500">{label}</div>
      <div className="mt-0.5 text-sm text-zinc-800">{value || "—"}</div>
    </div>
  );
}
