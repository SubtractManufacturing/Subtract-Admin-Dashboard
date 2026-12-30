/**
 * What happens when someone edits one cell of an Order line item inline: the
 * form fields to post, or the reason the edit is refused.
 *
 * Pure and client-safe. The whole row is posted each time; the line total goes
 * with it only when the price was edited, and the server recomputes the rest.
 */
import {
  orderPositiveSubtotalExcluding,
  priceLine,
} from "~/lib/lineItemPricing";

export type LineItemEditField =
  | "name"
  | "description"
  | "notes"
  | "quantity"
  | "unitPrice"
  | "totalPrice";

export type EditableOrderLine = {
  id: number;
  partId: string | null;
  name: string | null;
  description: string | null;
  notes: string | null;
  quantity: number;
  unitPrice: string | null;
  totalPrice: string | null;
};

export type OrderLineEditPlan =
  /** Unknown line: nothing to do. */
  | { kind: "ignore" }
  /** Tell the person why the edit was refused. */
  | { kind: "reject"; message: string }
  /** Post `fields` to the `updateLineItem` intent. */
  | { kind: "save"; fields: Record<string, string> };

export const QUANTITY_ERROR = "Quantity must be a whole number of 1 or more";

/** A quantity as typed, or null when it is not a whole number of 1 or more. */
export function parseQuantity(raw: string): number | null {
  const value = raw.trim();
  const quantity = /^\d+$/.test(value) ? Number(value) : 0;
  // The column is a 32-bit integer.
  return quantity >= 1 && quantity <= 2_147_483_647 ? quantity : null;
}

export function planOrderLineItemEdit(
  lines: readonly EditableOrderLine[],
  lineItemId: number,
  field: LineItemEditField,
  value: string,
): OrderLineEditPlan {
  const existing = lines.find((line) => line.id === lineItemId);
  if (!existing) return { kind: "ignore" };

  if (field === "name" && !value.trim()) {
    return { kind: "reject", message: "Name is required" };
  }

  // A blank or zero quantity keeps the stored one rather than failing the save.
  let quantity = existing.quantity;
  if (field === "quantity" && parseInt(value, 10)) {
    const parsed = parseQuantity(value);
    if (parsed === null) return { kind: "reject", message: QUANTITY_ERROR };
    quantity = parsed;
  }

  let unitPrice = existing.unitPrice || "0";
  let totalPrice: string | undefined;
  // Saving the cell as it was must not reprice a line whose total does not
  // divide by its quantity.
  if (field === "unitPrice" && value.trim() !== existing.unitPrice) {
    const priced = priceLine({ unitPrice: value }, {
      quantity,
      // Discount lines are capped by what the other lines add up to.
      positiveSubtotal: orderPositiveSubtotalExcluding([...lines], lineItemId),
      isPartLinked: !!existing.partId,
    });
    if (!priced.ok) return { kind: "reject", message: priced.error };
    ({ unitPrice, totalPrice } = priced);
  }

  const fields: Record<string, string> = {
    intent: "updateLineItem",
    lineItemId: lineItemId.toString(),
    name: field === "name" ? value.trim() : existing.name || "",
    description: field === "description" ? value : existing.description || "",
    notes: field === "notes" ? value : existing.notes || "",
    quantity: quantity.toString(),
    unitPrice,
  };
  if (totalPrice !== undefined) fields.totalPrice = totalPrice;
  if (existing.partId) fields.partId = existing.partId;

  return { kind: "save", fields };
}

/**
 * True while any line's part is still being converted to a mesh, including a
 * part with a CAD file whose conversion has not been recorded yet.
 */
export function hasConvertingOrderParts(
  parts: ReadonlyArray<{
    meshConversionStatus?: string | null;
    partFileUrl?: string | null;
  } | null>,
): boolean {
  return parts.some((part) => {
    if (!part) return false;
    return (
      part.meshConversionStatus === "in_progress" ||
      part.meshConversionStatus === "queued" ||
      part.meshConversionStatus === "pending" ||
      (!!part.partFileUrl && !part.meshConversionStatus)
    );
  });
}
