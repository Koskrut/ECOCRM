"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { addToCart } from "@/lib/api";
import { getCartSessionId } from "@/lib/cart-session";
import { useCart } from "@/context/CartContext";
import { Button } from "@/components/Button";
import { navigateStorePath } from "@/lib/telegram-nav";

type Props = {
  productId: string;
  inStock: boolean;
};

export function ProductPageClient({ productId, inStock }: Props) {
  const router = useRouter();
  const { applyCart } = useCart();
  const [qty, setQty] = useState(1);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decQty = () => setQty((v) => Math.max(1, v - 1));
  const incQty = () => setQty((v) => Math.min(999, v + 1));

  const handleAddToCart = async () => {
    if (!inStock || adding) return;
    setAdding(true);
    setError(null);
    try {
      const sessionId = getCartSessionId();
      const next = await addToCart(productId, qty, sessionId);
      applyCart(next);
      navigateStorePath("/cart", (path) => router.push(path));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не вдалося додати в кошик");
      setAdding(false);
    }
  };

  if (!inStock) {
    return (
      <p className="min-h-[48px] flex flex-1 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 text-sm text-zinc-600 sm:min-h-[44px]">
        Немає в наявності
      </p>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-3">
      <div className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-white px-3 py-2">
        <button
          type="button"
          onClick={decQty}
          className="inline-flex h-10 w-10 items-center justify-center rounded-md text-zinc-700 transition hover:bg-[var(--surface)]"
          aria-label="Зменшити кількість"
        >
          -
        </button>
        <span className="min-w-[2.5rem] text-center text-base font-medium text-zinc-900">{qty}</span>
        <button
          type="button"
          onClick={incQty}
          className="inline-flex h-10 w-10 items-center justify-center rounded-md text-zinc-700 transition hover:bg-[var(--surface)]"
          aria-label="Збільшити кількість"
        >
          +
        </button>
      </div>
      <Button
        type="button"
        disabled={adding}
        onClick={handleAddToCart}
        className="min-h-[48px] flex-1 sm:min-h-[44px]"
      >
        {adding ? "Додавання…" : qty > 1 ? `В кошик · ${qty}` : "В кошик"}
      </Button>
      {error ? (
        <p className="text-sm text-red-600" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
