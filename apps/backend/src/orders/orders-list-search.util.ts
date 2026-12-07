import type { Prisma } from "@prisma/client";

/**
 * Phone and TTN queries are digits, sometimes with spaces or dashes.
 * A product article uses a dot (`07.040`, `10.046-1`). Stripping that dot
 * turns the article into a short digit string and matches unrelated phones/TTNs.
 */
export function documentDigitSearch(search: string): string {
  if (/\d\.\d/.test(search)) return "";
  const digits = search.replace(/\D/g, "");
  return digits.length >= 5 ? digits : "";
}

/**
 * Terms to match against a line's article.
 * Catalog SKUs are stored as `NN.NNN` (`07.040`). Typing the same digits
 * without the dot (`07040`, `07 040`) should still find that line.
 * Dotted queries are used as entered — `07.040` already matches `07.040` and `07.040-1`.
 */
export function productArticleSearchTerms(search: string): string[] {
  const trimmed = search.trim();
  const terms = new Set<string>();
  if (trimmed.length >= 2) terms.add(trimmed);
  if (trimmed.includes(".")) return [...terms];

  const compact = trimmed.replace(/[\s_\-|]+/g, "");
  if (/^\d{4,6}$/.test(compact)) {
    terms.add(`${compact.slice(0, 2)}.${compact.slice(2)}`);
    const withoutLeadingZeros = compact.replace(/^0+/, "");
    if (
      withoutLeadingZeros.length >= 4 &&
      withoutLeadingZeros.length < compact.length
    ) {
      terms.add(`${withoutLeadingZeros.slice(0, 1)}.${withoutLeadingZeros.slice(1)}`);
    }
  }
  return [...terms];
}

export function orderItemProductSearchFilter(search: string): Prisma.OrderItemWhereInput {
  const terms = productArticleSearchTerms(search);
  return {
    OR: terms.flatMap((term) => [
      { productNameSnapshot: { contains: term, mode: "insensitive" as const } },
      { product: { name: { contains: term, mode: "insensitive" as const } } },
      { product: { sku: { contains: term, mode: "insensitive" as const } } },
      { product: { externalCode: { contains: term, mode: "insensitive" as const } } },
    ]),
  };
}
