import { db } from "./db/index.js"
import { orderLineItems, quoteLineItems, parts, quoteParts } from "./db/schema.js"
import { eq, and } from 'drizzle-orm'
import type { OrderLineItem, QuoteLineItem, Part, QuotePart } from "./db/schema.js"

export type OrderLineItemWithPart = OrderLineItem & {
  part?: Part | null
}

export type QuoteLineItemWithPart = QuoteLineItem & {
  quotePart?: QuotePart | null
}

// Order Line Items
export async function getOrderLineItems(orderId: number): Promise<OrderLineItemWithPart[]> {
  try {
    const result = await db
      .select({
        id: orderLineItems.id,
        orderId: orderLineItems.orderId,
        partId: orderLineItems.partId,
        name: orderLineItems.name,
        description: orderLineItems.description,
        quantity: orderLineItems.quantity,
        unitPrice: orderLineItems.unitPrice,
        totalPrice: orderLineItems.totalPrice,
        notes: orderLineItems.notes,
        isArchived: orderLineItems.isArchived,
        archivedAt: orderLineItems.archivedAt,
        hardDeleteAt: orderLineItems.hardDeleteAt,
        part: parts
      })
      .from(orderLineItems)
      .leftJoin(parts, eq(orderLineItems.partId, parts.id))
      .where(
        and(
          eq(orderLineItems.orderId, orderId),
          eq(orderLineItems.isArchived, false),
        ),
      )
      .orderBy(orderLineItems.id)

    return result
  } catch (error) {
    console.error('Error fetching order line items:', error)
    return []
  }
}

// Quote Line Items
export async function getQuoteLineItems(quoteId: number): Promise<QuoteLineItemWithPart[]> {
  try {
    const result = await db
      .select({
        id: quoteLineItems.id,
        quoteId: quoteLineItems.quoteId,
        quotePartId: quoteLineItems.quotePartId,
        name: quoteLineItems.name,
        quantity: quoteLineItems.quantity,
        unitPrice: quoteLineItems.unitPrice,
        totalPrice: quoteLineItems.totalPrice,
        leadTimeDays: quoteLineItems.leadTimeDays,
        description: quoteLineItems.description,
        notes: quoteLineItems.notes,
        sortOrder: quoteLineItems.sortOrder,
        isArchived: quoteLineItems.isArchived,
        archivedAt: quoteLineItems.archivedAt,
        hardDeleteAt: quoteLineItems.hardDeleteAt,
        createdAt: quoteLineItems.createdAt,
        updatedAt: quoteLineItems.updatedAt,
        quotePart: quoteParts
      })
      .from(quoteLineItems)
      .leftJoin(quoteParts, eq(quoteLineItems.quotePartId, quoteParts.id))
      .where(
        and(
          eq(quoteLineItems.quoteId, quoteId),
          eq(quoteLineItems.isArchived, false),
        ),
      )
      .orderBy(quoteLineItems.sortOrder, quoteLineItems.id)

    return result
  } catch (error) {
    console.error('Error fetching quote line items:', error)
    return []
  }
}
