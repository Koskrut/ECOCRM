import { apiHttp } from "../client";

export type RoutePoint = {
  id: string;
  ownerId: string;
  label: string;
  addressText: string | null;
  lat: number;
  lng: number;
  radiusM: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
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
  completeGpsLat: number | null;
  completeGpsLng: number | null;
  completeGpsAccuracyM: number | null;
  completeDistanceToPlannedM: number | null;
  createdAt: string;
  updatedAt: string;
};

export const routeErrandsApi = {
  listPoints: async (
    ownerId?: string | null,
    includeArchived = false,
  ): Promise<{ points: RoutePoint[] }> => {
    const res = await apiHttp.get<{ points: RoutePoint[] }>("/route-errands/points", {
      params: {
        ...(ownerId ? { ownerId } : {}),
        ...(includeArchived ? { includeArchived: "1" } : {}),
      },
    } as never);
    return res.data;
  },

  createPoint: async (body: {
    ownerId?: string;
    label: string;
    addressText?: string | null;
    lat: number;
    lng: number;
    radiusM?: number;
  }): Promise<{ point: RoutePoint }> => {
    const res = await apiHttp.post<{ point: RoutePoint }>("/route-errands/points", body);
    return res.data;
  },

  updatePoint: async (
    id: string,
    body: {
      label?: string;
      addressText?: string | null;
      lat?: number;
      lng?: number;
      radiusM?: number;
    },
  ): Promise<{ point: RoutePoint }> => {
    const res = await apiHttp.patch<{ point: RoutePoint }>(
      `/route-errands/points/${encodeURIComponent(id)}`,
      body,
    );
    return res.data;
  },

  archivePoint: async (id: string): Promise<{ point: RoutePoint }> => {
    const res = await apiHttp.delete<{ point: RoutePoint }>(
      `/route-errands/points/${encodeURIComponent(id)}`,
    );
    return res.data;
  },

  listForDay: async (
    date: string,
    ownerId?: string | null,
  ): Promise<{ errands: RouteErrandStop[] }> => {
    const res = await apiHttp.get<{ errands: RouteErrandStop[] }>("/route-errands", {
      params: { date, ...(ownerId ? { ownerId } : {}) },
    } as never);
    return res.data;
  },

  addToDay: async (
    date: string,
    body: { ownerId?: string; kind?: "POINT" | "HOME"; routePointId?: string; label?: string },
  ): Promise<{ errand: RouteErrandStop }> => {
    const res = await apiHttp.post<{ errand: RouteErrandStop }>(
      "/route-errands",
      body,
      { params: { date } } as never,
    );
    return res.data;
  },

  remove: async (id: string): Promise<{ ok: true }> => {
    const res = await apiHttp.delete<{ ok: true }>(`/route-errands/${encodeURIComponent(id)}`);
    return res.data;
  },

  complete: async (
    id: string,
    body?: {
      completedAt?: string;
      gps?: { lat?: number; lng?: number; accuracyM?: number } | null;
    },
  ): Promise<{ errand: RouteErrandStop }> => {
    const res = await apiHttp.post<{ errand: RouteErrandStop }>(
      `/route-errands/${encodeURIComponent(id)}/complete`,
      body ?? {},
    );
    return res.data;
  },

  uncomplete: async (id: string): Promise<{ errand: RouteErrandStop }> => {
    const res = await apiHttp.post<{ errand: RouteErrandStop }>(
      `/route-errands/${encodeURIComponent(id)}/uncomplete`,
      {},
    );
    return res.data;
  },
};
