import type { AttributionSnapshot } from "@/lib/attribution";
import { readMetaClickIds, trackStoreAddToCart } from "@/lib/meta-promo";
import { trackEvent } from "@/lib/tracking";
import { getTelegramCabinetToken, getTelegramStoreToken } from "@/lib/telegram-session";

const API = "/api/store";

/**
 * Cart/checkout: Mini App JWT (store_tg) so bot cart + order notify still work.
 * Cabinet (/me, orders, …): prefer sessionStorage cabinet token — Telegram WebView
 * often drops the httpOnly store_token cookie; cookie still works as fallback via proxy.
 */
function storeAuthHeaders(path: string, extra?: Record<string, string>): HeadersInit {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (typeof window === "undefined") return headers;
  const pathname = path.split("?")[0] || path;
  const needsTelegramCart =
    pathname === "/cart" ||
    pathname.startsWith("/cart/") ||
    pathname === "/checkout" ||
    pathname.startsWith("/checkout/");
  const tgToken = getTelegramStoreToken();
  const cabinetToken = getTelegramCabinetToken();
  if (needsTelegramCart) {
    if (tgToken) headers.Authorization = `Bearer ${tgToken}`;
    return headers;
  }
  // Cabinet routes: store JWT, or the Mini App JWT when the cookie never stuck.
  if (cabinetToken) headers.Authorization = `Bearer ${cabinetToken}`;
  else if (tgToken) headers.Authorization = `Bearer ${tgToken}`;
  return headers;
}

async function api<T>(
  path: string,
  opts?: { method?: string; body?: unknown },
): Promise<T> {
  const res = await fetch(API + path, {
    method: opts?.method ?? "GET",
    credentials: "include",
    headers: storeAuthHeaders(
      path,
      opts?.body ? { "Content-Type": "application/json" } : undefined,
    ),
    body: opts?.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: res.statusText }));
    throw new Error(formatApiError(err, res.statusText));
  }
  return res.json() as Promise<T>;
}

function formatApiError(err: unknown, fallback: string): string {
  if (!err || typeof err !== "object") return fallback || "Request failed";
  const message = (err as { message?: unknown }).message;
  if (typeof message === "string" && message.trim()) return message;
  if (Array.isArray(message)) {
    const text = message.filter((part) => typeof part === "string" && part.trim()).join(". ");
    if (text) return text;
  }
  return fallback || "Request failed";
}

export type Product = {
  id: string;
  sku: string;
  name: string;
  unit: string;
  basePrice: number;
  inStock: boolean;
  primaryImageUrl: string | null;
  primaryImageId: string | null;
  /** Public specs (internal workbook keys like fill_status are stripped by the API). */
  characteristics?: Record<string, unknown> | null;
};

export type CartItem = {
  id: string;
  productId: string;
  sku: string;
  name: string;
  unit: string;
  primaryImageId?: string | null;
  characteristics?: Record<string, unknown> | null;
  qty: number;
  price: number;
  lineTotal: number;
};

export type CartSpendPromo = {
  thresholdUsd: number;
  discountPerStepUsd: number;
  steps: number;
};

export type Cart = {
  id: string | null;
  uahPerUsd: number;
  items: CartItem[];
  /** Merchandise in USD, before the spend promo. */
  subtotal: number;
  /** USD taken off for every full promo tier. */
  discountAmount?: number;
  /** USD to pay after the spend promo. */
  total?: number;
  spendPromo?: CartSpendPromo;
};

export async function getProducts(params?: {
  search?: string;
  category?: string;
  subcategory?: string;
  page?: number;
  pageSize?: number;
}) {
  const q = new URLSearchParams();
  if (params?.search) q.set("search", params.search);
  if (params?.category) q.set("category", params.category);
  if (params?.subcategory) q.set("subcategory", params.subcategory);
  if (params?.page) q.set("page", String(params.page));
  if (params?.pageSize) q.set("pageSize", String(params.pageSize));
  return api<{
    uahPerUsd: number;
    items: Product[];
    total: number;
    page: number;
    pageSize: number;
  }>("/products" + (q.toString() ? "?" + q.toString() : ""));
}

/** Distinct `subcategory_name` values for products in a SKU group (e.g. category "01"). */
export async function getSubcategoryFacets(category: string): Promise<string[]> {
  const q = new URLSearchParams({ category });
  const res = await api<{ items: string[] }>("/products/facets?" + q.toString());
  return res.items ?? [];
}

export async function getProduct(id: string) {
  const res = await fetch(API + "/products/" + encodeURIComponent(id), {
    credentials: "include",
    headers: storeAuthHeaders("/products/" + id),
  });
  if (res.status === 404) {
    throw new Error("Товар не знайдено");
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: res.statusText }));
    throw new Error((err as { message?: string }).message ?? "Request failed");
  }
  return res.json() as Promise<{
    uahPerUsd: number;
    product: Product;
  }>;
}

export async function getCart(sessionId?: string): Promise<Cart> {
  const q = sessionId ? "?sessionId=" + encodeURIComponent(sessionId) : "";
  return api<Cart>("/cart" + q);
}

/** Move guest localStorage cart lines into the signed Telegram `tg:` cart. */
export async function mergeGuestCartIntoTelegram(fromSessionId: string): Promise<Cart> {
  return api<Cart>("/cart/merge-session", {
    method: "POST",
    body: { fromSessionId },
  });
}

export async function addToCart(productId: string, qty: number, sessionId?: string) {
  const addedQty = Math.max(1, Math.floor(Number(qty) || 1));
  const eventId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `atc-${Date.now()}`;
  const click = typeof window === "undefined" ? {} : readMetaClickIds();
  const cart = await api<Cart>("/cart/items", {
    method: "POST",
    body: {
      productId,
      qty: addedQty,
      sessionId,
      metaEventId: eventId,
      eventSourceUrl: typeof window === "undefined" ? undefined : window.location.href,
      ...click,
    },
  });
  const line = cart.items.find((item) => item.productId === productId);
  trackEvent("add_to_cart", {
    item_id: productId,
    item_name: line?.name,
    sku: line?.sku,
    quantity: addedQty,
    price: line?.price,
    currency: "USD",
  });
  if (line) {
    void trackStoreAddToCart({
      eventId,
      value: Math.round(line.price * addedQty * 100) / 100,
      currency: "USD",
      contentId: line.sku || line.productId,
      contentName: line.name,
      quantity: addedQty,
      itemPrice: line.price,
    });
  }
  return cart;
}

export async function updateCartItem(itemId: string, qty: number, sessionId?: string) {
  const body = sessionId ? { qty, sessionId } : { qty };
  return api<Cart>(`/cart/items/${itemId}`, { method: "PATCH", body });
}

export async function removeCartItem(itemId: string, sessionId?: string) {
  const opts: { method: string; body?: { sessionId: string } } = { method: "DELETE" };
  if (sessionId) opts.body = { sessionId };
  return api<Cart>(`/cart/items/${itemId}`, opts);
}

export type CheckoutDeliveryData =
  | { profileId: string }
  | {
      recipientType: "PERSON" | "COMPANY";
      deliveryType: "WAREHOUSE" | "POSTOMAT" | "ADDRESS";
      cityRef: string;
      cityName?: string;
      warehouseRef?: string;
      warehouseName?: string;
      warehouseNumber?: string;
      warehouseType?: string;
      streetRef?: string;
      streetName?: string;
      building?: string;
      flat?: string;
      firstName?: string;
      lastName?: string;
      middleName?: string;
      recipientName?: string;
      recipientPhone?: string;
      phone?: string;
      companyName?: string;
      edrpou?: string;
      contactPersonFirstName?: string;
      contactPersonLastName?: string;
      contactPersonMiddleName?: string;
      contactPersonPhone?: string;
      saveAsProfile?: boolean;
      profileLabel?: string;
    };

export async function checkout(body: {
  phone: string;
  firstName: string;
  lastName?: string;
  email?: string;
  comment?: string;
  password?: string;
  region: string;
  deliveryMethod: string;
  deliveryData?: CheckoutDeliveryData | null;
  paymentMethod?: string;
  sessionId?: string;
  fbp?: string;
  fbc?: string;
  fbclid?: string;
  attribution?: AttributionSnapshot;
  eventSourceUrl?: string;
}) {
  return api<{
    orderId: string;
    orderNumber: string;
    contactId: string;
    setPasswordToken: string | null;
    alreadyHadAccount: boolean;
    orderPayToken: string;
    value: number;
    currency: string;
    contents?: Array<{ id: string; quantity: number; itemPrice?: number }>;
  }>("/checkout", { method: "POST", body });
}

export async function createCheckoutPaymentLink(token: string) {
  return api<{ publicToken: string; payPath: string }>("/checkout/payment-link", {
    method: "POST",
    body: { token },
  });
}

export async function getCheckoutRegions() {
  return api<{ items: string[] }>("/checkout/regions");
}

export type NpCityItem = {
  ref: string;
  description: string;
  areaDescription?: string | null;
  region?: string | null;
};

/**
 * Підпис без дублікатів: description вже може містити "(область)" —
 * додаємо район/область тільки якщо їх ще немає в тексті.
 */
export function npCityDisplayLabel(c: NpCityItem): string {
  const d = (c.description ?? "").trim();
  const lower = d.toLowerCase();
  const parts: string[] = [d];
  const ad = (c.areaDescription ?? "").trim();
  if (ad && !lower.includes(ad.toLowerCase())) parts.push(ad);
  const reg = (c.region ?? "").trim();
  const regNorm = reg.replace(/\s*область\s*$/i, "").replace(/\s*обл\.?\s*$/i, "").trim();
  if (reg && !lower.includes(regNorm.toLowerCase())) parts.push(reg);
  return parts.join(", ");
}

export async function getNpCities(q: string, limit = 20) {
  const params = new URLSearchParams({ q: q.trim() });
  if (limit) params.set("limit", String(limit));
  return api<{ status: string; items: NpCityItem[]; message?: string }>(
    "/np/cities?" + params.toString(),
  );
}

export async function getNpWarehouses(cityRef: string, q: string, type?: "WAREHOUSE" | "POSTOMAT", limit = 30) {
  const params = new URLSearchParams({ cityRef: cityRef.trim(), q: q.trim() });
  if (type) params.set("type", type);
  if (limit) params.set("limit", String(limit));
  return api<{
    status: string;
    items: Array<{ ref: string; description: string; number?: string }>;
    message?: string;
  }>("/np/warehouses?" + params.toString());
}

export async function getNpStreets(
  cityRef: string,
  q: string,
  limit = 20,
  browse?: boolean,
) {
  const params = new URLSearchParams({ cityRef: cityRef.trim(), q: q.trim() });
  if (limit) params.set("limit", String(limit));
  if (browse) params.set("browse", "1");
  return api<{
    status: string;
    items: Array<{ ref: string; street: string }>;
    message?: string;
  }>("/np/streets?" + params.toString());
}

export type ShippingProfile = {
  id: string;
  label: string;
  isDefault: boolean;
  cityRef: string | null;
  cityName: string | null;
  warehouseRef: string | null;
  warehouseNumber: string | null;
  warehouseType: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
};

export async function getMyShippingProfiles() {
  return api<{ items: ShippingProfile[] }>("/me/shipping-profiles");
}

export async function login(phone: string, password: string) {
  const res = await fetch("/api/auth/store-login", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone, password }),
  });
  const data = (await res.json()) as { message?: string; __debug?: unknown; customer?: unknown };
  if (!res.ok) {
    const e = new Error(data.message ?? "Login failed");
    (e as Error & { __debug?: unknown }).__debug = data.__debug;
    throw e;
  }
  return data as { customer: { customerId: string; contactId: string } };
}

function mapStoreRegisterError(apiMessage: string | undefined): string {
  if (!apiMessage) return "Помилка реєстрації";
  if (apiMessage === "An account already exists for this phone number") {
    return "Обліковий запис з цим номером уже є. Увійдіть або скиньте пароль на сторінці входу.";
  }
  if (apiMessage === "Invalid phone number") {
    return "Невірний номер телефону";
  }
  return apiMessage;
}

export async function register(body: {
  phone: string;
  password: string;
  firstName?: string;
  lastName?: string;
  email?: string;
}) {
  const res = await fetch("/api/auth/store-register", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(mapStoreRegisterError((data as { message?: string }).message));
  }
  return data as { customer: { customerId: string; contactId: string } };
}

export async function getMe() {
  return api<{
    contactId: string;
    firstName: string;
    lastName: string;
    phone: string;
    email: string | null;
    region: string | null;
    telegramLinked: boolean;
    telegramUsername: string | null;
  }>("/me");
}

export async function patchMe(body: {
  firstName?: string;
  lastName?: string;
  email?: string | null;
  region?: string | null;
}) {
  return api<Awaited<ReturnType<typeof getMe>>>("/me", {
    method: "PATCH",
    body,
  });
}

export type CabinetOrderTtn = {
  documentNumber: string;
  statusText: string | null;
  estimatedDeliveryDate: string | null;
};

export async function getOrders(page = 1, pageSize = 20) {
  const q = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  return api<{
    items: Array<{
      id: string;
      orderNumber: string;
      status: string;
      currency: string;
      exchangeRate: number | null;
      totalAmount: number;
      paidAmount: number;
      debtAmount: number;
      deliveryMethod: string | null;
      paymentMethod: string | null;
      createdAt: string;
    }>;
    total: number;
    page: number;
    pageSize: number;
  }>("/orders?" + q.toString());
}

export async function getOrder(id: string) {
  return api<{
    id: string;
    orderNumber: string;
    status: string;
    currency: string;
    exchangeRate: number | null;
    totalAmount: number;
    paidAmount: number;
    debtAmount: number;
    deliveryMethod: string | null;
    paymentMethod: string | null;
    deliveryData: unknown;
    comment: string | null;
    createdAt: string;
    ttn: CabinetOrderTtn | null;
    items: Array<{
      id: string;
      productId: string;
      sku: string;
      name: string;
      unit: string;
      qty: number;
      price: number;
      lineTotal: number;
    }>;
  }>("/orders/" + id);
}

export async function createCabinetOrderPaymentLink(orderId: string) {
  return api<{ publicToken: string; payPath: string }>(
    "/orders/" + encodeURIComponent(orderId) + "/payment-link",
    { method: "POST" },
  );
}

export async function deleteShippingProfile(profileId: string) {
  return api<{ ok: boolean }>("/me/shipping-profiles/" + encodeURIComponent(profileId), {
    method: "DELETE",
  });
}

export async function getPayments(page = 1, pageSize = 20) {
  const q = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  return api<{
    items: Array<{
      id: string;
      orderId: string;
      orderNumber: string | null;
      amount: number;
      currency: string;
      paidAt: string;
      status: string;
    }>;
    total: number;
    page: number;
    pageSize: number;
  }>("/payments?" + q.toString());
}

export async function getTelegramLink() {
  return api<{ link: string; code: string; expiresAt: string }>(
    "/me/telegram/link",
    { method: "POST" },
  );
}

export type StoreConfig = {
  /** Mirrors CRM settings; optional on storefront responses. */
  publicStoreUrl?: string;
  analytics?: {
    gaId?: string;
    gtmId?: string;
    metaPixelId?: string;
  };
  theme?: { primary?: string; primaryHover?: string; surface?: string; border?: string };
  banners?: Array<{
    id: string;
    title: string;
    subtitle?: string;
    ctaText?: string;
    ctaHref?: string;
    imageUrl?: string;
    order: number;
  }>;
  contact?: { companyName?: string; address?: string; phone?: string; email?: string };
  /** @username без @, з STORE_TELEGRAM_BOT_USERNAME. */
  telegramBotUsername?: string;
  /** Базовий URL CRM для /pay/[token] (без слеша в кінці). */
  crmPayPageUrl?: string;
};

export async function getStoreConfig(): Promise<StoreConfig> {
  try {
    return await api<StoreConfig>("/config");
  } catch {
    return {};
  }
}
