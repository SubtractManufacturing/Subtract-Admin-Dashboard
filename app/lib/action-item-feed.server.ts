import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "./db";
import {
  accounts,
  actionItems,
  jobReservations as reservations,
  orders,
  organizations,
  vendorJobUpdates as updates,
  type ActionItem,
} from "./db/schema";

// Staff can act as a shop from the Dev preview. Say so instead of implying the
// shop did it.
const shopName = (staffId: AnyPgColumn) =>
  sql`${organizations.name} || case when ${staffId} is null then '' else ' (Dev preview)' end`;

type FeedType = ActionItem["type"] | "dibs_review" | "vendor_report";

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
      description: sql<string>`${shopName(reservations.userId)} || ' is waiting for approval.'`,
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

  const reports = db
    .select({
      id: updates.id,
      type: sql<FeedType>`'vendor_report'`,
      title: sql<string>`'Vendor ' || ${updates.kind} || ' on order ' || ${orders.orderNumber}`,
      description: sql<string>`${shopName(updates.userId)} || ' · ' || ${updates.message}`,
      entityType: sql<string>`'order'`,
      entityId: orders.orderNumber,
      metadata: sql<Record<string, unknown>>`'{}'::jsonb`,
      seenBy: updates.seenBy,
      createdAt: updates.createdAt,
    })
    .from(updates)
    .innerJoin(orders, eq(orders.id, updates.orderId))
    .innerJoin(accounts, eq(accounts.id, updates.vendorAccountId))
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .where(and(isNotNull(updates.message), isNull(updates.repliedAt)));
  return stored.unionAll(dibs).unionAll(reports).as("active_items");
}
