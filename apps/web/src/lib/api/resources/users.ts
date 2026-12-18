import { apiHttp } from "../client";

export type UserRole = "ADMIN" | "LEAD" | "MANAGER" | "WAREHOUSE" | "USER";

export type UserEmployeeFieldProfile = {
  fuelLitersPer100km?: number;
  fuelPricePerLiter?: string | number | null;
  vehicleLabel?: string | null;
  usePersonalCar?: boolean;
};

export type UserPayrollProfile = {
  baseSalaryUah?: string | number;
  amortizationUahPerKm?: string | number;
  bonusThresholdUsd?: string | number | null;
  bonusPercentUpTo?: string | number | null;
  bonusPercentAbove?: string | number | null;
};

export type UserEquipmentItem = {
  id: string;
  name: string;
  serialNumber?: string | null;
  createdAt?: string;
};

export type User = {
  id: string;
  email: string;
  username?: string | null;
  fullName?: string | null;
  birthDate?: string | null;
  role: UserRole;
  isActive?: boolean;
  dismissedAt?: string | null;
  createdAt?: string;
  routeStartLat?: number | null;
  routeStartLng?: number | null;
  routeEndLat?: number | null;
  routeEndLng?: number | null;
  routeStartLabel?: string | null;
  routeEndLabel?: string | null;
  leadId?: string | null;
  fieldProfile?: UserEmployeeFieldProfile | null;
  payrollProfile?: UserPayrollProfile | null;
  equipment?: UserEquipmentItem[];
};

export type DismissImpact = {
  openTasks: number;
  pendingCallQueueItems: number;
  openConversations: number;
  directReports: number;
  warehouses: number;
};

export type CreateUserPayload = {
  email: string;
  fullName?: string | null;
  birthDate?: string | null;
  username?: string;
  password: string;
  role: UserRole;
  isActive?: boolean;
};

export type UpdateSelfPayload = {
  fullName?: string;
  birthDate?: string | null;
  password?: string;
  routeStartLat?: number | null;
  routeStartLng?: number | null;
  routeEndLat?: number | null;
  routeEndLng?: number | null;
  routeStartLabel?: string | null;
  routeEndLabel?: string | null;
  vehicleLabel?: string | null;
  usePersonalCar?: boolean;
};

export type UpdateUserPayload = {
  email?: string;
  fullName?: string | null;
  birthDate?: string | null;
  username?: string | null;
  password?: string;
  routeStartLat?: number | null;
  routeStartLng?: number | null;
  routeEndLat?: number | null;
  routeEndLng?: number | null;
  routeStartLabel?: string | null;
  routeEndLabel?: string | null;
  leadId?: string | null;
  fuelLitersPer100km?: number;
  fuelPricePerLiter?: number | null;
  vehicleLabel?: string | null;
  usePersonalCar?: boolean;
  baseSalaryUah?: number;
  amortizationUahPerKm?: number;
  bonusThresholdUsd?: number | null;
  bonusPercentUpTo?: number | null;
  bonusPercentAbove?: number | null;
};

export const usersApi = {
  list: async (): Promise<User[]> => {
    const res = await apiHttp.get<{ items?: User[] } | User[]>("/users");
    const data = res.data;
    return Array.isArray(data) ? data : (data?.items ?? []);
  },

  get: async (id: string): Promise<User> => {
    const res = await apiHttp.get<{ user: User }>(`/users/${id}`);
    return res.data.user;
  },

  create: async (payload: CreateUserPayload): Promise<User> => {
    const res = await apiHttp.post<{ user: User }>("/users", payload);
    return res.data.user;
  },

  update: async (id: string, payload: UpdateUserPayload): Promise<User> => {
    const res = await apiHttp.patch<{ user: User }>(`/users/${id}`, payload);
    return res.data.user;
  },

  updateSelf: async (payload: UpdateSelfPayload): Promise<User> => {
    const res = await apiHttp.patch<{ user: User }>("/users/me", payload);
    return res.data.user;
  },

  createEquipment: async (
    userId: string,
    payload: { name: string; serialNumber?: string | null },
  ): Promise<UserEquipmentItem> => {
    const res = await apiHttp.post<{ item: UserEquipmentItem }>(`/users/${userId}/equipment`, payload);
    return res.data.item;
  },

  updateEquipment: async (
    userId: string,
    itemId: string,
    payload: { name: string; serialNumber?: string | null },
  ): Promise<UserEquipmentItem> => {
    const res = await apiHttp.patch<{ item: UserEquipmentItem }>(
      `/users/${userId}/equipment/${itemId}`,
      payload,
    );
    return res.data.item;
  },

  removeEquipment: async (userId: string, itemId: string): Promise<void> => {
    await apiHttp.delete(`/users/${userId}/equipment/${itemId}`);
  },

  updateRole: async (id: string, role: UserRole): Promise<User> => {
    const res = await apiHttp.patch<{ user: User }>(`/users/${id}/role`, { role });
    return res.data.user;
  },

  dismissImpact: async (id: string): Promise<DismissImpact> => {
    const res = await apiHttp.get<DismissImpact>(`/users/${id}/dismiss-impact`);
    return res.data;
  },

  dismiss: async (id: string): Promise<User> => {
    const res = await apiHttp.post<{ user: User }>(`/users/${id}/dismiss`);
    return res.data.user;
  },

  restore: async (id: string): Promise<User> => {
    const res = await apiHttp.post<{ user: User }>(`/users/${id}/restore`);
    return res.data.user;
  },

  remove: async (id: string): Promise<void> => {
    await apiHttp.delete(`/users/${id}`);
  },
};
