"use client";

import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/components/feedback";
import { getUserFriendlyApiError } from "@/lib/api/errors";
import {
  routeErrandsApi,
  type RouteErrandStop,
  type RoutePoint,
} from "@/lib/api/resources/route-errands";

type Props = {
  date: string;
  ownerId?: string | null;
  /** When set, only the signed-in manager can mark complete. */
  canComplete: boolean;
  onChanged?: () => void;
};

export function DayErrandsPanel({ date, ownerId, canComplete, onChanged }: Props) {
  const { pushToast } = useToast();
  const [errands, setErrands] = useState<RouteErrandStop[]>([]);
  const [points, setPoints] = useState<RoutePoint[]>([]);
  const [busy, setBusy] = useState(false);
  const [pickId, setPickId] = useState("");

  const reload = useCallback(async () => {
    try {
      const [e, p] = await Promise.all([
        routeErrandsApi.listForDay(date, ownerId),
        routeErrandsApi.listPoints(ownerId),
      ]);
      setErrands(e.errands);
      setPoints(p.points);
    } catch (err) {
      pushToast(getUserFriendlyApiError(err), "error");
    }
  }, [date, ownerId, pushToast]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const addPoint = async () => {
    if (!pickId) return;
    setBusy(true);
    try {
      await routeErrandsApi.addToDay(date, {
        ownerId: ownerId || undefined,
        kind: "POINT",
        routePointId: pickId,
      });
      setPickId("");
      await reload();
      onChanged?.();
    } catch (err) {
      pushToast(getUserFriendlyApiError(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const addHome = async () => {
    setBusy(true);
    try {
      await routeErrandsApi.addToDay(date, {
        ownerId: ownerId || undefined,
        kind: "HOME",
      });
      await reload();
      onChanged?.();
    } catch (err) {
      pushToast(getUserFriendlyApiError(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const complete = async (id: string) => {
    setBusy(true);
    try {
      await routeErrandsApi.complete(id, { completedAt: new Date().toISOString() });
      await reload();
      onChanged?.();
    } catch (err) {
      pushToast(getUserFriendlyApiError(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    try {
      await routeErrandsApi.remove(id);
      await reload();
      onChanged?.();
    } catch (err) {
      pushToast(getUserFriendlyApiError(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-zinc-200 bg-zinc-50/80 p-3">
      <div className="text-sm font-semibold text-zinc-900">Точки маршруту</div>
      <p className="mt-0.5 text-[11px] text-zinc-500">
        Пошта / школа / дім серед дня — не візити, але в кілометри палива.
      </p>
      <ul className="mt-2 space-y-1.5">
        {errands.map((e) => (
          <li
            key={e.id}
            className="flex items-center justify-between gap-2 rounded-md border border-zinc-200 bg-white px-2 py-1.5 text-xs"
          >
            <div className="min-w-0">
              <span className="font-medium text-zinc-800">{e.label}</span>
              {e.kind === "HOME" ? (
                <span className="ml-1 text-zinc-400">· дім</span>
              ) : null}
              {e.completedAt ? (
                <span className="ml-1 text-emerald-700">· був</span>
              ) : (
                <span className="ml-1 text-amber-700">· у плані</span>
              )}
              {e.completeGpsVerification &&
              e.completeGpsVerification !== "VERIFIED" &&
              e.completeGpsVerification !== "NEARBY_WARNING" ? (
                <span className="ml-1 text-amber-600">· GPS?</span>
              ) : null}
            </div>
            <div className="flex shrink-0 gap-1">
              {canComplete && !e.completedAt ? (
                <button
                  type="button"
                  className="rounded px-1.5 py-0.5 text-emerald-700 hover:bg-emerald-50"
                  disabled={busy}
                  onClick={() => void complete(e.id)}
                >
                  Був
                </button>
              ) : null}
              <button
                type="button"
                className="rounded px-1.5 py-0.5 text-zinc-500 hover:bg-zinc-100"
                disabled={busy}
                onClick={() => void remove(e.id)}
              >
                ✕
              </button>
            </div>
          </li>
        ))}
        {errands.length === 0 ? (
          <li className="text-[11px] text-zinc-500">Немає точок на цей день</li>
        ) : null}
      </ul>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <select
          className="min-w-[10rem] flex-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs"
          value={pickId}
          onChange={(e) => setPickId(e.target.value)}
          disabled={busy}
        >
          <option value="">Додати точку…</option>
          {points.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="rounded-md bg-zinc-900 px-2 py-1 text-xs text-white disabled:opacity-50"
          disabled={busy || !pickId}
          onClick={() => void addPoint()}
        >
          Додати
        </button>
        <button
          type="button"
          className="rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs text-zinc-700 disabled:opacity-50"
          disabled={busy}
          onClick={() => void addHome()}
        >
          Дім серед дня
        </button>
      </div>
    </div>
  );
}
