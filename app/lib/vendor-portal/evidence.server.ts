import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "~/lib/db";
import {
  attachments,
  orderAttachments,
  eventLogs,
  portalOrderChanges,
} from "~/lib/db/schema";
import { complete, evidenceFields, stages, type Evidence } from "./stages";

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Progress = {
  evidence: Partial<Record<Evidence, string[]>>;
  packingSlipId?: string;
};

// Only linked files submitted by this shop since the latest assignment or
// stage change count. Previous stages remain visible under Documents.
export async function jobEvidence(
  orderIds: number[],
  vendorId: string,
  client: typeof db | Transaction = db,
) {
  const result = new Map<number, Progress>();
  if (!orderIds.length) return result;
  const rows = await client
    .select({
      orderId: orderAttachments.orderId,
      id: attachments.id,
      kind: attachments.documentKind,
      proof: sql<string | null>`${eventLogs.metadata}->>'proof'`,
    })
    .from(orderAttachments)
    .innerJoin(attachments, eq(attachments.id, orderAttachments.attachmentId))
    .innerJoin(
      eventLogs,
      and(
        eq(eventLogs.entityType, "order"),
        sql`${eventLogs.entityId}=${orderAttachments.orderId}::text`,
        sql`${eventLogs.metadata}->>'attachmentId' = ${attachments.id}::text`,
        sql`${eventLogs.metadata}->>'vendorAccountId' = ${vendorId}`,
      ),
    )
    .where(
      and(
        inArray(orderAttachments.orderId, orderIds),
        eq(attachments.isProtected, false),
        or(
          and(
            eq(eventLogs.eventType, "vendor_document_uploaded"),
            eq(attachments.source, "user_upload"),
            isNull(attachments.documentKind),
          ),
          and(
            eq(eventLogs.eventType, "vendor_packing_slip"),
            eq(attachments.source, "generated"),
            eq(attachments.documentKind, "packing_slip"),
          ),
        ),
        sql`not exists (select 1 from event_logs later where later.entity_type='order'
       and later.entity_id=${eventLogs.entityId} and later.event_type in ('status_change','vendor_assigned')
       and later.created_at > ${eventLogs.createdAt})`,
        // The portal role can't read those events, only this view of them. The
        // view is empty for staff, so the Dev preview relies on the check above.
        sql`not exists (select 1 from ${portalOrderChanges} where ${portalOrderChanges.entityId}=${eventLogs.entityId}
       and ${portalOrderChanges.eventType} in ('status_change','vendor_assigned')
       and ${portalOrderChanges.createdAt} > ${eventLogs.createdAt})`,
      ),
    )
    .orderBy(desc(eventLogs.createdAt));
  for (const row of rows) {
    const item: Progress = result.get(row.orderId) ?? { evidence: {} };
    if (row.kind === "packing_slip") item.packingSlipId ??= row.id;
    else if (row.proof && Object.hasOwn(evidenceFields, row.proof)) {
      (item.evidence[row.proof as Evidence] ??= []).push(row.id);
    }
    result.set(row.orderId, item);
  }
  for (const item of result.values()) {
    if (!complete(stages[2].required, item.evidence)) delete item.packingSlipId;
  }
  return result;
}
