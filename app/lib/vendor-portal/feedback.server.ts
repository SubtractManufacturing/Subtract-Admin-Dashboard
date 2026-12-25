import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { authorize } from "~/lib/authorization/authorize";
import { db } from "~/lib/db";
import {
  accounts,
  orders,
  organizations,
  users,
  vendorJobFeedback as feedback,
} from "~/lib/db/schema";
import { orderReservation } from "~/lib/job-board/reservations.server";
import { parseFeedback, type FeedbackResult } from "./feedback";
import { activeVendor, type VendorActor } from "./gate.server";
import { jobAccessColumns, visibleOrders } from "./jobs.server";

export async function submitFeedback(
  actor: VendorActor,
  source: typeof feedback.$inferInsert.source,
  orderNumber: string,
  form: FormData,
): Promise<FeedbackResult> {
  const { vendorAccountId, userId } = actor;
  return db.transaction(async (tx): Promise<FeedbackResult> => {
    // Merges lock the organization before moving its feedback. Keep this
    // submission from landing on a folded account after the move.
    const [vendor] = await activeVendor(vendorAccountId, tx).for("share", {
      of: organizations,
    });
    if (!vendor) return { error: "This job is no longer open." };

    const matches = await tx
      .select({
        ...jobAccessColumns,
        id: orders.id,
        vendorPay: orders.vendorPay,
        deliveryDate: orders.deliveryDate,
        leadTime: orders.leadTime,
      })
      .from(orders)
      .where(visibleOrders(actor, { orderNumber }))
      .limit(2)
      .for("update");
    const [order] = matches;
    if (
      matches.length !== 1 ||
      !authorize(actor, "board.feedback", {
        type: "board-post",
        id: orderNumber,
        open:
          order.status === "Waiting_For_Shop_Selection" && !order.legacyVendor,
        vendorAccountId: order.vendorAccountId,
      }).allowed ||
      // Checked after the lock, so a competing Dibs is always seen. A shop's
      // own held job is visible to it but is no longer on the board.
      (await orderReservation(order.id, tx))
    )
      return { error: "This job is no longer open." };

    const [last] = await tx
      .select({ hidden: feedback.notInterested })
      .from(feedback)
      .where(
        and(
          eq(feedback.vendorAccountId, vendorAccountId),
          eq(feedback.orderId, order.id),
        ),
      )
      .orderBy(desc(feedback.id))
      .limit(1);
    const parsed = parseFeedback(form, last?.hidden ?? false);
    if (parsed.errors) return { errors: parsed.errors };
    const { reasons, comment, notInterested, targetPay, targetLeadTime } =
      parsed;

    await tx.insert(feedback).values({
      vendorAccountId,
      orderId: order.id,
      submittedBy: userId,
      source,
      vendorPay: order.vendorPay,
      deliveryDate: order.deliveryDate,
      leadTime: order.leadTime,
      reasons,
      comment,
      notInterested,
      targetPay,
      targetLeadTime,
    });
    return { ok: true, notInterested };
  });
}

// Compute transitions before limiting vendor history, including the prior
// state of the oldest entry on the page.
function staffHistory(scope: SQL) {
  return db
    .select({
      id: feedback.id,
      vendorAccountId: feedback.vendorAccountId,
      shop: organizations.name,
      orderNumber: orders.orderNumber,
      createdAt: feedback.createdAt,
      notInterested: feedback.notInterested,
      wasHidden: sql<boolean>`lag(${feedback.notInterested}, 1, false) over
      (partition by ${feedback.vendorAccountId}, ${feedback.orderId} order by ${feedback.id})`,
      reasons: feedback.reasons,
      targetPay: feedback.targetPay,
      targetLeadTime: feedback.targetLeadTime,
      comment: feedback.comment,
      vendorPay: feedback.vendorPay,
      deliveryDate: feedback.deliveryDate,
      leadTime: feedback.leadTime,
      enteredBy: sql<string | null>`case when ${feedback.source} = 'staff'
      then coalesce(nullif(${users.name}, ''), ${users.email}, 'staff') end`,
    })
    .from(feedback)
    .innerJoin(accounts, eq(accounts.id, feedback.vendorAccountId))
    .innerJoin(organizations, eq(organizations.id, accounts.organizationId))
    .innerJoin(orders, eq(orders.id, feedback.orderId))
    .leftJoin(users, eq(users.id, feedback.submittedBy))
    .where(scope)
    .orderBy(desc(feedback.id));
}

export async function feedbackForOrder(orderId: number) {
  return staffHistory(eq(feedback.orderId, orderId));
}

export async function feedbackForVendor(accountId: string) {
  return staffHistory(eq(feedback.vendorAccountId, accountId)).limit(50);
}
