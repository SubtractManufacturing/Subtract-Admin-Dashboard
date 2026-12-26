import { db } from "./db/client";
import {
  orderLineItems,
  parts,
  orders,
  quoteLineItems,
  type OrderLineItem,
  type NewOrderLineItem,
  type Part,
} from "./db/schema";
import { eq, and } from "drizzle-orm";
import { createEvent } from "./events";
import { extendedFromOrderLine, extendedFromQuoteLine, sumMoney } from "./lineItemPricing";

export type PartDrawing = {
  id: string;
  fileName: string;
  contentType: string | null;
  fileSize: number | null;
  signedUrl: string;
  thumbnailSignedUrl: string | null;
};

export type LineItemWithPart = {
  lineItem: OrderLineItem;
  part: (Part & { drawings?: PartDrawing[] }) | null;
};

export type LineItemEventContext = {
  userId?: string;
  userEmail?: string;
};

export async function getLineItemsByOrderId(
  orderId: number
): Promise<LineItemWithPart[]> {
  return await db
    .select({
      lineItem: orderLineItems,
      part: parts,
    })
    .from(orderLineItems)
    .leftJoin(parts, eq(orderLineItems.partId, parts.id))
    .where(
      and(
        eq(orderLineItems.orderId, orderId),
        eq(orderLineItems.isArchived, false),
      ),
    );
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * What an order's lines add up to. A line still at its quoted quantity and unit
 * price counts at the quoted line total, which is what the customer accepted:
 * $1,234.50 for 1000 pieces has a unit price of $1.23, and 1000 x $1.23 is less.
 */
async function sumOrderLines(tx: Tx | typeof db, orderId: number): Promise<number> {
  const lines = await tx
    .select()
    .from(orderLineItems)
    .where(
      and(
        eq(orderLineItems.orderId, orderId),
        eq(orderLineItems.isArchived, false),
      ),
    );
  const quoted = await tx
    .select({ line: quoteLineItems })
    .from(quoteLineItems)
    .innerJoin(orders, eq(orders.sourceQuoteId, quoteLineItems.quoteId))
    .where(and(eq(orders.id, orderId), eq(quoteLineItems.isArchived, false)));

  return sumMoney(
    lines.map((item) => {
      const same = quoted.filter(
        ({ line }) =>
          line.quantity === item.quantity && line.unitPrice === item.unitPrice,
      );
      const match = same.find(({ line }) => line.name === item.name) ?? same[0];
      if (!match) return extendedFromOrderLine(item);
      quoted.splice(quoted.indexOf(match), 1);
      return extendedFromQuoteLine(match.line);
    }),
  );
}

export async function recalculateOrderTotal(orderId: number): Promise<number> {
  return db.transaction(async (tx) => {
    // Lock the order first, so two edits at once cannot each miss the other's line.
    await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).for("update");
    const total = await sumOrderLines(tx, orderId);
    await tx
      .update(orders)
      .set({
        totalPrice: total.toFixed(2),
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderId));
    return total;
  });
}

// Helper function to recalculate and update order total
async function updateOrderTotal(orderId: number): Promise<number> {
  return recalculateOrderTotal(orderId);
}

export async function createLineItem(
  data: NewOrderLineItem,
  eventContext?: LineItemEventContext
): Promise<OrderLineItem> {
  const unitNum =
    typeof data.unitPrice === "string"
      ? parseFloat(data.unitPrice)
      : Number(data.unitPrice);
  if (
    data.partId != null &&
    !Number.isNaN(unitNum) &&
    unitNum < 0
  ) {
    throw new Error(
      "Part-linked line items cannot have a negative unit price"
    );
  }

  const [lineItem] = await db.insert(orderLineItems).values(data).returning();

  // Update the order's totalPrice
  const newTotal = await updateOrderTotal(data.orderId);

  // Log event
  await createEvent({
    entityType: "order",
    entityId: data.orderId.toString(),
    eventType: "line_item_added",
    eventCategory: "system",
    title: "Line Item Added",
    description: `Added line item for part ${data.partId || "(no part)"}`,
    metadata: {
      lineItemId: lineItem.id,
      partId: data.partId,
      quantity: data.quantity,
      unitPrice: data.unitPrice,
      newOrderTotal: newTotal.toFixed(2),
    },
    userId: eventContext?.userId,
    userEmail: eventContext?.userEmail,
  });

  return lineItem;
}

export async function updateLineItem(
  id: number,
  data: Partial<NewOrderLineItem>,
  eventContext?: LineItemEventContext
): Promise<OrderLineItem> {
  // Get the current line item before updating
  const currentLineItem = await getLineItem(id);
  if (!currentLineItem) {
    throw new Error(`Line item ${id} not found`);
  }

  // Calculate the old order total before the update
  const oldOrderTotal = await sumOrderLines(db, currentLineItem.orderId);

  const mergedPartId =
    data.partId !== undefined ? data.partId : currentLineItem.partId;
  const mergedUnitRaw =
    data.unitPrice !== undefined
      ? data.unitPrice
      : currentLineItem.unitPrice;
  const mergedUnit =
    typeof mergedUnitRaw === "string"
      ? parseFloat(mergedUnitRaw)
      : Number(mergedUnitRaw);
  if (
    mergedPartId != null &&
    !Number.isNaN(mergedUnit) &&
    mergedUnit < 0
  ) {
    throw new Error(
      "Part-linked line items cannot have a negative unit price"
    );
  }

  const [updated] = await db
    .update(orderLineItems)
    .set(data)
    .where(eq(orderLineItems.id, id))
    .returning();

  // Update the order's totalPrice and get the new total
  const newOrderTotal = await updateOrderTotal(updated.orderId);

  // Create separate events for each field that changed
  const eventPromises: Promise<unknown>[] = [];

  // Price change event
  if (
    data.unitPrice !== undefined &&
    data.unitPrice !== currentLineItem.unitPrice
  ) {
    eventPromises.push(
      createEvent({
        entityType: "order",
        entityId: updated.orderId.toString(),
        eventType: "line_item_updated",
        eventCategory: "system",
        title: "Price Updated",
        description: `From $${oldOrderTotal.toFixed(
          2
        )} to $${newOrderTotal.toFixed(2)}`,
        metadata: {
          lineItemId: id,
          lineItemName: updated.name,
          fieldChanged: "unitPrice",
          lineItem: {
            previousUnitPrice: currentLineItem.unitPrice,
            newUnitPrice: data.unitPrice,
            quantity: updated.quantity,
          },
          orderTotals: {
            previousOrderTotal: oldOrderTotal.toFixed(2),
            newOrderTotal: newOrderTotal.toFixed(2),
          },
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      })
    );
  }

  // Quantity change event
  if (
    data.quantity !== undefined &&
    data.quantity !== currentLineItem.quantity
  ) {
    eventPromises.push(
      createEvent({
        entityType: "order",
        entityId: updated.orderId.toString(),
        eventType: "line_item_updated",
        eventCategory: "system",
        title: "Quantity Updated",
        description: `From $${oldOrderTotal.toFixed(
          2
        )} to $${newOrderTotal.toFixed(2)}`,
        metadata: {
          lineItemId: id,
          lineItemName: updated.name,
          fieldChanged: "quantity",
          lineItem: {
            previousQuantity: currentLineItem.quantity,
            newQuantity: data.quantity,
            unitPrice: updated.unitPrice,
          },
          orderTotals: {
            previousOrderTotal: oldOrderTotal.toFixed(2),
            newOrderTotal: newOrderTotal.toFixed(2),
          },
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      })
    );
  }

  // Name change event
  if (data.name !== undefined && data.name !== currentLineItem.name) {
    eventPromises.push(
      createEvent({
        entityType: "order",
        entityId: updated.orderId.toString(),
        eventType: "line_item_updated",
        eventCategory: "system",
        title: "Line Item Name Updated",
        description: `Name changed from "${currentLineItem.name}" to "${data.name}"`,
        metadata: {
          lineItemId: id,
          lineItemName: updated.name,
          fieldChanged: "name",
          previousValue: currentLineItem.name,
          newValue: data.name,
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      })
    );
  }

  // Description change event
  if (
    data.description !== undefined &&
    data.description !== currentLineItem.description
  ) {
    eventPromises.push(
      createEvent({
        entityType: "order",
        entityId: updated.orderId.toString(),
        eventType: "line_item_updated",
        eventCategory: "system",
        title: "Line Item Description Updated",
        description: `Description updated for ${updated.name}`,
        metadata: {
          lineItemId: id,
          lineItemName: updated.name,
          fieldChanged: "description",
          previousValue: currentLineItem.description,
          newValue: data.description,
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      })
    );
  }

  // Part ID change event
  if (data.partId !== undefined && data.partId !== currentLineItem.partId) {
    eventPromises.push(
      createEvent({
        entityType: "order",
        entityId: updated.orderId.toString(),
        eventType: "line_item_updated",
        eventCategory: "system",
        title: "Line Item Part Updated",
        description: `Part association changed for ${updated.name}`,
        metadata: {
          lineItemId: id,
          lineItemName: updated.name,
          fieldChanged: "partId",
          previousValue: currentLineItem.partId,
          newValue: data.partId,
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      })
    );
  }

  // Notes change event
  if (data.notes !== undefined && data.notes !== currentLineItem.notes) {
    eventPromises.push(
      createEvent({
        entityType: "order",
        entityId: updated.orderId.toString(),
        eventType: "line_item_updated",
        eventCategory: "system",
        title: "Line Item Notes Updated",
        description: `Notes updated for ${updated.name}`,
        metadata: {
          lineItemId: id,
          lineItemName: updated.name,
          fieldChanged: "notes",
          previousValue: currentLineItem.notes,
          newValue: data.notes,
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      })
    );
  }

  // Execute all event creations
  await Promise.all(eventPromises);

  return updated;
}

export async function deleteLineItem(
  id: number,
  eventContext?: LineItemEventContext
): Promise<void> {
  // Get line item details before deletion for logging
  const lineItem = await getLineItem(id);

  if (!lineItem) {
    return; // Line item doesn't exist, nothing to delete
  }

  // Delete the line item
  await db.delete(orderLineItems).where(eq(orderLineItems.id, id));

  // Update the order's totalPrice
  const newTotal = await updateOrderTotal(lineItem.orderId);

  // Log event
  await createEvent({
    entityType: "order",
    entityId: lineItem.orderId.toString(),
    eventType: "line_item_deleted",
    eventCategory: "system",
    title: "Line Item Deleted",
    description: `Deleted line item ${id}`,
    metadata: {
      lineItemId: id,
      partId: lineItem.partId,
      quantity: lineItem.quantity,
      unitPrice: lineItem.unitPrice,
      newOrderTotal: newTotal.toFixed(2),
    },
    userId: eventContext?.userId,
    userEmail: eventContext?.userEmail,
  });
}

export async function getLineItem(id: number): Promise<OrderLineItem | null> {
  const [lineItem] = await db
    .select()
    .from(orderLineItems)
    .where(eq(orderLineItems.id, id));
  return lineItem || null;
}
