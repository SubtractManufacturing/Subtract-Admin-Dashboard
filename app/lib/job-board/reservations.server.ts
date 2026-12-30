import { and, eq, isNull } from "drizzle-orm";
import { authorize } from "~/lib/authorization/authorize";
import { notifyNewActionItem } from "~/lib/action-item-discord.server";
import { db } from "~/lib/db";
import {
  accounts,
  jobReservations as holds,
  orders,
  organizations,
  portalJobHolds,
  vendorJobUpdates,
} from "~/lib/db/schema";
import { createEvent } from "~/lib/events";
import type { OrderEventContext, OrderInput } from "~/lib/orders";
import { lockAccountOrganization } from "~/lib/organizations/account-lock.server";
import {
  actorColumns,
  changeInShop,
  recordShopEvent,
} from "~/lib/vendor-portal/access.server";
import type { VendorActor } from "~/lib/vendor-portal/gate.server";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function orderReservation(
  orderId: number,
  tx: Tx | typeof db = db,
) {
  const [hold] = await tx
    .select({
      id: holds.id,
      vendorId: holds.vendorAccountId,
      name: organizations.name,
      accountArchived: accounts.isArchived,
      organizationArchived: organizations.isArchived,
    })
    .from(holds)
    .innerJoin(accounts, eq(holds.vendorAccountId, accounts.id))
    .innerJoin(organizations, eq(accounts.organizationId, organizations.id))
    .where(eq(holds.orderId, orderId));
  return hold ?? null;
}

/**
 * Whether any shop holds the job. Call after locking the order. A portal member
 * can't read another shop's reservation, only that one exists.
 */
export async function isHeld(actor: VendorActor, orderId: number, tx: Tx) {
  if (actor.source !== "portal") return !!(await orderReservation(orderId, tx));
  const held = await tx
    .select({ orderId: portalJobHolds.orderId })
    .from(portalJobHolds)
    .where(eq(portalJobHolds.orderId, orderId));
  return held.length > 0;
}

/**
 * The shop's name, or null if it is archived. Call before locking an order:
 * merges lock organizations first and orders later. A portal member's access
 * check already holds these locks.
 */
async function lockShop(actor: VendorActor, tx: Tx) {
  const portal = actor.source === "portal";
  const account = eq(accounts.id, actor.vendorAccountId);
  const organizationId = portal
    ? null
    : await lockAccountOrganization(tx, account, "share");
  if (!portal && !organizationId) return null;
  const query = tx
    .select({ name: organizations.name })
    .from(accounts)
    .innerJoin(organizations, eq(accounts.organizationId, organizations.id))
    .where(
      and(
        account,
        // A merge may have moved the account while this waited.
        organizationId ? eq(organizations.id, organizationId) : undefined,
        eq(accounts.type, "vendor"),
        eq(accounts.isArchived, false),
        eq(organizations.isArchived, false),
      ),
    );
  const [shop] = await (portal ? query : query.for("share", { of: accounts }));
  return shop ?? null;
}

export async function reserveJob(actor: VendorActor, orderNumber: string) {
  const result = await changeInShop(actor, async (tx) => {
    const shop = await lockShop(actor, tx);
    // Then lock the order for every transition, including when no hold exists yet.
    const rows = await tx
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.orderNumber, orderNumber),
          eq(orders.status, "Waiting_For_Shop_Selection"),
          isNull(orders.vendorId),
          isNull(orders.vendorAccountId),
        ),
      )
      .for("update");
    if (
      rows.length !== 1 ||
      !authorize(actor, "board.reserve", {
        type: "board-post",
        id: orderNumber,
        open: true,
        vendorAccountId: null,
      }).allowed
    )
      return false;
    const orderId = rows[0].id;
    const existing = await orderReservation(orderId, tx);
    if (existing) return existing.vendorId === actor.vendorAccountId;
    if (await isHeld(actor, orderId, tx)) return false;
    if (!shop) return false;
    const [reservation] = await tx
      .insert(holds)
      .values({
        orderId,
        vendorAccountId: actor.vendorAccountId,
        ...actorColumns(actor),
      })
      .returning({ id: holds.id });
    await recordShopEvent(tx, actor, orderId, {
      eventType: "job_reserved",
      eventCategory: "manufacturing",
      title: `Dibs pending approval for ${shop.name}`,
    });
    return reservation.id;
  });
  if (typeof result === "boolean") return result;
  void notifyNewActionItem(result);
  return true;
}

export async function releaseReservation(
  orderId: number,
  id: string,
  actor: OrderEventContext,
) {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.id, orderId))
      .for("update");
    const [removed] = await tx
      .delete(holds)
      .where(and(eq(holds.orderId, orderId), eq(holds.id, id)))
      .returning();
    if (!removed) return false;
    await tx.insert(vendorJobUpdates).values({
      orderId,
      vendorAccountId: removed.vendorAccountId,
      kind: "denied",
    });
    await createEvent(
      {
        entityType: "order",
        entityId: String(orderId),
        eventType: "job_reservation_released",
        eventCategory: "manufacturing",
        title: "Dibs released",
        metadata: { vendorAccountId: removed.vendorAccountId },
        userId: actor.userId,
      },
      tx,
    );
    return true;
  });
}

export class ReservationConflict extends Error {}

// Run in the same transaction as the staff edit. A stale approval must never
// turn into a new assignment after a release or a competing review.
export async function checkOrderReservation(
  tx: Tx,
  orderId: number,
  changes: Partial<OrderInput>,
  review?: { reservationId: string | null },
) {
  if (
    !review &&
    changes.vendorAccountId === undefined &&
    changes.status === undefined
  )
    return;
  const [order] = await tx
    .select({
      status: orders.status,
      vendor: orders.vendorAccountId,
      legacy: orders.vendorId,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .for("update");
  if (order?.status !== "Waiting_For_Shop_Selection") {
    if (review) throw new ReservationConflict();
    return;
  }
  const hold = await orderReservation(orderId, tx);
  if (review && (hold?.id ?? null) !== review.reservationId)
    throw new ReservationConflict();
  if (!hold) return;
  if (review) {
    if (
      order.vendor ||
      order.legacy ||
      hold.vendorId !== changes.vendorAccountId ||
      hold.accountArchived ||
      hold.organizationArchived ||
      changes.status !== "Pending"
    )
      throw new ReservationConflict();
    await tx.insert(vendorJobUpdates).values({
      orderId,
      vendorAccountId: hold.vendorId,
      kind: "approved",
    });
  } else if (changes.vendorAccountId || changes.status === "In_Production") {
    throw new ReservationConflict();
  }
  if (changes.status && changes.status !== "Waiting_For_Shop_Selection")
    await tx.delete(holds).where(eq(holds.orderId, orderId));
}
