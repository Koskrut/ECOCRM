"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkout,
  getCheckoutRegions,
  getMe,
  getMyShippingProfiles,
  getNpCities,
  getNpStreets,
  getNpWarehouses,
  npCityDisplayLabel,
  type CheckoutDeliveryData,
  type NpCityItem,
  type ShippingProfile,
} from "@/lib/api";
import { getCartSessionId } from "@/lib/cart-session";
import { formatPhoneDisplay, formatUaPhoneInput } from "@/lib/formatPhone";
import { Button } from "@/components/Button";
import { CartTotals } from "@/components/CartTotals";
import { useCart } from "@/context/CartContext";
import { useTelegramWebApp } from "@/context/TelegramWebAppContext";
import { getAttributionSnapshot } from "@/lib/attribution";
import { clearInitiateCheckout, prefetchMetaConversions, readMetaClickIds, reportInitiateCheckout, trackStorePurchase } from "@/lib/meta-promo";
import { assignStorePath, isTelegramMiniAppDocument } from "@/lib/telegram-nav";

const inputClass =
  "mt-1 w-full min-h-[48px] rounded-lg border border-[var(--border)] bg-white px-3 py-3 text-zinc-900 outline-none transition focus:border-[var(--primary)] focus:ring-1 focus:ring-[var(--primary)] sm:min-h-[44px] sm:py-2.5";

function preferredShippingProfile(items: ShippingProfile[]): ShippingProfile | undefined {
  return items.find((p) => p.isDefault) ?? items[0];
}

function revealCheckoutField(el: HTMLElement) {
  try {
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
  } catch {
    el.scrollIntoView();
  }
}

export default function CheckoutPage() {
  const telegram = useTelegramWebApp();
  const { cart, applyCart } = useCart();
  const errorAnchorRef = useRef<HTMLParagraphElement>(null);
  const isTelegramCheckout = telegram.isTelegram && Boolean(telegram.token);
  const telegramLoggedIn = isTelegramCheckout && telegram.loggedIn;
  const [phone, setPhone] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [comment, setComment] = useState("");
  const [password, setPassword] = useState("");
  const [region, setRegion] = useState("");
  const [checkoutRegions, setCheckoutRegions] = useState<string[]>([]);
  const [deliveryMethod, setDeliveryMethod] = useState<"PICKUP" | "NOVA_POSHTA">("PICKUP");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [placedOrder, setPlacedOrder] = useState<{
    orderNumber: string;
    href: string;
  } | null>(null);

  useEffect(() => {
    void prefetchMetaConversions();
  }, []);

  useEffect(() => {
    if (placedOrder || cart.items.length === 0) return;
    const contents = cart.items.map((item) => ({
      id: item.sku || item.productId,
      quantity: item.qty,
      itemPrice: item.price,
    }));
    void reportInitiateCheckout({
      value: cart.total ?? cart.subtotal,
      currency: "USD",
      contentIds: contents.map((item) => item.id),
      contents,
      numItems: contents.reduce((sum, item) => sum + item.quantity, 0),
      channel: isTelegramCheckout ? "telegram" : "website",
      eventSourceUrl: window.location.href,
    });
  }, [placedOrder, cart.items, cart.total, cart.subtotal, isTelegramCheckout]);

  const [loggedIn, setLoggedIn] = useState(false);
  const [shippingProfiles, setShippingProfiles] = useState<ShippingProfile[]>([]);
  const [profilesLoaded, setProfilesLoaded] = useState(false);
  const [npAddressMode, setNpAddressMode] = useState<"profile" | "new">("new");
  const [npProfileId, setNpProfileId] = useState("");
  const [npCityQuery, setNpCityQuery] = useState("");
  const [npCityOptions, setNpCityOptions] = useState<NpCityItem[]>([]);
  const [npCitySelected, setNpCitySelected] = useState<NpCityItem | null>(null);
  const [npWarehouseQuery, setNpWarehouseQuery] = useState("");
  const [npWarehouseOptions, setNpWarehouseOptions] = useState<Array<{ ref: string; description: string }>>([]);
  const [npWarehouseSelected, setNpWarehouseSelected] = useState<{ ref: string; description: string } | null>(null);
  const [npRecipientType, setNpRecipientType] = useState<"PERSON" | "COMPANY">("PERSON");
  const [npDeliveryType, setNpDeliveryType] = useState<"WAREHOUSE" | "POSTOMAT" | "ADDRESS">("WAREHOUSE");
  const [npRecipientLastName, setNpRecipientLastName] = useState("");
  const [npRecipientFirstName, setNpRecipientFirstName] = useState("");
  const [npRecipientMiddleName, setNpRecipientMiddleName] = useState("");
  const [npRecipientPhone, setNpRecipientPhone] = useState("");
  const [npRecipientLastNameDirty, setNpRecipientLastNameDirty] = useState(false);
  const [npRecipientFirstNameDirty, setNpRecipientFirstNameDirty] = useState(false);
  const [npRecipientPhoneDirty, setNpRecipientPhoneDirty] = useState(false);
  const [npStreetQuery, setNpStreetQuery] = useState("");
  const [npStreetOptions, setNpStreetOptions] = useState<Array<{ ref: string; street: string }>>([]);
  const [npStreetsSyncing, setNpStreetsSyncing] = useState(false);
  const [npStreetEmptyMessage, setNpStreetEmptyMessage] = useState<string | null>(null);
  const [npStreetSelected, setNpStreetSelected] = useState<{ ref: string; street: string } | null>(null);
  const [npBuilding, setNpBuilding] = useState("");
  const [npFlat, setNpFlat] = useState("");
  const [npCompanyName, setNpCompanyName] = useState("");
  const [npEdrpou, setNpEdrpou] = useState("");
  const [npContactPersonFirstName, setNpContactPersonFirstName] = useState("");
  const [npContactPersonLastName, setNpContactPersonLastName] = useState("");
  const [npContactPersonPhone, setNpContactPersonPhone] = useState("");
  const [npContactPersonFirstNameDirty, setNpContactPersonFirstNameDirty] = useState(false);
  const [npContactPersonLastNameDirty, setNpContactPersonLastNameDirty] = useState(false);
  const [npContactPersonPhoneDirty, setNpContactPersonPhoneDirty] = useState(false);
  const [npSaveAsProfile, setNpSaveAsProfile] = useState(false);
  const [npProfileLabel, setNpProfileLabel] = useState("");
  const [profileDropdownOpen, setProfileDropdownOpen] = useState(false);
  const profileDropdownRef = useRef<HTMLDivElement>(null);
  const npPrefillRef = useRef(false);

  useEffect(() => {
    if (!telegram.ready || !telegram.isTelegram) return;
    void telegram.refreshSession();
  }, [telegram.ready, telegram.isTelegram, telegram.refreshSession]);

  useEffect(() => {
    if (!telegram.ready) return;
    // Wait for Mini App initData → store_token before the first /me (matches Header).
    if (telegram.isTelegram && telegram.loading && !telegram.token) return;

    let cancelled = false;
    getMe()
      .then((me) => {
        if (cancelled) return;
        setLoggedIn(true);
        setFirstName((prev) => me.firstName?.trim() || prev);
        setLastName((prev) => me.lastName?.trim() || prev);
        setEmail((prev) => me.email?.trim() || prev);
        if (me.phone?.trim()) setPhone(formatUaPhoneInput(me.phone));
        const savedRegion = me.region?.trim();
        if (savedRegion) setRegion((prev) => prev.trim() || savedRegion);
      })
      .catch(() => {
        if (cancelled) return;
        if (!telegram.loggedIn) setLoggedIn(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    telegram.ready,
    telegram.isTelegram,
    telegram.loading,
    telegram.loggedIn,
    isTelegramCheckout,
    telegram.token,
    telegram.profile,
  ]);

  // Prefer CRM /me, then fall back to the Mini App session profile (incl. late exchange).
  useEffect(() => {
    if (!isTelegramCheckout || !telegram.profile) return;
    if (telegram.profile.phone) {
      setPhone((prev) => prev.trim() || formatUaPhoneInput(telegram.profile!.phone!));
    }
    if (telegram.profile.firstName) {
      setFirstName((prev) => prev.trim() || telegram.profile!.firstName!);
    }
    if (telegram.profile.lastName) {
      setLastName((prev) => prev.trim() || telegram.profile!.lastName!);
    }
    if (telegram.profile.region?.trim()) {
      setRegion((prev) => prev.trim() || telegram.profile!.region!.trim());
    }
    if (telegram.loggedIn) setLoggedIn(true);
  }, [isTelegramCheckout, telegram.loggedIn, telegram.profile]);

  useEffect(() => {
    getCheckoutRegions()
      .then((r) => setCheckoutRegions(r.items ?? []))
      .catch(() => setCheckoutRegions([]));
  }, []);

  useEffect(() => {
    const canLoad =
      loggedIn || (telegram.isTelegram && telegram.loggedIn && Boolean(telegram.token));
    if (!canLoad) {
      npPrefillRef.current = false;
      setProfilesLoaded(true);
      setShippingProfiles([]);
      return;
    }
    let cancelled = false;
    setProfilesLoaded(false);
    getMyShippingProfiles()
      .then((r) => {
        if (cancelled) return;
        const items = r.items ?? [];
        setShippingProfiles(items);
        const preferred = preferredShippingProfile(items);
        if (!preferred) {
          setNpAddressMode("new");
          setNpProfileId("");
          return;
        }
        setNpAddressMode("profile");
        setNpProfileId(preferred.id);
        if (!npPrefillRef.current) {
          npPrefillRef.current = true;
          setDeliveryMethod("NOVA_POSHTA");
        }
      })
      .catch(() => {
        if (cancelled) return;
        setShippingProfiles([]);
      })
      .finally(() => {
        if (!cancelled) setProfilesLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [loggedIn, telegram.isTelegram, telegram.loggedIn, telegram.token]);

  useEffect(() => {
    if (deliveryMethod !== "NOVA_POSHTA" || shippingProfiles.length === 0) return;
    if (npAddressMode === "new") return;
    if (!npProfileId || !shippingProfiles.some((p) => p.id === npProfileId)) {
      const preferred = preferredShippingProfile(shippingProfiles);
      if (!preferred) return;
      setNpAddressMode("profile");
      setNpProfileId(preferred.id);
    }
  }, [deliveryMethod, shippingProfiles, npProfileId, npAddressMode]);

  useEffect(() => {
    if (deliveryMethod !== "NOVA_POSHTA" || npAddressMode !== "new") return;
    if (npRecipientType === "PERSON") {
      if (!npRecipientPhoneDirty && npRecipientPhone !== phone) {
        setNpRecipientPhone(phone);
      }
      if (!npRecipientFirstNameDirty && npRecipientFirstName !== firstName) {
        setNpRecipientFirstName(firstName);
      }
      if (!npRecipientLastNameDirty && npRecipientLastName !== lastName) {
        setNpRecipientLastName(lastName);
      }
      return;
    }
    if (!npContactPersonPhoneDirty && npContactPersonPhone !== phone) {
      setNpContactPersonPhone(phone);
    }
    if (!npContactPersonFirstNameDirty && npContactPersonFirstName !== firstName) {
      setNpContactPersonFirstName(firstName);
    }
    if (!npContactPersonLastNameDirty && npContactPersonLastName !== lastName) {
      setNpContactPersonLastName(lastName);
    }
  }, [
    deliveryMethod,
    npAddressMode,
    npRecipientType,
    phone,
    firstName,
    lastName,
    npRecipientPhone,
    npRecipientFirstName,
    npRecipientLastName,
    npRecipientPhoneDirty,
    npRecipientFirstNameDirty,
    npRecipientLastNameDirty,
    npContactPersonPhone,
    npContactPersonFirstName,
    npContactPersonLastName,
    npContactPersonPhoneDirty,
    npContactPersonFirstNameDirty,
    npContactPersonLastNameDirty,
  ]);

  useEffect(() => {
    if (!profileDropdownOpen) return;
    const close = (e: MouseEvent) => {
      if (profileDropdownRef.current && !profileDropdownRef.current.contains(e.target as Node)) {
        setProfileDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [profileDropdownOpen]);

  const fetchCities = useCallback(() => {
    const q = npCityQuery.trim();
    if (q.length < 2) {
      setNpCityOptions([]);
      return;
    }
    getNpCities(q, 20)
      .then((r) => setNpCityOptions(r.items ?? []))
      .catch(() => setNpCityOptions([]));
  }, [npCityQuery]);

  useEffect(() => {
    const t = setTimeout(fetchCities, 300);
    return () => clearTimeout(t);
  }, [fetchCities]);

  const fetchWarehouses = useCallback(() => {
    if (!npCitySelected?.ref || (npDeliveryType !== "WAREHOUSE" && npDeliveryType !== "POSTOMAT")) {
      setNpWarehouseOptions([]);
      return;
    }
    const q = npWarehouseQuery.trim() || " ";
    getNpWarehouses(npCitySelected.ref, q, npDeliveryType, 30)
      .then((r) => setNpWarehouseOptions(r.items ?? []))
      .catch(() => setNpWarehouseOptions([]));
  }, [npCitySelected?.ref, npWarehouseQuery, npDeliveryType]);

  useEffect(() => {
    const t = setTimeout(fetchWarehouses, 300);
    return () => clearTimeout(t);
  }, [fetchWarehouses]);

  const fetchStreets = useCallback(() => {
    if (!npCitySelected?.ref || npDeliveryType !== "ADDRESS") {
      setNpStreetOptions([]);
      setNpStreetsSyncing(false);
      return;
    }
    const q = npStreetQuery.trim();
    if (q.length < 3) {
      setNpStreetOptions([]);
      setNpStreetsSyncing(false);
      return;
    }
    getNpStreets(npCitySelected.ref, q, 20)
      .then((r) => {
        const items = r.items ?? [];
        setNpStreetOptions(items);
        setNpStreetEmptyMessage(items.length === 0 && r.message ? r.message : null);
        if (r.status === "SYNCING") {
          setNpStreetsSyncing(true);
          setTimeout(() => fetchStreets(), 2500);
        } else {
          setNpStreetsSyncing(false);
        }
      })
      .catch(() => {
        setNpStreetOptions([]);
        setNpStreetsSyncing(false);
      });
  }, [npCitySelected?.ref, npStreetQuery, npDeliveryType]);

  useEffect(() => {
    const t = setTimeout(fetchStreets, 300);
    return () => clearTimeout(t);
  }, [fetchStreets]);

  useEffect(() => {
    if (!error) return;
    errorAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [error]);

  useEffect(() => {
    if (!isTelegramCheckout || typeof window === "undefined" || !window.visualViewport) return;
    const viewport = window.visualViewport;
    const apply = () => {
      const gap = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      document.documentElement.style.setProperty("--tg-keyboard", `${gap}px`);
    };
    viewport.addEventListener("resize", apply);
    viewport.addEventListener("scroll", apply);
    apply();
    return () => {
      viewport.removeEventListener("resize", apply);
      viewport.removeEventListener("scroll", apply);
      document.documentElement.style.removeProperty("--tg-keyboard");
    };
  }, [isTelegramCheckout]);

  const showCheckoutError = (message: string) => {
    setError(message);
    setSubmitting(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (isTelegramCheckout && !telegramLoggedIn) {
      showCheckoutError("Завершіть профіль у боті, потім натисніть «Оновити»");
      return;
    }
    setSubmitting(true);
    try {
      const phoneDigits = phone.replace(/\D/g, "");
      if (phoneDigits.length < 9) {
        showCheckoutError("Введіть номер телефону");
        return;
      }
      if (!firstName.trim()) {
        showCheckoutError("Введіть ім'я");
        return;
      }
      if (!region.trim()) {
        showCheckoutError("Оберіть область");
        return;
      }
      if (
        !isTelegramCheckout &&
        !loggedIn &&
        phoneDigits.length >= 10 &&
        password.trim().length < 6
      ) {
        showCheckoutError("Придумайте пароль (мінімум 6 символів)");
        return;
      }
      const sessionId = getCartSessionId();
      let deliveryData: CheckoutDeliveryData | null | undefined;
      if (deliveryMethod === "NOVA_POSHTA") {
        const effectiveProfileId =
          npAddressMode === "profile" ? (npProfileId || shippingProfiles[0]?.id) ?? "" : "";
        if (effectiveProfileId) {
          deliveryData = { profileId: effectiveProfileId };
        } else {
          if (!npCitySelected?.ref) {
            showCheckoutError("Оберіть місто");
            return;
          }
          if (npDeliveryType === "WAREHOUSE" || npDeliveryType === "POSTOMAT") {
            if (!npWarehouseSelected?.ref) {
              showCheckoutError("Оберіть відділення або поштомат");
              return;
            }
          } else {
            if (!npStreetSelected?.ref || !npBuilding.trim()) {
              showCheckoutError("Вкажіть вулицю та номер будинку");
              return;
            }
          }
          if (npRecipientType === "PERSON") {
            if (!npRecipientLastName.trim() || !npRecipientFirstName.trim() || !npRecipientPhone.trim()) {
              showCheckoutError("Вкажіть прізвище, ім'я та телефон отримувача");
              return;
            }
          } else {
            if (
              !npCompanyName.trim() ||
              !npEdrpou.trim() ||
              !npContactPersonFirstName.trim() ||
              !npContactPersonLastName.trim() ||
              !npContactPersonPhone.trim()
            ) {
              showCheckoutError("Заповніть дані компанії та контактної особи");
              return;
            }
          }
          const base = {
            recipientType: npRecipientType,
            deliveryType: npDeliveryType,
            cityRef: npCitySelected.ref,
            cityName: npCitySelected.description,
            saveAsProfile: loggedIn ? npSaveAsProfile : undefined,
            profileLabel: npProfileLabel.trim() || undefined,
          };
          if (npDeliveryType === "WAREHOUSE" || npDeliveryType === "POSTOMAT") {
            deliveryData = {
              ...base,
              warehouseRef: npWarehouseSelected!.ref,
              warehouseName: npWarehouseSelected!.description,
            };
          } else {
            deliveryData = {
              ...base,
              streetRef: npStreetSelected!.ref,
              streetName: npStreetSelected!.street,
              building: npBuilding.trim(),
              flat: npFlat.trim() || undefined,
            };
          }
          if (npRecipientType === "PERSON") {
            (deliveryData as Record<string, unknown>).firstName = npRecipientFirstName.trim();
            (deliveryData as Record<string, unknown>).lastName = npRecipientLastName.trim();
            if (npRecipientMiddleName.trim()) {
              (deliveryData as Record<string, unknown>).middleName = npRecipientMiddleName.trim();
            }
            const fullName = [npRecipientLastName.trim(), npRecipientFirstName.trim(), npRecipientMiddleName.trim()].filter(Boolean).join(" ");
            (deliveryData as Record<string, unknown>).recipientName = fullName;
            (deliveryData as Record<string, unknown>).recipientPhone = npRecipientPhone.trim();
            (deliveryData as Record<string, unknown>).phone = npRecipientPhone.trim();
          } else {
            (deliveryData as Record<string, unknown>).companyName = npCompanyName.trim();
            (deliveryData as Record<string, unknown>).edrpou = npEdrpou.trim();
            (deliveryData as Record<string, unknown>).contactPersonFirstName = npContactPersonFirstName.trim();
            (deliveryData as Record<string, unknown>).contactPersonLastName = npContactPersonLastName.trim();
            (deliveryData as Record<string, unknown>).contactPersonPhone = npContactPersonPhone.trim();
          }
        }
      }
      const result = await checkout({
        phone: phone.trim(),
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        email: email.trim() || undefined,
        comment: comment.trim() || undefined,
        password: !isTelegramCheckout && !loggedIn ? password.trim() : undefined,
        region: region.trim(),
        deliveryMethod,
        deliveryData: deliveryData ?? null,
        sessionId,
        ...readMetaClickIds(),
        attribution: getAttributionSnapshot(),
        eventSourceUrl: window.location.href,
      });
      applyCart({ id: null, uahPerUsd: 41, items: [], subtotal: 0 });
      if (result.currency) {
        await trackStorePurchase({
          orderId: result.orderId,
          value: result.value,
          currency: result.currency,
          channel: isTelegramCheckout ? "telegram" : "website",
          contents: result.contents,
        });
      }
      clearInitiateCheckout();
      const q = new URLSearchParams();
      q.set("orderNumber", result.orderNumber);
      if (result.setPasswordToken) q.set("setPasswordToken", result.setPasswordToken);
      if (result.orderPayToken) q.set("orderPayToken", result.orderPayToken);
      const href = "/thank-you?" + q.toString();
      setPlacedOrder({ orderNumber: result.orderNumber, href });
      if (isTelegramMiniAppDocument()) assignStorePath(href);
      else window.location.assign(href);
      return;
    } catch (err) {
      showCheckoutError(err instanceof Error ? err.message : "Помилка оформлення");
    }
  };

  if (placedOrder) {
    return (
      <div className="min-h-screen">
        <div className="mx-auto max-w-md px-4 py-12 sm:px-6">
          <div className="rounded-xl border border-[var(--border)] bg-white p-6 shadow-sm">
            <h1 className="font-heading text-xl font-semibold text-zinc-900">
              Дякуємо за замовлення!
            </h1>
            <p className="mt-2 text-zinc-600">
              Номер замовлення: <strong>{placedOrder.orderNumber}</strong>
            </p>
            <p className="mt-3 text-sm text-zinc-500">
              Підтвердження також надійде в чат з ботом.
            </p>
            <a
              href={placedOrder.href}
              className="mt-6 flex min-h-[48px] w-full items-center justify-center rounded-lg bg-[var(--primary)] px-4 text-sm font-semibold text-white"
            >
              Деталі та оплата
            </a>
            {telegram.isTelegram ? (
              <Button
                type="button"
                className="mt-3 w-full"
                onClick={() => telegram.close()}
              >
                Закрити і повернутись у чат
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen">
      <div className="mx-auto max-w-md px-4 py-6 sm:px-6 sm:py-8">
        <Link
          href="/cart"
          className="mb-6 inline-flex min-h-[44px] items-center text-sm text-zinc-600 hover:text-[var(--primary)] transition -ml-1"
        >
          ← Кошик
        </Link>
        <h1 className="font-heading text-xl font-semibold text-zinc-900 sm:text-2xl">
          Оформлення замовлення
        </h1>
        {isTelegramCheckout && telegram.ready && !telegram.loading && !telegramLoggedIn ? (
          <div className="mt-6 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
            <p className="font-medium">Спочатку завершіть профіль у боті</p>
            <p className="mt-1 text-amber-900/90">
              Після телефону, імені, ролі та області поверніться сюди — кабінет підтягнеться
              автоматично.
            </p>
            <button
              type="button"
              className="mt-3 font-medium underline underline-offset-2"
              onClick={() => void telegram.refreshSession()}
            >
              Уже готово — оновити
            </button>
          </div>
        ) : null}
        <form
          noValidate
          onSubmit={handleSubmit}
          className={`mt-6 space-y-4 ${
            isTelegramCheckout && !telegramLoggedIn ? "pointer-events-none opacity-50" : ""
          }`}
          aria-disabled={isTelegramCheckout && !telegramLoggedIn}
        >
          {error && (
            <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>
          )}
          <div>
            <label className="block text-sm font-medium text-zinc-700">Телефон *</label>
            <input
              type="tel"
              value={phone}
              onChange={(e) => setPhone(formatUaPhoneInput(e.target.value))}
              required
              inputMode="tel"
              placeholder="+38 (0XX) XXX-XX-XX"
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-zinc-700">Ім'я *</label>
            <input
              type="text"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              required
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-zinc-700">Прізвище *</label>
            <input
              type="text"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              required
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-zinc-700">Email</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-zinc-700">Область *</label>
            <select
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              required
              className={inputClass}
            >
              <option value="">Оберіть область</option>
              {checkoutRegions.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>
          {!isTelegramCheckout && !loggedIn && phone.replace(/\D/g, "").length >= 10 && (
            <div>
              <label className="block text-sm font-medium text-zinc-700">Придумайте пароль *</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={6}
                required
                placeholder="Мінімум 6 символів"
                className={inputClass}
              />
              <p className="mt-1 text-xs text-zinc-500">
                Після оформлення цим паролем можна увійти в кабінет.
              </p>
            </div>
          )}
          {isTelegramCheckout ? (
            <p className="rounded-lg bg-[var(--surface)] p-3 text-sm text-zinc-600">
              {telegramLoggedIn || loggedIn
                ? "Ви увійшли через Telegram. Після оформлення підтвердження прийде в чат з ботом."
                : "Після оформлення підтвердження прийде в чат з ботом. Кабінет з’явиться, коли номер буде в CRM."}
            </p>
          ) : null}
          <div>
            <label className="block text-sm font-medium text-zinc-700">Спосіб доставки *</label>
            <div className="mt-2 space-y-2">
              <label className="flex min-h-[48px] cursor-pointer items-center gap-3 rounded-lg border border-[var(--border)] bg-white px-3 py-3 transition has-[:checked]:border-[var(--primary)] has-[:checked]:ring-1 has-[:checked]:ring-[var(--primary)]">
                <input
                  type="radio"
                  name="deliveryMethod"
                  value="PICKUP"
                  checked={deliveryMethod === "PICKUP"}
                  onChange={() => setDeliveryMethod("PICKUP")}
                  className="h-4 w-4 border-zinc-300 text-[var(--primary)] focus:ring-[var(--primary)]"
                />
                <span className="text-zinc-900">Самовивіз</span>
              </label>
              <label className="flex min-h-[48px] cursor-pointer items-center gap-3 rounded-lg border border-[var(--border)] bg-white px-3 py-3 transition has-[:checked]:border-[var(--primary)] has-[:checked]:ring-1 has-[:checked]:ring-[var(--primary)]">
                <input
                  type="radio"
                  name="deliveryMethod"
                  value="NOVA_POSHTA"
                  checked={deliveryMethod === "NOVA_POSHTA"}
                  onChange={() => {
                    setDeliveryMethod("NOVA_POSHTA");
                    const preferred = preferredShippingProfile(shippingProfiles);
                    if (!preferred) return;
                    setNpAddressMode("profile");
                    setNpProfileId((current) =>
                      current && shippingProfiles.some((p) => p.id === current)
                        ? current
                        : preferred.id,
                    );
                  }}
                  className="h-4 w-4 border-zinc-300 text-[var(--primary)] focus:ring-[var(--primary)]"
                />
                <span className="text-zinc-900">Нова пошта</span>
              </label>
            </div>
          </div>

          {deliveryMethod === "NOVA_POSHTA" && (
            <div
              className="space-y-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4"
              onFocusCapture={(event) => {
                const target = event.target;
                if (!(target instanceof HTMLElement)) return;
                if (target.tagName !== "INPUT" && target.tagName !== "SELECT" && target.tagName !== "TEXTAREA") {
                  return;
                }
                window.setTimeout(() => revealCheckoutField(target), 350);
              }}
            >
              <h3 className="text-sm font-medium text-zinc-800">Адреса доставки Нова пошта</h3>
              {profilesLoaded && shippingProfiles.length > 0 && (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-zinc-700">Оберіть адресу</p>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
                    <label className="flex cursor-pointer items-center gap-2" htmlFor="np-mode-profile">
                      <input
                        id="np-mode-profile"
                        type="radio"
                        name="npMode"
                        checked={npAddressMode === "profile"}
                        onChange={() => {
                          setNpAddressMode("profile");
                          setNpProfileId(shippingProfiles[0]?.id ?? "");
                        }}
                        className="h-4 w-4 flex-shrink-0"
                      />
                      <span className="text-sm">Збережена адреса</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2" htmlFor="np-mode-new">
                      <input
                        id="np-mode-new"
                        type="radio"
                        name="npMode"
                        checked={npAddressMode === "new"}
                        onChange={() => {
                          setNpAddressMode("new");
                          setNpProfileId("");
                        }}
                        className="h-4 w-4 flex-shrink-0"
                      />
                      <span className="text-sm">Новий профіль</span>
                    </label>
                  </div>
                  {npAddressMode === "profile" && (
                    <div className="relative" ref={profileDropdownRef}>
                      <button
                        type="button"
                        onClick={() => setProfileDropdownOpen((v) => !v)}
                        className={
                          "group flex w-full items-center gap-3 rounded-xl border border-[var(--border)] bg-white px-4 py-3 text-left shadow-sm outline-none transition hover:border-zinc-300 focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--primary)]/20 " +
                          (profileDropdownOpen ? "border-[var(--primary)] ring-2 ring-[var(--primary)]/20" : "")
                        }
                        aria-expanded={profileDropdownOpen}
                        aria-haspopup="listbox"
                        aria-label="Оберіть збережену адресу доставки"
                      >
                        {(() => {
                          const selected = shippingProfiles.find(
                            (p) => p.id === (npProfileId || shippingProfiles[0]?.id),
                          );
                          if (!selected) {
                            return (
                              <span className="flex flex-1 items-center gap-2 text-zinc-500">
                                <span className="text-lg">📍</span>
                                Оберіть адресу доставки
                              </span>
                            );
                          }
                          const recipient = [selected.lastName, selected.firstName]
                            .filter(Boolean)
                            .join(" ") || "—";
                          return (
                            <span className="min-w-0 flex-1">
                              {(selected.cityName || selected.warehouseNumber || selected.warehouseType) && (
                                <div className="font-medium text-zinc-800">
                                  {[selected.cityName, selected.warehouseNumber || selected.warehouseType]
                                    .filter(Boolean)
                                    .join(", ")}
                                </div>
                              )}
                              <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm text-zinc-500">
                                <span>{recipient}</span>
                                {selected.phone && (
                                  <>
                                    <span className="text-zinc-300">·</span>
                                    <span>{formatPhoneDisplay(selected.phone)}</span>
                                  </>
                                )}
                              </div>
                            </span>
                          );
                        })()}
                        <span
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface)] text-zinc-500 transition group-hover:bg-zinc-200"
                          aria-hidden
                        >
                          {profileDropdownOpen ? "▲" : "▼"}
                        </span>
                      </button>
                      {profileDropdownOpen && (
                        <ul
                          className="absolute top-full left-0 z-20 mt-2 max-h-[min(20rem,70vh)] w-full overflow-auto rounded-xl border border-[var(--border)] bg-white py-2 shadow-lg"
                          role="listbox"
                          aria-label="Збережені адреси доставки"
                        >
                          {shippingProfiles.map((p) => {
                            const selected = p.id === (npProfileId || shippingProfiles[0]?.id);
                            const recipient = [p.lastName, p.firstName].filter(Boolean).join(" ") || "—";
                            return (
                              <li key={p.id} role="option" aria-selected={selected}>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setNpProfileId(p.id);
                                    setProfileDropdownOpen(false);
                                  }}
                                  className={`w-full px-4 py-3 text-left transition first:rounded-t-lg last:rounded-b-lg hover:bg-[var(--surface)] ${
                                    selected
                                      ? "bg-[var(--surface)] ring-1 ring-inset ring-[var(--primary)]"
                                      : ""
                                  }`}
                                >
                                  {(p.cityName || p.warehouseNumber || p.warehouseType) && (
                                    <div className="font-medium text-zinc-800">
                                      {[p.cityName, p.warehouseNumber || p.warehouseType]
                                        .filter(Boolean)
                                        .join(", ")}
                                    </div>
                                  )}
                                  <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-sm text-zinc-500">
                                    <span>{recipient}</span>
                                    {p.phone && (
                                      <>
                                        <span className="text-zinc-300">·</span>
                                        <span>{formatPhoneDisplay(p.phone)}</span>
                                      </>
                                    )}
                                  </div>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {(npAddressMode === "new" || shippingProfiles.length === 0) && (
                <>
                  <div>
                    <p className="mb-2 text-sm font-medium text-zinc-700">Тип отримувача</p>
                    <div className="flex gap-4">
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="radio"
                          name="npRecipientType"
                          checked={npRecipientType === "PERSON"}
                          onChange={() => setNpRecipientType("PERSON")}
                          className="h-4 w-4"
                        />
                        <span className="text-sm">Фізична особа</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="radio"
                          name="npRecipientType"
                          checked={npRecipientType === "COMPANY"}
                          onChange={() => setNpRecipientType("COMPANY")}
                          className="h-4 w-4"
                        />
                        <span className="text-sm">Організація</span>
                      </label>
                    </div>
                  </div>
                  <div>
                    <p className="mb-2 text-sm font-medium text-zinc-700">Тип доставки</p>
                    <div className="flex flex-wrap gap-3">
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="radio"
                          name="npDeliveryType"
                          checked={npDeliveryType === "WAREHOUSE"}
                          onChange={() => {
                            setNpDeliveryType("WAREHOUSE");
                            setNpStreetSelected(null);
                            setNpStreetQuery("");
                          }}
                          className="h-4 w-4"
                        />
                        <span className="text-sm">Відділення</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="radio"
                          name="npDeliveryType"
                          checked={npDeliveryType === "POSTOMAT"}
                          onChange={() => {
                            setNpDeliveryType("POSTOMAT");
                            setNpStreetSelected(null);
                            setNpStreetQuery("");
                          }}
                          className="h-4 w-4"
                        />
                        <span className="text-sm">Поштомат</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="radio"
                          name="npDeliveryType"
                          checked={npDeliveryType === "ADDRESS"}
                          onChange={() => {
                            setNpDeliveryType("ADDRESS");
                            setNpWarehouseSelected(null);
                            setNpWarehouseQuery("");
                          }}
                          className="h-4 w-4"
                        />
                        <span className="text-sm">Адреса</span>
                      </label>
                    </div>
                  </div>
                  <div>
                    <label className="block text-sm text-zinc-600">Місто *</label>
                    <input
                      type="text"
                      value={npCitySelected ? npCityDisplayLabel(npCitySelected) : npCityQuery}
                      onChange={(e) => {
                        setNpCityQuery(e.target.value);
                        setNpCitySelected(null);
                        setNpWarehouseSelected(null);
                        setNpWarehouseQuery("");
                        setNpStreetSelected(null);
                        setNpStreetQuery("");
                      }}
                      onFocus={() => npCitySelected && setNpCityQuery(npCityDisplayLabel(npCitySelected))}
                      placeholder="Почніть вводити назву"
                      className={inputClass}
                    />
                    {npCityOptions.length > 0 && !npCitySelected && (
                      <ul className="mt-1 max-h-40 overflow-auto rounded-lg border border-[var(--border)] bg-white py-1">
                        {npCityOptions.map((c) => (
                          <li key={c.ref}>
                            <button
                              type="button"
                              className="w-full px-3 py-2 text-left text-sm hover:bg-[var(--surface)]"
                              onClick={() => {
                                setNpCitySelected(c);
                                setNpCityQuery(npCityDisplayLabel(c));
                                setNpCityOptions([]);
                              }}
                            >
                              {npCityDisplayLabel(c)}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  {(npDeliveryType === "WAREHOUSE" || npDeliveryType === "POSTOMAT") && (
                    <div>
                      <label className="block text-sm text-zinc-600">
                        {npDeliveryType === "POSTOMAT" ? "Поштомат *" : "Відділення *"}
                      </label>
                      <input
                        type="text"
                        value={npWarehouseSelected ? npWarehouseSelected.description : npWarehouseQuery}
                        onChange={(e) => {
                          setNpWarehouseQuery(e.target.value);
                          setNpWarehouseSelected(null);
                        }}
                        onFocus={() =>
                          npWarehouseSelected && setNpWarehouseQuery(npWarehouseSelected.description)
                        }
                        placeholder={
                          npCitySelected
                            ? npDeliveryType === "POSTOMAT"
                              ? "Номер або назва поштомата"
                              : "Номер або назва відділення"
                            : "Спочатку оберіть місто"
                        }
                        disabled={!npCitySelected}
                        className={inputClass}
                      />
                      {npWarehouseOptions.length > 0 && !npWarehouseSelected && npCitySelected && (
                        <ul className="mt-1 max-h-40 overflow-auto rounded-lg border border-[var(--border)] bg-white py-1">
                          {npWarehouseOptions.map((w) => (
                            <li key={w.ref}>
                              <button
                                type="button"
                                className="w-full px-3 py-2 text-left text-sm hover:bg-[var(--surface)]"
                                onClick={() => {
                                  setNpWarehouseSelected(w);
                                  setNpWarehouseQuery(w.description);
                                  setNpWarehouseOptions([]);
                                }}
                              >
                                {w.description}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                  {npDeliveryType === "ADDRESS" && (
                    <>
                      <div>
                        <label className="block text-sm text-zinc-600">Вулиця *</label>
                        <input
                          type="text"
                          value={npStreetSelected ? npStreetSelected.street : npStreetQuery}
                          onChange={(e) => {
                            setNpStreetQuery(e.target.value);
                            setNpStreetSelected(null);
                            setNpStreetEmptyMessage(null);
                          }}
                          onFocus={() => npStreetSelected && setNpStreetQuery(npStreetSelected.street)}
                          placeholder="Мін. 3 символи"
                          disabled={!npCitySelected}
                          className={inputClass}
                        />
                        {npStreetsSyncing && npStreetQuery.trim().length >= 3 && (
                          <p className="mt-1 text-sm text-zinc-500">
                            Завантаження списку вулиць…
                          </p>
                        )}
                        {npStreetEmptyMessage && npStreetQuery.trim().length >= 3 && !npStreetSelected && (
                          <div className="mt-1 space-y-1">
                            <p className="text-sm text-zinc-600">{npStreetEmptyMessage}</p>
                            <button
                              type="button"
                              className="text-sm text-[var(--primary)] hover:underline"
                              onClick={() => {
                                if (!npCitySelected?.ref) return;
                                getNpStreets(npCitySelected.ref, "", 20, true)
                                  .then((r) => {
                                    setNpStreetOptions(r.items ?? []);
                                    setNpStreetEmptyMessage(null);
                                  })
                                  .catch(() => {});
                              }}
                            >
                              Переглянути вулиці за абеткою
                            </button>
                          </div>
                        )}
                        {npStreetOptions.length > 0 && !npStreetSelected && npCitySelected && (
                          <ul className="mt-1 max-h-40 overflow-auto rounded-lg border border-[var(--border)] bg-white py-1">
                            {npStreetOptions.map((s) => (
                              <li key={s.ref}>
                                <button
                                  type="button"
                                  className="w-full px-3 py-2 text-left text-sm hover:bg-[var(--surface)]"
                                  onClick={() => {
                                    setNpStreetSelected(s);
                                    setNpStreetQuery(s.street);
                                    setNpStreetOptions([]);
                                  }}
                                >
                                  {s.street}
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-sm text-zinc-600">Номер будинку *</label>
                          <input
                            type="text"
                            value={npBuilding}
                            onChange={(e) => setNpBuilding(e.target.value)}
                            placeholder="1"
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className="block text-sm text-zinc-600">Квартира</label>
                          <input
                            type="text"
                            value={npFlat}
                            onChange={(e) => setNpFlat(e.target.value)}
                            placeholder="Необовʼязково"
                            className={inputClass}
                          />
                        </div>
                      </div>
                    </>
                  )}
                  {npRecipientType === "PERSON" ? (
                    <>
                      <div>
                        <label className="block text-sm text-zinc-600">Прізвище отримувача *</label>
                        <input
                          type="text"
                          value={npRecipientLastName}
                          onChange={(e) => {
                            setNpRecipientLastName(e.target.value);
                            setNpRecipientLastNameDirty(true);
                          }}
                          placeholder="Прізвище"
                          className={inputClass}
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-sm text-zinc-600">Ім'я *</label>
                          <input
                            type="text"
                            value={npRecipientFirstName}
                            onChange={(e) => {
                              setNpRecipientFirstName(e.target.value);
                              setNpRecipientFirstNameDirty(true);
                            }}
                            placeholder="Ім'я"
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className="block text-sm text-zinc-600">По батькові</label>
                          <input
                            type="text"
                            value={npRecipientMiddleName}
                            onChange={(e) => setNpRecipientMiddleName(e.target.value)}
                            placeholder="По батькові"
                            className={inputClass}
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-sm text-zinc-600">Телефон отримувача *</label>
                        <input
                          type="tel"
                          value={npRecipientPhone}
                          onChange={(e) => {
                            setNpRecipientPhone(formatUaPhoneInput(e.target.value));
                            setNpRecipientPhoneDirty(true);
                          }}
                          inputMode="tel"
                          placeholder="+38 (0XX) XXX-XX-XX"
                          className={inputClass}
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      <div>
                        <label className="block text-sm text-zinc-600">Назва компанії *</label>
                        <input
                          type="text"
                          value={npCompanyName}
                          onChange={(e) => setNpCompanyName(e.target.value)}
                          placeholder="ТОВ «Приклад»"
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className="block text-sm text-zinc-600">ЄДРПОУ *</label>
                        <input
                          type="text"
                          value={npEdrpou}
                          onChange={(e) => setNpEdrpou(e.target.value)}
                          placeholder="12345678"
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className="block text-sm text-zinc-600">Контактна особа (ПІБ) *</label>
                        <div className="mt-1 grid grid-cols-2 gap-2">
                          <input
                            type="text"
                            value={npContactPersonFirstName}
                            onChange={(e) => {
                              setNpContactPersonFirstName(e.target.value);
                              setNpContactPersonFirstNameDirty(true);
                            }}
                            placeholder="Ім'я"
                            className={inputClass}
                          />
                          <input
                            type="text"
                            value={npContactPersonLastName}
                            onChange={(e) => {
                              setNpContactPersonLastName(e.target.value);
                              setNpContactPersonLastNameDirty(true);
                            }}
                            placeholder="Прізвище"
                            className={inputClass}
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-sm text-zinc-600">Телефон контактної особи *</label>
                        <input
                          type="tel"
                          value={npContactPersonPhone}
                          onChange={(e) => {
                            setNpContactPersonPhone(formatUaPhoneInput(e.target.value));
                            setNpContactPersonPhoneDirty(true);
                          }}
                          inputMode="tel"
                          placeholder="+38 (0XX) XXX-XX-XX"
                          className={inputClass}
                        />
                      </div>
                    </>
                  )}
                  {loggedIn && (
                    <>
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={npSaveAsProfile}
                          onChange={(e) => setNpSaveAsProfile(e.target.checked)}
                          className="h-4 w-4 rounded border-zinc-300"
                        />
                        <span className="text-sm text-zinc-700">Зберегти адресу для наступних замовлень</span>
                      </label>
                      {npSaveAsProfile && (
                        <div>
                          <label className="block text-sm text-zinc-600">Назва профілю (необовʼязково)</label>
                          <input
                            type="text"
                            value={npProfileLabel}
                            onChange={(e) => setNpProfileLabel(e.target.value)}
                            placeholder="Наприклад: Дім, Офіс"
                            className={inputClass}
                          />
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          )}

          <div>
            <label className="block text-sm font-medium text-zinc-700">Коментар</label>
            <textarea
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              rows={2}
              className={inputClass}
            />
          </div>
          {cart.items.length > 0 ? (
            <div className="rounded-xl border border-[var(--border)] bg-white p-4">
              <CartTotals cart={cart} />
            </div>
          ) : null}
          {error ? (
            <p
              ref={errorAnchorRef}
              className="rounded-lg bg-red-50 p-3 text-sm text-red-700"
              role="alert"
            >
              {error}
            </p>
          ) : (
            <p ref={errorAnchorRef} className="sr-only" aria-live="polite" />
          )}
          <Button type="submit" disabled={submitting} className="w-full min-h-[48px] sm:min-h-[44px]">
            {submitting ? "Оформлення…" : "Підтвердити замовлення"}
          </Button>
        </form>
      </div>
    </div>
  );
}
