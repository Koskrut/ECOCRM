/** Markers typical of Google Places Latin/EN formattedAddress for Ukraine. */
const LATIN_GOOGLE_MARKERS =
  /\b(Ukraine|oblast|Blvd\.?|Ave\.?|St\.?,|Street|Road|Highway|Region)\b/i;

/** Shipping / NP warehouse-style strings — do not rewrite via Places. */
const NP_OR_WAREHOUSE =
  /(відділен|відд\.|Nova\s*Poshta|Нова\s*Пошта|warehouse|поштомат|\bNP\b)/i;

export function hasCyrillic(text: string): boolean {
  return /\p{Script=Cyrillic}/u.test(text);
}

export function looksLikeNovaPoshtaOrWarehouseAddress(text: string): boolean {
  return NP_OR_WAREHOUSE.test(text.trim());
}

/**
 * True when address looks like Google EN/Latin output (no Cyrillic yet).
 * Used to select backfill candidates; already-Cyrillic strings are never candidates.
 */
export function looksLikeLatinGoogleAddress(text: string): boolean {
  const t = text.trim();
  if (!t || hasCyrillic(t)) return false;
  if (looksLikeNovaPoshtaOrWarehouseAddress(t)) return false;
  if (LATIN_GOOGLE_MARKERS.test(t)) return true;
  // ASCII comma-separated place line (e.g. "Slavy Blvd, 45, Dnipro, ...")
  return /^[\x20-\x7E]+$/.test(t) && /,/.test(t) && /[A-Za-z]{3,}/.test(t);
}

/** Candidate for UK backfill: latin Google-like text, or has placeId with non-Cyrillic text. */
export function shouldBackfillAddressUk(opts: {
  addressText: string | null | undefined;
  googlePlaceId?: string | null;
}): boolean {
  const text = (opts.addressText ?? "").trim();
  if (!text) return false;
  if (hasCyrillic(text)) return false;
  if (looksLikeNovaPoshtaOrWarehouseAddress(text)) return false;
  if (opts.googlePlaceId?.trim()) return true;
  return looksLikeLatinGoogleAddress(text);
}
