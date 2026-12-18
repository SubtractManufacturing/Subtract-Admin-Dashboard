/** Statuses that still need work from us; pinned to the top of the quotes list. */
const OPEN_QUOTE_STATUSES = new Set(["RFQ", "Draft"]);

/**
 * Puts RFQ and Draft quotes ahead of every other status. Within each group the
 * incoming order (newest first, from `getQuotes`) is kept, since sort is stable.
 */
export function sortQuotesForList<T extends { status: string }>(
  quotes: readonly T[],
): T[] {
  const rank = (quote: T) => (OPEN_QUOTE_STATUSES.has(quote.status) ? 0 : 1);
  return [...quotes].sort((a, b) => rank(a) - rank(b));
}
