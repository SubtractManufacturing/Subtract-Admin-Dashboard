import { and, count, desc, eq, sql } from "drizzle-orm";

import { authorize } from "./authorization/authorize";
import { activeActionItems } from "./action-item-feed.server";
import { resolveSatisfiedCustomerMatchReviews } from "./customer-match-review.server";
import { db } from "./db";
import { actionItems, jobReservations, vendorJobUpdates, type UserRole } from "./db/schema";
import { retryRfqImport } from "./rfq-intake/retry.server";

export class ActionItemCommandError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ActionItemCommandError";
  }
}

export type ActionItemActor = {
  userId: string;
  role: UserRole;
};

function isElevated(role: UserRole) {
  return role === "Admin" || role === "Dev";
}

function requireElevated(role: UserRole) {
  if (!isElevated(role)) {
    throw new ActionItemCommandError("Admin or Dev role required", 403);
  }
}

export async function getActionItemsForUser(userId: string) {
  await resolveSatisfiedCustomerMatchReviews();
  const feed = activeActionItems();
  const items = await db
    .select()
    .from(feed)
    .orderBy(desc(feed.createdAt));
  return items.map(({ seenBy, ...item }) => ({
    ...item,
    isUnread: !seenBy.includes(userId),
  }));
}

export async function getActionItemCounts(userId: string) {
  await resolveSatisfiedCustomerMatchReviews();
  const feed = activeActionItems();
  const [row] = await db
    .select({
      totalActive: count(),
      unreadActive: sql<number>`count(*) filter (where not (${userId} = any(${feed.seenBy})))::int`,
    })
    .from(feed);
  return {
    totalActive: Number(row?.totalActive ?? 0),
    unreadActive: Number(row?.unreadActive ?? 0),
  };
}

export async function markActionItemRead(id: string, actor: ActionItemActor) {
  const [updated] = await db
    .update(actionItems)
    .set({
      seenBy: sql`case when not (${actor.userId} = any(${actionItems.seenBy})) then array_append(${actionItems.seenBy}, ${actor.userId}) else ${actionItems.seenBy} end`,
      updatedAt: new Date(),
    })
    .where(and(eq(actionItems.id, id), eq(actionItems.isArchived, false)))
    .returning();
  if (updated) return updated;
  const [reservation] = await db
    .update(jobReservations)
    .set({ seenBy: sql`array_append(${jobReservations.seenBy}, ${actor.userId})` })
    .where(and(
      eq(jobReservations.id, id),
      sql`not (${actor.userId} = any(${jobReservations.seenBy}))`,
    ))
    .returning({ id: jobReservations.id });
  if (reservation) return reservation;
  const [report] = await db
    .update(vendorJobUpdates)
    .set({ seenBy: sql`array_append(${vendorJobUpdates.seenBy}, ${actor.userId})` })
    .where(and(
      eq(vendorJobUpdates.id, id),
      sql`${vendorJobUpdates.message} is not null and ${vendorJobUpdates.repliedAt} is null`,
      sql`not (${actor.userId} = any(${vendorJobUpdates.seenBy}))`,
    ))
    .returning({ id: vendorJobUpdates.id });
  return report ?? null;
}

export async function resolveActionItem(
  id: string,
  actor: ActionItemActor,
  resolution?: string,
) {
  const [item] = await db
    .select()
    .from(actionItems)
    .where(and(eq(actionItems.id, id), eq(actionItems.isArchived, false)))
    .limit(1);
  if (!item) throw new ActionItemCommandError("Action Item not found", 404);
  if (item.type === "rfq_import_failure") {
    throw new ActionItemCommandError(
      "RFQ import failures resolve automatically after a successful import",
      409,
    );
  }
  if (item.type === "customer_match_review") {
    // Same audience as the merge tool the item links to.
    const decision = authorize(
      { kind: "staff", userId: actor.userId, email: "", name: null, role: actor.role },
      "customer-match-review.resolve",
    );
    if (!decision.allowed) {
      throw new ActionItemCommandError("Admin or Dev role required", 403);
    }
  }
  const now = new Date();
  const [updated] = await db
    .update(actionItems)
    .set({
      status: "resolved",
      resolvedAt: now,
      resolvedBy: actor.userId,
      resolution:
        resolution ??
        (item.type === "customer_match_review" ? "Not duplicates" : "Reviewed"),
      updatedAt: now,
    })
    .where(and(eq(actionItems.id, id), eq(actionItems.status, "active")))
    .returning();
  if (!updated) {
    throw new ActionItemCommandError("Action Item is no longer active", 409);
  }
  return updated;
}

export async function retryActionItemNow(id: string, actor: ActionItemActor) {
  requireElevated(actor.role);
  const [item] = await db
    .select()
    .from(actionItems)
    .where(
      and(
        eq(actionItems.id, id),
        eq(actionItems.type, "rfq_import_failure"),
        eq(actionItems.status, "active"),
        eq(actionItems.isArchived, false),
      ),
    )
    .limit(1);
  if (!item?.entityId) {
    throw new ActionItemCommandError("RFQ import Action Item not found", 404);
  }
  if (!(await retryRfqImport(item.entityId))) {
    throw new ActionItemCommandError("RFQ import ledger entry not found", 404);
  }
}

export async function softDeleteActionItem(id: string, actor: ActionItemActor) {
  requireElevated(actor.role);
  const [existing] = await db
    .select({ type: actionItems.type, status: actionItems.status })
    .from(actionItems)
    .where(and(eq(actionItems.id, id), eq(actionItems.isArchived, false)))
    .limit(1);
  if (existing?.type === "customer_match_review" && existing.status === "active") {
    throw new ActionItemCommandError(
      "Customer match reviews cannot be deleted; merge the Customers or resolve the item",
      409,
    );
  }
  const now = new Date();
  const [updated] = await db
    .update(actionItems)
    .set({
      isArchived: true,
      deletedAt: now,
      deletedBy: actor.userId,
      updatedAt: now,
    })
    .where(and(eq(actionItems.id, id), eq(actionItems.isArchived, false)))
    .returning();
  return updated ?? null;
}
