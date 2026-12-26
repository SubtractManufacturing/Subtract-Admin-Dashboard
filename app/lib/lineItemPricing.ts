/**
 * Helpers for manual line-item pricing, including snapshot %-of-subtotal discounts.
 */

export type QuoteLineLike = {
  id: number;
  quantity: number;
  unitPrice: string | null;
  totalPrice: string | null;
};

/** Required, though often null: a caller that drops the total gets the amount wrong. */
export type OrderLineLike = QuoteLineLike;

/** To whole cents, half away from zero. Never -0, which prints as "-0.00". */
export function roundMoney(n: number): number {
  // 15 digits drops float noise: 1.005 * 100 is 100.49999999999999.
  const cents = Math.round(Number((Math.abs(n) * 100).toPrecision(15)));
  return cents === 0 ? 0 : (Math.sign(n) * cents) / 100;
}

/** Add up amounts in whole cents, so long lists do not drift. */
export function sumMoney(amounts: readonly number[]): number {
  return amounts.reduce((cents, n) => cents + Math.round(roundMoney(n) * 100), 0) / 100;
}

export function extendedFromQuoteLine(item: Omit<QuoteLineLike, "id">): number {
  const tp = parseFloat(item.totalPrice || "");
  if (!Number.isNaN(tp)) return tp;
  return (
    (parseFloat(item.unitPrice || "0") || 0) * (item.quantity || 0)
  );
}

/** The amount of an Order line, everywhere it is shown, printed, summed or discounted. */
export function extendedFromOrderLine(item: Omit<OrderLineLike, "id">): number {
  return extendedFromQuoteLine(item);
}

/** Sum of extended amounts strictly greater than zero, optionally excluding one line (e.g. the row being edited). */
export function quotePositiveSubtotalExcluding(
  items: QuoteLineLike[],
  excludeLineItemId?: number
): number {
  return items.reduce((sum, item) => {
    if (excludeLineItemId != null && item.id === excludeLineItemId) {
      return sum;
    }
    const ext = extendedFromQuoteLine(item);
    return ext > 0 ? sum + ext : sum;
  }, 0);
}

export function orderPositiveSubtotalExcluding(
  items: OrderLineLike[],
  excludeLineItemId?: number
): number {
  return items.reduce((sum, item) => {
    if (excludeLineItemId != null && item.id === excludeLineItemId) {
      return sum;
    }
    const ext = extendedFromOrderLine(item);
    return ext > 0 ? sum + ext : sum;
  }, 0);
}

export type ParseUnitPriceContext = {
  quantity: number;
  positiveSubtotal: number;
  isPartLinked: boolean;
};

export type ParseLineTotalContext = ParseUnitPriceContext;

type Parsed = { ok: true; value: number } | { ok: false; error: string };

/** Largest amount a price column holds (numeric(10,2)). */
const MAX_AMOUNT = 99_999_999.99;
const TOO_LARGE = "Amount is too large: the limit is $99,999,999.99";

/**
 * Read an amount as people write it: "1234.5", "1,234.50", "$12,000", "-$40".
 * Anything that could mean two amounts ("1,20", "1.200,50") is refused.
 */
function parseAmount(text: string): number | null {
  const match = text.match(
    /^(-?)\s*\$?\s*((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)$/,
  );
  if (!match) return null;
  const amount = Number(match[2].replaceAll(",", ""));
  return match[1] && amount !== 0 ? -amount : amount;
}

/** "10%", "-10%", ".5%" and "10% off" all take that share off `positiveSubtotal`. */
const PERCENT_OFF = /^-?\s*(\d+(?:\.\d*)?|\.\d+)\s*%(?:\s*(?:off|discount))?$/i;

/** One entry in a unit price or line total field; percentages come back as the whole discount. */
function parseEntry(
  raw: string,
  ctx: ParseUnitPriceContext,
  labels: { required: string; invalid: string; negative: string },
): Parsed & { isPercent?: boolean } {
  const t = raw.trim();
  if (!t) return { ok: false, error: labels.required };

  if (t.includes("%")) {
    if (ctx.isPartLinked) {
      return {
        ok: false,
        error: "Percentage entry is not available on part-linked line items",
      };
    }
    const match = t.match(PERCENT_OFF);
    if (!match) return { ok: false, error: "Invalid percentage" };
    const pct = Number(match[1]);
    if (pct > 100) {
      return { ok: false, error: "A discount cannot be more than 100%" };
    }
    if (ctx.positiveSubtotal <= 0) {
      return {
        ok: false,
        error: "Add priced line items before applying a percentage discount",
      };
    }
    return {
      ok: true,
      isPercent: true,
      value: -ctx.positiveSubtotal * (pct / 100),
    };
  }

  const amount = parseAmount(t);
  if (amount === null) {
    return {
      ok: false,
      error: /\d/.test(t)
        ? `${labels.invalid}: enter a number like 1234.50`
        : labels.invalid,
    };
  }
  if (ctx.isPartLinked && amount < 0) return { ok: false, error: labels.negative };
  if (Math.abs(amount) > MAX_AMOUNT) return { ok: false, error: TOO_LARGE };
  return { ok: true, value: amount };
}

const UNIT_LABELS = {
  required: "Price is required",
  invalid: "Invalid price",
  negative: "Part-linked line items cannot have a negative unit price",
};
const TOTAL_LABELS = {
  required: "Total is required",
  invalid: "Invalid total",
  negative: "Part-linked line items cannot have a negative line total",
};

/**
 * Parse a unit price field. Supports amounts and values like "20%" / "-20%":
 * both apply a discount of that percent of `positiveSubtotal`, snapshotted as a negative unit price.
 */
export function parseUnitPriceInput(
  raw: string,
  ctx: ParseUnitPriceContext
): { ok: true; unitPrice: number } | { ok: false; error: string } {
  const parsed = parseEntry(raw, ctx, UNIT_LABELS);
  if (!parsed.ok) return parsed;
  if (!parsed.isPercent) return { ok: true, unitPrice: parsed.value };
  if (ctx.quantity <= 0) return { ok: false, error: "Invalid quantity" };
  return { ok: true, unitPrice: roundMoney(parsed.value / ctx.quantity) };
}

/** Parse a line total (extended price) field; supports "20%" / "-20%" like unit price. */
export function parseLineTotalInput(
  raw: string,
  ctx: ParseLineTotalContext
): { ok: true; totalPrice: number } | { ok: false; error: string } {
  const parsed = parseEntry(raw, ctx, TOTAL_LABELS);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    totalPrice: parsed.isPercent ? roundMoney(parsed.value) : parsed.value,
  };
}

/**
 * Both prices of a line from whichever one was typed, as stored. The line total
 * is what the customer pays, so it is exact; the unit price is that total per
 * piece rounded to cents and must not be multiplied back up.
 */
export function priceLine(
  typed: { unitPrice: string } | { totalPrice: string },
  ctx: ParseUnitPriceContext,
):
  | { ok: true; unitPrice: string; totalPrice: string }
  | { ok: false; error: string } {
  const fromTotal = "totalPrice" in typed;
  const parsed = fromTotal
    ? parseEntry(typed.totalPrice, ctx, TOTAL_LABELS)
    : parseEntry(typed.unitPrice, ctx, UNIT_LABELS);
  if (!parsed.ok) return parsed;
  if (ctx.quantity <= 0) return { ok: false, error: "Invalid quantity" };

  const isWholeLine = fromTotal || parsed.isPercent;
  const total = roundMoney(
    isWholeLine ? parsed.value : parsed.value * ctx.quantity,
  );
  if (Math.abs(total) > MAX_AMOUNT) return { ok: false, error: TOO_LARGE };
  const unit = isWholeLine ? total / ctx.quantity : parsed.value;
  return {
    ok: true,
    unitPrice: roundMoney(unit).toFixed(2),
    totalPrice: total.toFixed(2),
  };
}
