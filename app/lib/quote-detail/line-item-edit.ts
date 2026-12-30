/**
 * What happens when someone edits one cell of a Quote line item inline: the
 * optimistic change to show immediately and the form fields to post.
 *
 * Pure and client-safe. Quantity, unit price and line total are kept consistent
 * here (editing one recomputes the others) so the page only applies the plan.
 */
import { priceLine, quotePositiveSubtotalExcluding } from "~/lib/lineItemPricing";
import { parseQuantity, QUANTITY_ERROR } from "./line-item-form";

export type LineItemEditField =
  | "name"
  | "description"
  | "notes"
  | "quantity"
  | "unitPrice"
  | "totalPrice";

export type EditableQuoteLine = {
  id: number;
  quotePartId: string | null;
  name: string | null;
  quantity: number;
  unitPrice: string;
  totalPrice: string;
  description: string | null;
  notes: string | null;
};

export type QuoteLinePatch = Partial<
  Pick<
    EditableQuoteLine,
    "name" | "description" | "notes" | "quantity" | "unitPrice" | "totalPrice"
  >
>;

export type QuoteLineEditPlan =
  /** Unknown line, a blank number or no change: leave the cell as it was. */
  | { kind: "ignore" }
  /** Tell the person why the edit was refused. */
  | { kind: "reject"; message: string }
  /** Apply `patch` optimistically and post `fields` to the `updateLineItem` intent. */
  | { kind: "save"; patch: QuoteLinePatch; fields: Record<string, string> };

export function planQuoteLineItemEdit(
  items: readonly EditableQuoteLine[],
  lineItemId: number,
  field: LineItemEditField,
  value: string,
): QuoteLineEditPlan {
  const current = items.find((item) => item.id === lineItemId);
  if (!current) return { kind: "ignore" };

  const patch: QuoteLinePatch = {};

  if (field === "name") {
    const trimmed = value.trim();
    if (!trimmed) return { kind: "reject", message: "Name is required" };
    patch.name = trimmed;
  }
  if (field === "description") patch.description = value || null;
  if (field === "notes") patch.notes = value || null;

  if (field === "quantity" || field === "unitPrice" || field === "totalPrice") {
    if (!value.trim()) return { kind: "ignore" };
    const quantity = field === "quantity" ? parseQuantity(value) : current.quantity;
    if (quantity === null) return { kind: "reject", message: QUANTITY_ERROR };

    const typed =
      field === "totalPrice"
        ? { totalPrice: value }
        : { unitPrice: field === "unitPrice" ? value : current.unitPrice || "0" };
    // Discount lines are capped by what the other lines add up to.
    const line = priceLine(typed, {
      quantity,
      positiveSubtotal: quotePositiveSubtotalExcluding([...items], lineItemId),
      isPartLinked: current.quotePartId != null,
    });
    if (!line.ok) return { kind: "reject", message: line.error };

    // Saving a cell as it was must not reprice a line whose total does not
    // divide by its quantity.
    const unchanged =
      field === "quantity"
        ? quantity === current.quantity
        : line[field] === current[field] &&
          // A percentage sets the exact total, which the rounded unit price may not show.
          (!value.includes("%") || line.totalPrice === current.totalPrice);
    if (unchanged) return { kind: "ignore" };

    if (field === "quantity") patch.quantity = quantity;
    else patch.unitPrice = line.unitPrice;
    patch.totalPrice = line.totalPrice;
  }

  const fields: Record<string, string> = {
    intent: "updateLineItem",
    lineItemId: lineItemId.toString(),
  };
  if (patch.name !== undefined) fields.name = patch.name ?? "";
  if (patch.description !== undefined) fields.description = patch.description || "";
  if (patch.notes !== undefined) fields.notes = patch.notes || "";
  if (patch.quantity !== undefined) fields.quantity = patch.quantity.toString();
  if (patch.unitPrice !== undefined) fields.unitPrice = patch.unitPrice;
  if (patch.totalPrice !== undefined) fields.totalPrice = patch.totalPrice;

  return { kind: "save", patch, fields };
}

/** True while any part's mesh conversion is still running (the page polls until it is not). */
export function hasConvertingQuoteParts(
  parts: ReadonlyArray<{ conversionStatus: string | null }> | null | undefined,
): boolean {
  return !!parts?.some(
    (part) =>
      part.conversionStatus === "in_progress" ||
      part.conversionStatus === "queued" ||
      part.conversionStatus === "pending",
  );
}
