"use client";

import { useCallback, useEffect, useState } from "react";
import { EntitySection } from "@/components/sections/EntitySection";
import { useToast } from "@/components/feedback";
import { getUserFriendlyApiError } from "@/lib/api/errors";
import { routeErrandsApi, type RoutePoint } from "@/lib/api/resources/route-errands";
import { RouteAddressInput } from "./RouteAddressInput";
import { useRouteAddressField } from "./useRouteAddressField";

type Props = {
  ownerId: string;
  mapsApiKey: string | null;
  mapsHint: string | null;
  disabled?: boolean;
};

export function EmployeeRoutePointsSection({
  ownerId,
  mapsApiKey,
  mapsHint,
  disabled,
}: Props) {
  const { pushToast } = useToast();
  const [points, setPoints] = useState<RoutePoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [label, setLabel] = useState("");
  const [saving, setSaving] = useState(false);
  const address = useRouteAddressField(mapsApiKey, true);

  const reload = useCallback(async () => {
    if (!ownerId) return;
    setLoading(true);
    try {
      const res = await routeErrandsApi.listPoints(ownerId);
      setPoints(res.points);
    } catch (e) {
      pushToast(getUserFriendlyApiError(e), "error");
    } finally {
      setLoading(false);
    }
  }, [ownerId, pushToast]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const addPoint = async () => {
    const name = label.trim();
    const lat = Number(address.lat.replace(",", "."));
    const lng = Number(address.lng.replace(",", "."));
    if (!name) {
      pushToast("Вкажіть назву точки (Пошта, Школа…)", "error");
      return;
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      pushToast("Оберіть адресу зі списку, щоб були координати", "error");
      return;
    }
    setSaving(true);
    try {
      await routeErrandsApi.createPoint({
        ownerId,
        label: name,
        addressText: address.label.trim() || null,
        lat,
        lng,
      });
      setLabel("");
      address.reset({ label: "", lat: "", lng: "" });
      await reload();
      pushToast("Точку збережено", "success");
    } catch (e) {
      pushToast(getUserFriendlyApiError(e), "error");
    } finally {
      setSaving(false);
    }
  };

  const archive = async (id: string) => {
    setSaving(true);
    try {
      await routeErrandsApi.archivePoint(id);
      await reload();
    } catch (e) {
      pushToast(getUserFriendlyApiError(e), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <EntitySection title="Точки маршруту (не клієнти)">
      <p className="text-xs text-zinc-500">
        Пошта, школа тощо — один раз з адресою. У план дня додаються окремо й не рахуються як
        візити, але входять у кілометри палива.
      </p>
      {loading ? <p className="mt-2 text-xs text-zinc-500">Завантаження…</p> : null}
      <ul className="mt-2 space-y-1.5">
        {points.map((p) => (
          <li
            key={p.id}
            className="flex items-start justify-between gap-2 rounded-md border border-zinc-200 bg-white px-2.5 py-2 text-sm"
          >
            <div className="min-w-0">
              <div className="font-medium text-zinc-900">{p.label}</div>
              <div className="truncate text-xs text-zinc-500">
                {p.addressText || `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`}
              </div>
            </div>
            <button
              type="button"
              className="shrink-0 text-xs text-zinc-500 hover:text-red-600"
              disabled={disabled || saving}
              onClick={() => void archive(p.id)}
            >
              Архів
            </button>
          </li>
        ))}
        {!loading && points.length === 0 ? (
          <li className="text-xs text-zinc-500">Ще немає точок</li>
        ) : null}
      </ul>

      <div className="mt-3 space-y-2 rounded-md border border-dashed border-zinc-300 p-3">
        <div>
          <label className="block text-xs font-medium text-zinc-700">Назва</label>
          <input
            className="mt-0.5 w-full rounded-md border border-zinc-200 px-2 py-1.5 text-sm"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            disabled={disabled || saving}
            placeholder="Нова пошта, Школа…"
          />
        </div>
        <RouteAddressInput
          label="Адреса"
          placeholder="Почніть вводити адресу"
          value={address.label}
          disabled={disabled || saving}
          mapsApiKey={mapsApiKey}
          mapsConfigHint={mapsHint}
          suggestionsOpen={address.suggestionsOpen}
          suggestions={address.suggestions}
          lookupLoading={address.lookupLoading}
          geocodeLoading={address.geocodeLoading}
          error={address.error}
          addressHint={address.hint}
          onChange={address.onLabelChange}
          onFocus={address.onFocus}
          onBlur={address.onBlur}
          onSelectSuggestion={(s) => void address.selectSuggestion(s)}
          statusSearching="Пошук…"
          statusGeocoding="Геокодування…"
        />
        <button
          type="button"
          className="rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
          disabled={disabled || saving}
          onClick={() => void addPoint()}
        >
          Додати точку
        </button>
      </div>
    </EntitySection>
  );
}
