/** Pure helpers for Nova Poshta cash-on-delivery (наложений платіж). */

const COD_UAH_TOLERANCE = 1;

/** Stages that may own COD / NP stage advances when one TTN is linked to several orders. */
const SHARED_TTN_OWNER_STAGE_RANK: Record<string, number> = {
  CONFIRMED: 10,
  READY_TO_SHIP: 20,
  SHIPPED: 30,
  AWAITING_RECEIPT: 40,
  RECEIVED: 50,
  COMPLETED: 60,
  RETURN_IN_PROGRESS: 55,
  REFUSED: 45,
};

/** True when the order has not been confirmed yet (manual confirm is required). */
export function isPreConfirmedOrderStage(stage: string | null | undefined): boolean {
  return (
    stage == null ||
    stage === "NEW" ||
    stage === "AWAITING_PAYMENT" ||
    stage === "AWAITING_STOCK"
  );
}

export type SharedTtnCodCandidate = {
  id: string;
  orderStage: string | null;
  debtAmount: unknown;
  /** Original TTN row (no `payloadSnapshot.reusedFrom`). */
  isTtnSource?: boolean;
  createdAt?: Date | string | null;
};

/**
 * When several orders share one TTN, pick which one may receive NP_COD.
 * Prefers confirmed+ stages with debt; never returns a pre-confirmed order.
 * Returns null when no eligible owner exists (caller must skip payment).
 */
export function pickSharedTtnCodTargetOrderId(
  candidates: SharedTtnCodCandidate[],
): string | null {
  const eligible = candidates.filter((c) => {
    const stage = c.orderStage;
    if (!stage || !(stage in SHARED_TTN_OWNER_STAGE_RANK)) return false;
    return Math.max(0, Number(c.debtAmount ?? 0)) > 0.009;
  });
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const rankA = SHARED_TTN_OWNER_STAGE_RANK[a.orderStage ?? ""] ?? 0;
    const rankB = SHARED_TTN_OWNER_STAGE_RANK[b.orderStage ?? ""] ?? 0;
    if (rankB !== rankA) return rankB - rankA;

    const srcA = a.isTtnSource ? 1 : 0;
    const srcB = b.isTtnSource ? 1 : 0;
    if (srcB !== srcA) return srcB - srcA;

    const tA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const tB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (tA !== tB) return tA - tB;

    return String(a.id).localeCompare(String(b.id));
  });

  return eligible[0]?.id ?? null;
}

/** True when COD UAH differs from debt UAH by more than 1 UAH. Zero COD always matches. */
export function codAmountMismatchesDebtUah(codUah: number, debtUah: number): boolean {
  if (!(codUah > 0)) return false;
  return Math.abs(codUah - debtUah) > COD_UAH_TOLERANCE;
}

/** Cap COD converted into order currency by remaining debt. */
export function capCodByDebt(amountInOrderCurrency: number, debt: number): number {
  const amount = Math.max(0, Number(amountInOrderCurrency) || 0);
  const d = Math.max(0, Number(debt) || 0);
  return Math.min(amount, d);
}

export function isNpCodMoneyTransferStatusCode(code: string | null | undefined): boolean {
  const c = String(code ?? "").trim();
  return c === "10" || c === "11";
}
