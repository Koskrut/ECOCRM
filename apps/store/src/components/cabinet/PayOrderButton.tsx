"use client";

import { useState } from "react";
import { createCabinetOrderPaymentLink } from "@/lib/api";
import { buildPublicPayUrl, getCrmPayPageOrigin } from "@/lib/crm-pay-url";
import { useStoreConfig } from "@/context/StoreConfigContext";
import { openStoreExternalUrl } from "@/lib/telegram-nav";
import { Button } from "@/components/Button";

type Props = {
  orderId: string;
  className?: string;
};

export function PayOrderButton({ orderId, className }: Props) {
  const { config, loading: storeConfigLoading } = useStoreConfig();
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const payOriginHint =
    "Задайте URL у CRM: Налаштування → Інтернет-магазин → «URL CRM для оплати», або NEXT_PUBLIC_CRM_PAY_URL при збірці магазину.";

  const handlePay = async () => {
    if (storeConfigLoading) return;
    if (!getCrmPayPageOrigin(config.crmPayPageUrl)) {
      setErr(`Не налаштовано адресу сторінки оплати. ${payOriginHint}`);
      return;
    }
    setErr(null);
    setLoading(true);
    try {
      const { payPath } = await createCabinetOrderPaymentLink(orderId);
      const url = buildPublicPayUrl(payPath, config.crmPayPageUrl);
      if (!url) {
        setErr(`Не налаштовано адресу сторінки оплати. ${payOriginHint}`);
        return;
      }
      openStoreExternalUrl(url);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Не вдалося підготувати оплату");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className={className}>
      {err ? <p className="mb-2 text-sm text-red-600">{err}</p> : null}
      <Button
        type="button"
        disabled={loading || storeConfigLoading}
        onClick={() => void handlePay()}
        className="w-full sm:w-auto"
      >
        {loading || storeConfigLoading ? "Зачекайте…" : "Оплатити"}
      </Button>
    </div>
  );
}

export function hasUnpaidDebt(debtAmount: number | null | undefined): boolean {
  const debt = Number(debtAmount);
  return Number.isFinite(debt) && debt > 0.00001;
}
