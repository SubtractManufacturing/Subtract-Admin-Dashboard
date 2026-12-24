import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import {
  accounts,
  actionItems,
  jobReservations as reservations,
  orders,
  organizations,
  type ActionItem,
} from "./db/schema";

type FeedType = ActionItem["type"] | "dibs_review";

// Use the same live rows for the staff list, sidebar badge and dashboard count.
// A new hold on a previously released order has its own ID and read state.
export function activeActionItems() {
  const stored = db
    .select({
      id: actionItems.id,
      type: sql<FeedType>`${actionItems.type}::text`.as("type"),
      title: actionItems.title,
      description: actionItems.description,
      entityType: actionItems.entityType,
      entityId: actionItems.entityId,
      metadata: actionItems.metadata,
      seenBy: actionItems.seenBy,
      createdAt: actionItems.createdAt,
    })
    .from(actionItems)
    .where(
      and(eq(actionItems.status, "active"), eq(actionItems.isArchived, false)),
    );

  const dibs = db
    .select({
      id: reservations.id,
      type: sql<FeedType>`'dibs_review'`,
      title: sql<string>`'Dibs on order ' || ${orders.orderNumber}`,
      description: sql<string>`${organizations.name} || ' is waiting for approval.'`,
      entityType: sql<string>`'order'`,
      entityId: orders.orderNumber,
      metadata: sql<Record<string, unknown>>`'{}'::jsonb`,
      seenBy: reservations.seenBy,
      createdAt: reservations.createdAt,
    })
    .from(reservations)
    .innerJoin(orders, eq(orders.id, reservations.orderId))
    .innerJoin(accounts, eq(accounts.id, reservations.vendorAccountId))
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .where(
      and(
        eq(orders.status, "Waiting_For_Shop_Selection"),
        isNull(orders.vendorAccountId),
        isNull(orders.vendorId),
      ),
    );

  return stored.unionAll(dibs).as("active_items");
}
