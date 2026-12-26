import { saveLinks } from "./organizations/links.server";
import { db } from "./db/index.js"
import {
  orders,
  orderLineItems,
  orderAttachments,
  attachments,
} from "./db/schema.js"
import { and, eq, desc, ne } from 'drizzle-orm'
import type { OrderLineItem } from "./db/schema.js"
import type { AddressFields, Customer, Vendor } from "./organizations/types.js"
import { loadAccountRecordMap } from "./organizations/accounts.server.js"
import { allocateOrderNumber } from "./number-generator.js"
import { getOrderAttachments } from "./attachments.js"
import { createEvent } from "./events.js"
import { isFeatureEnabled, FEATURE_FLAGS } from "./featureFlags.js"
import { copyFile } from "./s3.server.js"

export type OrderWithRelations = {
  billingSnapshot?: AddressFields | null;
  shippingSnapshot?: AddressFields | null;
  addressSnapshotAt?: Date | null;
  id: number
  orderNumber: string
  customerAccountId: string | null
  vendorAccountId: string | null
  quoteId: number | null
  sourceQuoteId: number | null
  status: 'Pending' | 'Waiting_For_Shop_Selection' | 'In_Production' | 'In_Inspection' | 'Shipped' | 'Delivered' | 'Completed' | 'Cancelled' | 'Archived'
  totalPrice: string | null
  vendorPay: string | null
  poNumber: string | null
  deliveryDate: Date | null
  deliveryDateStart: Date | null
  leadTimeBusinessDaysMin: number | null
  ndaRequired: boolean
  notes: string | null
  leadTime: number | null
  createdAt: Date
  updatedAt: Date
  customer?: Customer | null
  vendor?: Vendor | null
  lineItems?: OrderLineItem[]
}

export type OrderInput = {
  orderNumber?: string | null
  customerAccountId?: string | null
  vendorAccountId?: string | null
  quoteId?: number | null
  status?: 'Pending' | 'Waiting_For_Shop_Selection' | 'In_Production' | 'In_Inspection' | 'Shipped' | 'Delivered' | 'Completed' | 'Cancelled' | 'Archived'
  vendorPay?: string | null
  vendorPayPercentage?: number
  poNumber?: string | null
  deliveryDate?: Date | null
  leadTime?: number | null
  deliveryDateStart?: Date | null
  leadTimeBusinessDaysMin?: number | null
  ndaRequired?: boolean
}

export type OrderEventContext = {
  userId?: string
  userEmail?: string
}

const ORDER_COLUMNS = {
  billingSnapshot: orders.billingSnapshot,
  shippingSnapshot: orders.shippingSnapshot,
  addressSnapshotAt: orders.addressSnapshotAt,
  id: orders.id,
  orderNumber: orders.orderNumber,
  customerAccountId: orders.customerAccountId,
  vendorAccountId: orders.vendorAccountId,
  quoteId: orders.quoteId,
  sourceQuoteId: orders.sourceQuoteId,
  status: orders.status,
  totalPrice: orders.totalPrice,
  vendorPay: orders.vendorPay,
  poNumber: orders.poNumber,
  deliveryDate: orders.deliveryDate,
  deliveryDateStart: orders.deliveryDateStart,
  leadTimeBusinessDaysMin: orders.leadTimeBusinessDaysMin,
  ndaRequired: orders.ndaRequired,
  notes: orders.notes,
  leadTime: orders.leadTime,
  createdAt: orders.createdAt,
  updatedAt: orders.updatedAt,
}

/** Attach the Customer and Vendor records behind each row's account ids. */
async function withParties<T extends { customerAccountId: string | null; vendorAccountId: string | null }>(
  rows: T[],
): Promise<Array<T & { customer: Customer | null; vendor: Vendor | null }>> {
  const [customersById, vendorsById] = await Promise.all([
    loadAccountRecordMap("customer", rows.map((row) => row.customerAccountId)),
    loadAccountRecordMap("vendor", rows.map((row) => row.vendorAccountId)),
  ])
  return rows.map((row) => ({
    ...row,
    customer: (row.customerAccountId && customersById.get(row.customerAccountId)) || null,
    vendor: (row.vendorAccountId && vendorsById.get(row.vendorAccountId)) || null,
  }))
}

export async function getOrdersWithRelations(): Promise<OrderWithRelations[]> {
  try {
    const result = await withParties(
      await db
      .select(ORDER_COLUMNS)
      .from(orders)
      .where(ne(orders.status, 'Archived'))
      .orderBy(desc(orders.createdAt))
    )

    // Fetch line items for each order
    const ordersWithLineItems = await Promise.all(
      result.map(async (order) => {
        const lineItems = await db
          .select()
          .from(orderLineItems)
          .where(eq(orderLineItems.orderId, order.id))
        
        return {
          ...order,
          lineItems
        }
      })
    )

    return ordersWithLineItems
  } catch (error) {
    console.error('Error fetching orders:', error)
    return []
  }
}

export async function getOrder(id: number): Promise<OrderWithRelations | null> {
  try {
    const result = await withParties(
      await db
      .select(ORDER_COLUMNS)
      .from(orders)
      .where(eq(orders.id, id))
      .limit(1)
    )

    return result[0] || null
  } catch (error) {
    throw new Error(`Failed to get order: ${error}`)
  }
}

export async function getOrderByNumber(orderNumber: string): Promise<OrderWithRelations | null> {
  try {
    const result = await withParties(
      await db
      .select(ORDER_COLUMNS)
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1)
    )

    return result[0] || null
  } catch (error) {
    throw new Error(`Failed to get order by number: ${error}`)
  }
}

export class OrderNumberTakenError extends Error {
  constructor() {
    super('Order number already exists')
  }
}

/**
 * The number to save on an order: the requested one, or the next free one.
 * `order_number` has no unique constraint, so the check only holds because
 * allocateOrderNumber makes every other claim wait until this transaction ends.
 */
async function claimOrderNumber(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  requested?: string | null,
  orderId?: number,
): Promise<string> {
  const nextFree = await allocateOrderNumber(tx)
  if (!requested) return nextFree
  const holders = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.orderNumber, requested))
  if (holders.some((holder) => holder.id !== orderId)) throw new OrderNumberTakenError()
  return requested
}

export async function checkOrderNumberExists(orderNumber: string): Promise<boolean> {
  try {
    const result = await db
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1)

    return result.length > 0
  } catch (error) {
    console.error(`Failed to check order number: ${error}`)
    return false
  }
}

export async function createOrder(orderData: OrderInput, eventContext?: OrderEventContext): Promise<OrderWithRelations> {
  try {
    // Remove orderNumber from orderData before inserting
    const orderDataWithoutOrderNumber = { ...orderData }
    delete orderDataWithoutOrderNumber.orderNumber
    delete orderDataWithoutOrderNumber.vendorPayPercentage // Remove if present for backwards compatibility

    // Calculate vendor pay as 70% of total price (default) or use provided amount
    // Since this is a new order with no line items yet, vendor pay starts at 0
    // It should be set manually or calculated when line items are added
    const vendorPay = orderData.vendorPay || "0"

    const insertResult = await db.transaction(async tx => saveLinks(tx, "orders", null, orderData, async legacy => tx
      .insert(orders)
      .values({
        ...orderDataWithoutOrderNumber,
        ...legacy,
        orderNumber: await claimOrderNumber(tx, orderData.orderNumber),
        vendorPay, // Store as dollar amount
        totalPrice: "0" // Initialize with 0, will be updated when line items are added
      })
      .returning()))

    const newOrder = insertResult[0]
    const orderNumber = newOrder.orderNumber

    // Log event for order creation
    await createEvent({
      entityType: "order",
      entityId: newOrder.id.toString(),
      eventType: "order_created",
      eventCategory: "system",
      title: `Order #${orderNumber} created`,
      description: `New order created with status: ${newOrder.status}`,
      metadata: {
        orderNumber,
        status: newOrder.status,
        customerAccountId: newOrder.customerAccountId,
        vendorAccountId: newOrder.vendorAccountId
      },
      userId: eventContext?.userId,
      userEmail: eventContext?.userEmail,
    })

    const result = await withParties(
      await db
      .select(ORDER_COLUMNS)
      .from(orders)
      .where(eq(orders.id, newOrder.id))
      .limit(1)
    )

    return result[0]
  } catch (error) {
    if (error instanceof OrderNumberTakenError) throw error
    throw new Error(`Failed to create order: ${error}`)
  }
}

export async function updateOrder(id: number, orderData: Partial<OrderInput>, eventContext?: OrderEventContext): Promise<OrderWithRelations> {
  try {
    // Get the current order for comparison
    const currentOrder = await getOrder(id);
    if (!currentOrder) {
      throw new Error('Order not found');
    }

    // Filter out null values for orderNumber since it's required in the database
    const { orderNumber, vendorPayPercentage, ...restData } = orderData;

    // Convert vendorPayPercentage to vendorPay
    const vendorPay = vendorPayPercentage ? vendorPayPercentage.toString() : undefined;

    const updateData = {
      ...restData,
      ...(orderNumber !== undefined && orderNumber !== null && { orderNumber }),
      ...(vendorPay !== undefined && { vendorPay })
    };

    await db.transaction(async tx => saveLinks(tx, "orders", id, orderData, legacy => tx
      .update(orders)
      .set({ ...updateData, ...legacy })
      .where(eq(orders.id, id)).returning()))

    // Track all changes
    const changes: Record<string, unknown> = {};
    const changedFields: string[] = [];

    // Check each field for changes
    if (orderData.status && orderData.status !== currentOrder.status) {
      changes.previousStatus = currentOrder.status;
      changes.newStatus = orderData.status;
      changedFields.push('status');
    }
    if (orderData.vendorAccountId !== undefined && orderData.vendorAccountId !== currentOrder.vendorAccountId) {
      changes.previousVendorId = currentOrder.vendorAccountId;
      changes.newVendorId = orderData.vendorAccountId;
      changedFields.push('vendor');
    }
    if (orderData.customerAccountId !== undefined && orderData.customerAccountId !== currentOrder.customerAccountId) {
      changes.previousCustomerId = currentOrder.customerAccountId;
      changes.newCustomerId = orderData.customerAccountId;
      changedFields.push('customer');
    }
    if (orderData.deliveryDate !== undefined) {
      const newDeliveryDate = orderData.deliveryDate ? new Date(orderData.deliveryDate).toISOString() : null;
      const currentDeliveryDate = currentOrder.deliveryDate ? new Date(currentOrder.deliveryDate).toISOString() : null;
      if (newDeliveryDate !== currentDeliveryDate) {
        changes.deliveryDate = { old: currentDeliveryDate, new: newDeliveryDate };
        changedFields.push('deliveryDate');
      }
    }
    if ('totalPrice' in restData && restData.totalPrice !== currentOrder.totalPrice) {
      changes.previousTotalPrice = currentOrder.totalPrice;
      changes.newTotalPrice = restData.totalPrice as string | null;
      changedFields.push('totalPrice');
    }
    if (updateData.vendorPay !== undefined) {
      // Compare as stored: "700" and "700.00" are the same amount.
      const newVendorPay = updateData.vendorPay === null ? null : Number(updateData.vendorPay).toFixed(2);
      if (newVendorPay !== currentOrder.vendorPay) {
        changes.previousVendorPay = currentOrder.vendorPay;
        changes.newVendorPay = newVendorPay;
        changedFields.push('vendorPay');
      }
    }
    if ('leadTime' in restData && restData.leadTime !== currentOrder.leadTime) {
      changes.previousLeadTime = currentOrder.leadTime;
      changes.newLeadTime = restData.leadTime as number | null;
      changedFields.push('leadTime');
    }
    if ('notes' in restData && restData.notes !== currentOrder.notes) {
      changes.previousNotes = currentOrder.notes;
      changes.newNotes = restData.notes as string | null;
      changedFields.push('notes');
    }
    if ('poNumber' in restData) {
      const newPo = restData.poNumber ?? null;
      const oldPo = currentOrder.poNumber ?? null;
      if (newPo !== oldPo) {
        changes.poNumber = { old: oldPo, new: newPo };
        changedFields.push('poNumber');
      }
    }
    if (orderData.ndaRequired !== undefined && orderData.ndaRequired !== currentOrder.ndaRequired) {
      changes.ndaRequired = { old: currentOrder.ndaRequired, new: orderData.ndaRequired };
      changedFields.push('ndaRequired');
    }

    // Log specific status change event for better visibility
    if (orderData.status && orderData.status !== currentOrder.status) {
      await createEvent({
        entityType: "order",
        entityId: id.toString(),
        eventType: "status_change",
        eventCategory: "status",
        title: `Order status changed to ${orderData.status}`,
        description: `Status changed from ${currentOrder.status} to ${orderData.status}`,
        metadata: {
          orderNumber: currentOrder.orderNumber,
          previousStatus: currentOrder.status,
          newStatus: orderData.status
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      })
    }

    // Log vendor assignment event for better visibility
    if (orderData.vendorAccountId && orderData.vendorAccountId !== currentOrder.vendorAccountId) {
      await createEvent({
        entityType: "order",
        entityId: id.toString(),
        eventType: "vendor_assigned",
        eventCategory: "manufacturing",
        title: `Vendor assigned to order`,
        description: `Vendor ${orderData.vendorAccountId} assigned to order #${currentOrder.orderNumber}`,
        metadata: {
          orderNumber: currentOrder.orderNumber,
          vendorId: orderData.vendorAccountId,
          previousVendorId: currentOrder.vendorAccountId
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      })
    }

    // Log general update event if there were any changes
    if (changedFields.length > 0) {
      await createEvent({
        entityType: "order",
        entityId: id.toString(),
        eventType: "order_updated",
        eventCategory: "system",
        title: `Order #${currentOrder.orderNumber} updated`,
        description: `Updated fields: ${changedFields.join(', ')}`,
        metadata: {
          orderNumber: currentOrder.orderNumber,
          updatedFields: changedFields,
          changes: changes
        },
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      })
    }

    const result = await withParties(
      await db
      .select(ORDER_COLUMNS)
      .from(orders)
      .where(eq(orders.id, id))
      .limit(1)
    )

    return result[0]
  } catch (error) {
    throw new Error(`Failed to update order: ${error}`)
  }
}

export async function deleteOrder(id: number): Promise<void> {
  try {
    await db
      .delete(orders)
      .where(eq(orders.id, id))
  } catch (error) {
    throw new Error(`Failed to delete order: ${error}`)
  }
}

export async function archiveOrder(id: number, eventContext?: OrderEventContext): Promise<void> {
  try {
    const [order] = await db
      .update(orders)
      .set({ status: 'Archived' })
      .where(eq(orders.id, id))
      .returning()

    // Log event for order archival
    await createEvent({
      entityType: "order",
      entityId: id.toString(),
      eventType: "order_archived",
      eventCategory: "system",
      title: `Order #${order.orderNumber} archived`,
      description: `Order has been archived`,
      metadata: {
        orderNumber: order.orderNumber
      },
      userId: eventContext?.userId,
      userEmail: eventContext?.userEmail,
    })
  } catch (error) {
    throw new Error(`Failed to archive order: ${error}`)
  }
}

export async function restoreOrder(id: number, eventContext?: OrderEventContext): Promise<void> {
  try {
    const [order] = await db
      .update(orders)
      .set({ status: 'Pending' })
      .where(and(eq(orders.id, id), eq(orders.status, 'Archived')))
      .returning()

    if (!order) {
      // Already restored, by a second click or in another tab: keep the status it has now.
      if (await getOrder(id)) return
      throw new Error('Order not found')
    }

    // Log event for order restoration
    await createEvent({
      entityType: "order",
      entityId: id.toString(),
      eventType: "order_restored",
      eventCategory: "system",
      title: `Order #${order.orderNumber} restored`,
      description: `Order has been restored from archive`,
      metadata: {
        orderNumber: order.orderNumber,
        previousStatus: 'Archived',
        newStatus: 'Pending'
      },
      userId: eventContext?.userId,
      userEmail: eventContext?.userEmail,
    })
  } catch (error) {
    throw new Error(`Failed to restore order: ${error}`)
  }
}

export async function reassignOrderNumber(id: number, newOrderNumber: string, eventContext?: OrderEventContext): Promise<{ success: boolean; orderNumber?: string; error?: string }> {
  try {
    // Get the current order
    const currentOrder = await getOrder(id)
    if (!currentOrder) {
      return { success: false, error: 'Order not found' }
    }

    const previousOrderNumber = currentOrder.orderNumber

    // Update the order number, unless a different order has it
    await db.transaction(async (tx) => {
      await tx
        .update(orders)
        .set({
          orderNumber: await claimOrderNumber(tx, newOrderNumber, id),
          updatedAt: new Date()
        })
        .where(eq(orders.id, id))
    })

    // Log event for order number change
    await createEvent({
      entityType: "order",
      entityId: id.toString(),
      eventType: "order_number_changed",
      eventCategory: "system",
      title: `Order number changed from ${previousOrderNumber} to ${newOrderNumber}`,
      description: `Order number was reassigned`,
      metadata: {
        previousOrderNumber,
        newOrderNumber,
      },
      userId: eventContext?.userId,
      userEmail: eventContext?.userEmail,
    })

    return { success: true, orderNumber: newOrderNumber }
  } catch (error) {
    if (error instanceof OrderNumberTakenError) return { success: false, error: error.message }
    console.error(`Failed to reassign order number: ${error}`)
    return { success: false, error: 'Failed to reassign order number' }
  }
}

export async function getOrderWithAttachments(id: number) {
  const order = await getOrder(id)
  if (!order) return null

  const attachments = await getOrderAttachments(id)
  
  return {
    ...order,
    attachments
  }
}

export async function getOrderByNumberWithAttachments(orderNumber: string) {
  const order = await getOrderByNumber(orderNumber)
  if (!order) return null

  const attachments = await getOrderAttachments(order.id)
  
  return {
    ...order,
    attachments
  }
}

export async function duplicateOrder(
  orderId: number,
  eventContext?: OrderEventContext
): Promise<{
  success: boolean;
  orderId?: number;
  orderNumber?: string;
  error?: string;
}> {
  try {
    const order = await getOrder(orderId);
    if (!order) {
      return { success: false, error: "Order not found" };
    }

    // Fetch line items for the source order
    const sourceLineItems = await db
      .select()
      .from(orderLineItems)
      .where(
        and(
          eq(orderLineItems.orderId, orderId),
          eq(orderLineItems.isArchived, false)
        )
      );

    const includeAttachments = await isFeatureEnabled(
      FEATURE_FLAGS.DUPLICATE_INCLUDE_ATTACHMENTS
    );
    const sourceOrderAttachments = includeAttachments
      ? await db
          .select({
            attachment: attachments,
          })
          .from(orderAttachments)
          .innerJoin(
            attachments,
            eq(orderAttachments.attachmentId, attachments.id)
          )
          .where(eq(orderAttachments.orderId, orderId))
      : [];

    const result = await db.transaction(async (tx) => {
      // Create the new order record
      const [newOrder] = await saveLinks(tx, "orders", null, order, async legacy => tx
        .insert(orders)
        .values({
          orderNumber: await claimOrderNumber(tx),
          ...legacy,
          customerAccountId: order.customerAccountId,
          vendorAccountId: order.vendorAccountId,
          status: "Pending",
          totalPrice: order.totalPrice,
          vendorPay: order.vendorPay,
          leadTime: order.leadTime,
          ndaRequired: order.ndaRequired,
          // Reset/clear fields
          quoteId: null,
          sourceQuoteId: null,
          deliveryDate: null,
          deliveryDateStart: null,
          leadTimeBusinessDaysMin: null,
          notes: null,
        })
        .returning());

      // Duplicate order line items
      if (sourceLineItems.length > 0) {
        await tx.insert(orderLineItems).values(
          sourceLineItems.map((item) => ({
            orderId: newOrder.id,
            partId: item.partId,
            name: item.name,
            description: item.description,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            totalPrice: item.totalPrice,
            // Exclude notes
            notes: null,
          }))
        );
      }

      return { orderId: newOrder.id, orderNumber: newOrder.orderNumber };
    });

    // Duplicate order-level attachments when feature flag is enabled. Not in the
    // transaction: nobody else can get an order number until that ends, and
    // copying files is slow.
    for (const { attachment } of sourceOrderAttachments) {
      try {
        const sourceKey = attachment.s3Key;
        const fileName =
          sourceKey.split("/").pop() || attachment.fileName;
        const destKey = `orders/${result.orderId}/attachments/${fileName}`;
        await copyFile(sourceKey, destKey);

        let newThumbnailS3Key: string | null = null;
        if (attachment.thumbnailS3Key) {
          const thumbSourceKey = attachment.thumbnailS3Key;
          const thumbFileName =
            thumbSourceKey.split("/").pop() || "thumbnail.png";
          const thumbDestKey = `orders/${result.orderId}/attachments/${thumbFileName}`;
          await copyFile(thumbSourceKey, thumbDestKey);
          newThumbnailS3Key = thumbDestKey;
        }

        await db.transaction(async (tx) => {
          const [newAttachment] = await tx
            .insert(attachments)
            .values({
              s3Bucket: attachment.s3Bucket,
              s3Key: destKey,
              fileName: attachment.fileName,
              contentType: attachment.contentType,
              fileSize: attachment.fileSize,
              thumbnailS3Key: newThumbnailS3Key,
              source: attachment.source ?? "system",
              documentKind: attachment.documentKind,
            })
            .returning();

          await tx.insert(orderAttachments).values({
            orderId: result.orderId,
            attachmentId: newAttachment.id,
          });
        });
      } catch (orderAttachmentCopyError) {
        console.warn(
          "Failed to copy order attachment:",
          orderAttachmentCopyError
        );
      }
    }

    // Only create event log entries after duplication has fully succeeded
    if (!result?.orderId || !result?.orderNumber) {
      return { success: false, error: "Failed to duplicate order" };
    }

    await createEvent({
      entityType: "order",
      entityId: orderId.toString(),
      eventType: "order_duplicated",
      eventCategory: "system",
      title: "Order Duplicated",
      description: `Order ${order.orderNumber} was duplicated as ${result.orderNumber}`,
      metadata: {
        sourceOrderId: orderId,
        sourceOrderNumber: order.orderNumber,
        newOrderId: result.orderId,
        newOrderNumber: result.orderNumber,
      },
      userId: eventContext?.userId,
      userEmail: eventContext?.userEmail,
    });

    await createEvent({
      entityType: "order",
      entityId: result.orderId.toString(),
      eventType: "order_created",
      eventCategory: "system",
      title: "Order Created (Duplicate)",
      description: `Duplicated from order ${order.orderNumber}`,
      metadata: {
        sourceOrderId: orderId,
        sourceOrderNumber: order.orderNumber,
        newOrderNumber: result.orderNumber,
      },
      userId: eventContext?.userId,
      userEmail: eventContext?.userEmail,
    });

    return {
      success: true,
      orderId: result.orderId,
      orderNumber: result.orderNumber,
    };
  } catch (error) {
    console.error("Error duplicating order:", error);
    return { success: false, error: "Failed to duplicate order" };
  }
}
