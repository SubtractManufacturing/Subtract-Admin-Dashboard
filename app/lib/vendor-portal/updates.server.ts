import { json } from "@remix-run/node";
import { and, count, desc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { notifyNewActionItem } from "~/lib/action-item-discord.server";
import { authorize } from "~/lib/authorization/authorize";
import { db } from "~/lib/db";
import {
  orders,
  portalNoticeOrders,
  vendorJobUpdates as updates,
} from "~/lib/db/schema";
import { createEvent } from "~/lib/events";
import { isUuid } from "~/lib/organizations/types";
import {
  actorColumns,
  assertInShop,
  changeInShop,
  inShop,
  recordShopEvent,
} from "./access.server";
import { notFound, type VendorActor } from "./gate.server";
import { assignedCurrentOrders } from "./jobs.server";

function unread(actor: VendorActor) {
  assertInShop(actor);
  return and(
    eq(updates.vendorAccountId, actor.vendorAccountId),
    isNull(updates.vendorReadAt),
    or(isNull(updates.message), isNotNull(updates.repliedAt)),
  );
}

export async function unreadCount(actor: VendorActor) {
  const [row] = await db
    .select({ total: count() })
    .from(updates)
    .where(unread(actor));
  return row.total;
}

export async function markRead(actor: VendorActor, id: string) {
  if (!isUuid(id)) return false;
  const { userId, portalUserId } = actorColumns(actor);
  const rows = await inShop(actor, () =>
    db
      .update(updates)
      .set({
        vendorReadAt: new Date(),
        vendorReadBy: userId,
        vendorReadByPortalUser: portalUserId,
      })
      .where(and(eq(updates.id, id), unread(actor)))
      .returning({ id: updates.id }),
  );
  return rows.length > 0;
}

export function listUpdates(actor: VendorActor) {
  const time =
    sql<Date>`coalesce(${updates.repliedAt}, ${updates.createdAt})`.mapWith(
      updates.createdAt,
    );
  return db
    .select({
      id: updates.id,
      kind: updates.kind,
      message: updates.message,
      reply: updates.reply,
      // A past job may now belong to another shop. Its members can still read
      // their own notices, which need only the number.
      orderNumber: sql<string>`coalesce(${orders.orderNumber}, ${portalNoticeOrders.orderNumber})`,
      time,
      unread: sql<boolean>`${unread(actor)}`,
      assigned: sql<boolean>`coalesce(${orders.vendorAccountId} = ${actor.vendorAccountId} and ${orders.status} <> 'Archived', false)`,
    })
    .from(updates)
    .leftJoin(orders, eq(orders.id, updates.orderId))
    .leftJoin(
      portalNoticeOrders,
      eq(portalNoticeOrders.orderId, updates.orderId),
    )
    .where(eq(updates.vendorAccountId, actor.vendorAccountId))
    .orderBy(desc(time), desc(updates.id));
}

export async function reportJob(
  actor: VendorActor,
  orderNumber: string,
  form: FormData,
  headers: Headers,
) {
  const kind = form.get("kind");
  const raw = form.get("message");
  const message = typeof raw === "string" ? raw.trim() : "";
  if (
    (kind !== "delay" && kind !== "problem" && kind !== "question") ||
    !message ||
    message.length > 2000
  )
    return json(
      {
        error: "Choose a topic and enter a message of up to 2,000 characters.",
      },
      { status: 400, headers },
    );
  const id = await changeInShop(actor, async (tx) => {
    const rows = await tx
      .select({ id: orders.id, vendorAccountId: orders.vendorAccountId })
      .from(orders)
      .where(
        and(assignedCurrentOrders(actor), eq(orders.orderNumber, orderNumber)),
      )
      .for("update");
    const job = rows[0];
    if (
      rows.length !== 1 ||
      !job.vendorAccountId ||
      !authorize(actor, "vendor.job.report", {
        type: "vendor-job",
        id: orderNumber,
        vendorAccountId: job.vendorAccountId,
      }).allowed
    )
      notFound(headers);
    const [report] = await tx
      .insert(updates)
      .values({
        kind,
        message,
        orderId: job.id,
        vendorAccountId: actor.vendorAccountId,
        ...actorColumns(actor),
      })
      .returning({ id: updates.id });
    await recordShopEvent(
      tx,
      actor,
      job.id,
      {
        eventType: "vendor_report",
        eventCategory: "manufacturing",
        title: "Vendor " + kind,
        description: message,
      },
      { reportId: report.id },
    );
    return report.id;
  });
  void notifyNewActionItem(id);
  return json({ sent: true }, { headers });
}

export async function replyToReport(id: string, reply: string, userId: string) {
  if (!isUuid(id) || !reply.trim() || reply.length > 2000) return false;
  return db.transaction(async (tx) => {
    const [report] = await tx
      .update(updates)
      .set({ reply: reply.trim(), repliedAt: new Date(), repliedBy: userId })
      .where(
        and(
          eq(updates.id, id),
          isNotNull(updates.message),
          isNull(updates.repliedAt),
        ),
      )
      .returning();
    if (!report) return false;
    await createEvent(
      {
        entityType: "order",
        entityId: String(report.orderId),
        eventType: "vendor_report_replied",
        eventCategory: "manufacturing",
        title: "Replied to vendor " + report.kind,
        description: reply.trim(),
        metadata: { vendorAccountId: report.vendorAccountId, reportId: id },
        userId,
      },
      tx,
    );
    return true;
  });
}
