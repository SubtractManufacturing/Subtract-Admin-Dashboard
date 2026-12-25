import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "~/lib/db";
import { vendorJobFeedback as feedback } from "~/lib/db/schema";
import type { Transaction } from "./evidence.server";
import type { VendorActor } from "./gate.server";
import type { BoardFeedback } from "./feedback";

// Pick the newest message, but always take visibility from the newest row,
// even if that was just a change of interest.
export async function boardFeedback(
  actor: VendorActor,
  orderIds: number[],
  client: typeof db | Transaction = db,
) {
  const result = new Map<number, BoardFeedback>();
  if (!orderIds.length) return result;
  const hasMessage = sql`(cardinality(${feedback.reasons}) > 0 or ${feedback.comment} is not null)`;
  const rows = await client
    .selectDistinctOn([feedback.orderId], {
      orderId: feedback.orderId,
      notInterested: sql<boolean>`first_value(${feedback.notInterested}) over
      (partition by ${feedback.orderId} order by ${feedback.id} desc)`,
      reasons: feedback.reasons,
      comment: feedback.comment,
      targetPay: feedback.targetPay,
      targetLeadTime: feedback.targetLeadTime,
      createdAt: feedback.createdAt,
    })
    .from(feedback)
    .where(
      and(
        eq(feedback.vendorAccountId, actor.vendorAccountId),
        inArray(feedback.orderId, orderIds),
      ),
    )
    .orderBy(feedback.orderId, desc(hasMessage), desc(feedback.id));
  for (const { orderId, notInterested, createdAt, ...message } of rows) {
    result.set(orderId, {
      notInterested,
      last:
        message.reasons.length || message.comment
          ? { ...message, createdAt: createdAt.toISOString() }
          : null,
    });
  }
  return result;
}
