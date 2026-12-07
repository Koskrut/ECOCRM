import { apiFetch } from "@/lib/api";

export type RoutePoint = {
  id: string;
  ownerId: string;
  label: string;
  addressText: string | null;
  lat: number;
  lng: number;
  radiusM: number;
  archivedAt: string | null;
};

export type RouteErrandStop = {
  id: string;
  ownerId: string;
  date: string;
  kind: "POINT" | "HOME";
  routePointId: string | null;
  label: string;
  addressText: string | null;
  lat: number;
  lng: number;
  radiusM: number;
  position: number;
  completedAt: string | null;
  completeGpsVerification: string | null;
};

export const routeErrandsApi = {
  listPoints: (token: string, ownerId?: string) => {
    const qs = ownerId ? `?ownerId=${encodeURIComponent(ownerId)}` : "";
    return apiFetch<{ points: RoutePoint[] }>(`/route-errands/points${qs}`, { token });
  },

  createPoint: (
    token: string,
    body: { label: string; addressText?: string | null; lat: number; lng: number },
  ) =>
    apiFetch<{ point: RoutePoint }>("/route-errands/points", {
      method: "POST",
      body: JSON.stringify(body),
      token,
    }),

  archivePoint: (token: string, id: string) =>
    apiFetch<{ point: RoutePoint }>(`/route-errands/points/${encodeURIComponent(id)}`, {
      method: "DELETE",
      token,
    }),

  listForDay: (token: string, date: string, ownerId?: string) => {
    const qs = `date=${encodeURIComponent(date)}${ownerId ? `&ownerId=${encodeURIComponent(ownerId)}` : ""}`;
    return apiFetch<{ errands: RouteErrandStop[] }>(`/route-errands?${qs}`, { token });
  },

  addToDay: (
    token: string,
    date: string,
    body: { kind?: "POINT" | "HOME"; routePointId?: string; label?: string },
  ) =>
    apiFetch<{ errand: RouteErrandStop }>(
      `/route-errands?date=${encodeURIComponent(date)}`,
      { method: "POST", body: JSON.stringify(body), token },
    ),

  remove: (token: string, id: string) =>
    apiFetch<{ ok: true }>(`/route-errands/${encodeURIComponent(id)}`, {
      method: "DELETE",
      token,
    }),

  complete: (
    token: string,
    id: string,
    body?: {
      completedAt?: string;
      gps?: { lat?: number; lng?: number; accuracyM?: number } | null;
    },
  ) =>
    apiFetch<{ errand: RouteErrandStop }>(
      `/route-errands/${encodeURIComponent(id)}/complete`,
      { method: "POST", body: JSON.stringify(body ?? {}), token },
    ),
};
