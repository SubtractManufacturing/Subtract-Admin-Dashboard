/**
 * Parse Quote line-item form posts into validated, typed values. Pure: no I/O,
 * so every pricing rule (percent discounts, part-linked limits) is testable
 * with plain `FormData`.
 */
import { priceLine } from "~/lib/lineItemPricing";

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const str = (formData: FormData, key: string): string | null => {
  const value = formData.get(key);
  return typeof value === "string" ? value : null;
};

export const QUANTITY_ERROR = "Quantity must be a whole number of 1 or more";

/** Positive whole number that fits the integer column, or null. */
export function parseQuantity(raw: string | null | undefined): number | null {
  const text = raw?.trim() ?? "";
  const qty = /^\d+$/.test(text) ? Number(text) : 0;
  return qty >= 1 && qty <= 2_147_483_647 ? qty : null;
}

/**
 * The unit price that gives a line exactly its total when multiplied by the
 * quantity. $100.00 for 3 pieces is not 3 x $33.33, so it is not rounded here.
 */
export function exactUnitPrice(
  line: { unitPrice: string; totalPrice: string },
  quantity: number,
): number {
  const unit = Number(line.unitPrice);
  return (unit * quantity).toFixed(2) === line.totalPrice
    ? unit
    : Number(line.totalPrice) / quantity;
}

export type QuoteLineItemUpdate = Partial<{
  quantity: number;
  unitPrice: number;
  description: string;
  notes: string;
  name: string;
}>;

/**
 * Fields to change on an existing line item. Only fields present in the form
 * are touched. `totalPrice` wins over `unitPrice` and is converted to a unit price.
 */
export function parseQuoteLineItemUpdate(
  formData: FormData,
  current: {
    quantity: number;
    quotePartId: string | null;
    /** Sum of other positive lines; the base for "% off" entries. */
    positiveSubtotal: number;
  },
): Result<QuoteLineItemUpdate> {
  const update: QuoteLineItemUpdate = {};
  const isPartLinked = current.quotePartId != null;

  const quantityRaw = str(formData, "quantity");
  let qty = current.quantity;
  if (quantityRaw !== null && quantityRaw !== "") {
    const parsed = parseQuantity(quantityRaw);
    if (parsed === null) return { ok: false, error: QUANTITY_ERROR };
    qty = parsed;
    update.quantity = parsed;
  }

  const totalPriceRaw = str(formData, "totalPrice");
  const unitPriceRaw = str(formData, "unitPrice");
  const typed = totalPriceRaw
    ? { totalPrice: totalPriceRaw }
    : unitPriceRaw
      ? { unitPrice: unitPriceRaw }
      : null;
  if (typed) {
    const line = priceLine(typed, {
      quantity: qty,
      positiveSubtotal: current.positiveSubtotal,
      isPartLinked,
    });
    if (!line.ok) return { ok: false, error: line.error };
    update.unitPrice = exactUnitPrice(line, qty);
  }

  const description = str(formData, "description");
  if (description !== null) update.description = description || "";
  const notes = str(formData, "notes");
  if (notes !== null) update.notes = notes || "";
  const name = str(formData, "name");
  if (name !== null) update.name = name.trim();

  return { ok: true, value: update };
}

export type NewQuoteLineItemFields = {
  name: string;
  description: string;
  notes: string;
  quantity: string;
  unitPrice: string;
  /** The line total, when that is what was typed; it wins over the unit price. */
  totalPrice: string;
  material: string | null;
  tolerance: string | null;
  finish: string | null;
  file: File | null;
};

/** Raw fields of the "Add line item" modal (also used by "attach part to line item"). */
export function readNewQuoteLineItemFields(formData: FormData): NewQuoteLineItemFields {
  const file = formData.get("file");
  return {
    name: str(formData, "name") ?? "",
    description: str(formData, "description") ?? "",
    notes: str(formData, "notes") ?? "",
    quantity: str(formData, "quantity") ?? "",
    unitPrice: str(formData, "unitPrice") ?? "",
    totalPrice: str(formData, "totalPrice") ?? "",
    material: str(formData, "material") || null,
    tolerance: str(formData, "tolerance") || null,
    finish: str(formData, "finish") || null,
    file: file && typeof file !== "string" ? (file as File) : null,
  };
}
