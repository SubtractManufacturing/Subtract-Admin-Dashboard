import { and, desc, eq, inArray, isNull, notLike, or, sql } from "drizzle-orm";
import { db } from "~/lib/db";
import {
  attachments,
  eventLogs,
  orderAttachments,
  orders,
  orderTrackingNumbers,
} from "~/lib/db/schema";
import { JOB_BOARD_EVENT_TYPES } from "~/lib/job-board/types";
import { isUuid } from "~/lib/organizations/types";
import { inShop } from "./access.server";
import { notFound, type VendorActor } from "./gate.server";
import { canAccess, jobAccessColumns, visibleOrders } from "./jobs.server";
import { readBytes } from "./files.server";
import {
  fileDetail,
  logPortalAccess,
  type PortalFileContext,
} from "./access-audit.server";
import { jobEvidence } from "./evidence.server";
import { loadShipTo } from "./shipping.server";
import type { JobDetails } from "./types";

const fileColumns = {
  id: attachments.id,
  key: attachments.s3Key,
  name: attachments.fileName,
  mime: attachments.contentType,
};

// A filename in an older Discord receipt isn't proof of an attachment's identity.
export async function publishedExtras(orderId: number) {
  const [receipt] = await db
    .select({ metadata: eventLogs.metadata, eventType: eventLogs.eventType })
    .from(eventLogs)
    .where(
      and(
        eq(eventLogs.entityType, "order"),
        eq(eventLogs.entityId, String(orderId)),
        inArray(eventLogs.eventType, Object.values(JOB_BOARD_EVENT_TYPES)),
      ),
    )
    .orderBy(desc(eventLogs.createdAt))
    .limit(1);
  if (receipt?.eventType !== JOB_BOARD_EVENT_TYPES.POSTED) return [];
  const ids = (receipt.metadata as { publishedAttachmentIds?: unknown } | null)
    ?.publishedAttachmentIds;
  if (!Array.isArray(ids)) return [];
  const published = ids.filter(
    (id): id is string => typeof id === "string" && isUuid(id),
  );
  if (!published.length) return [];
  return db
    .select({ ...fileColumns })
    .from(orderAttachments)
    .innerJoin(attachments, eq(attachments.id, orderAttachments.attachmentId))
    .where(
      and(
        eq(orderAttachments.orderId, orderId),
        inArray(attachments.id, published),
        notLike(attachments.s3Key, "vendor-uploads/%"),
        eq(attachments.isProtected, false),
        isNull(attachments.documentKind),
      ),
    )
    .orderBy(attachments.id);
}

async function assignedOrder(
  actor: VendorActor,
  orderNumber: string,
  headers: Headers,
) {
  const rows = await db
    .select({ ...jobAccessColumns, id: orders.id })
    .from(orders)
    .where(visibleOrders(actor, { orderNumber }));
  if (
    rows.length !== 1 ||
    !rows[0].vendorAccountId ||
    !canAccess(actor, rows[0], true)
  )
    notFound(headers);
  return rows[0];
}

const previewTypes = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

async function documents(
  { id: orderId, status }: { id: number; status: string },
  vendorAccountId: string,
) {
  // Order links alone survive reassignment. Require the recipient recorded
  // at generation time and the exact attachment, never a filename match.
  const linked = await db
    .select({
      ...fileColumns,
      kind: attachments.documentKind,
      tags: sql<string[] | null>`${eventLogs.metadata}->'tags'`,
    })
    .from(orderAttachments)
    .innerJoin(attachments, eq(orderAttachments.attachmentId, attachments.id))
    .innerJoin(
      eventLogs,
      and(
        eq(eventLogs.entityType, "order"),
        eq(eventLogs.entityId, String(orderId)),
        sql`${eventLogs.metadata}->>'attachmentId' = ${attachments.id}::text`,
        sql`${eventLogs.metadata}->>'vendorAccountId' = ${vendorAccountId}`,
      ),
    )
    .where(
      and(
        eq(orderAttachments.orderId, orderId),
        or(
          and(
            eq(eventLogs.eventType, "vendor_packing_slip"),
            eq(attachments.source, "generated"),
            eq(attachments.documentKind, "packing_slip"),
            eq(attachments.contentType, "application/pdf"),
          ),
          and(
            eq(eventLogs.eventType, "pdf_generated"),
            eq(attachments.source, "generated"),
            eq(attachments.documentKind, "purchase_order"),
            eq(attachments.contentType, "application/pdf"),
          ),
          and(
            eq(eventLogs.eventType, "vendor_document_uploaded"),
            eq(attachments.source, "user_upload"),
            isNull(attachments.documentKind),
          ),
        ),
        eq(attachments.isProtected, false),
      ),
    )
    .orderBy(desc(eventLogs.createdAt), desc(attachments.createdAt));
  const po = linked.find((file) => file.kind === "purchase_order");
  let slip = linked.find((file) => file.kind === "packing_slip");
  if (slip && !["Shipped", "Delivered", "Completed"].includes(status)) {
    const current =
      status === "In_Inspection" &&
      (await jobEvidence([orderId], vendorAccountId)).get(orderId);
    if (!current || current.packingSlipId !== slip.id) slip = undefined;
  }
  const uploads = linked.filter((file) => file.kind === null);
  const extras = await publishedExtras(orderId);
  return [
    ...(slip ? [slip] : []),
    ...(po ? [po] : []),
    ...extras,
    ...uploads,
  ].map((file) => ({
    ...file,
    tags: "tags" in file && Array.isArray(file.tags) ? file.tags : undefined,
    isPO: file === po,
    previewable: previewTypes.has(file.mime),
  }));
}

export async function loadJobDetails(
  actor: VendorActor,
  orderNumber: string,
  headers: Headers,
): Promise<JobDetails> {
  const { order, files, tracking } = await inShop(actor, async () => {
    const order = await assignedOrder(actor, orderNumber, headers);
    const [files, tracking] = await Promise.all([
      documents(order, actor.vendorAccountId),
      db
        .select({
          carrier: orderTrackingNumbers.carrier,
          number: orderTrackingNumbers.trackingNumber,
          name: sql<
            string | null
          >`${orderTrackingNumbers.carrierDetails}->>'name'`,
        })
        .from(orderTrackingNumbers)
        .where(eq(orderTrackingNumbers.orderId, order.id))
        .orderBy(orderTrackingNumbers.id),
    ]);
    return { order, files, tracking };
  });
  return {
    shipTo:
      order.status === "In_Inspection" &&
      files.some((file) => "kind" in file && file.kind === "packing_slip")
        ? ((await loadShipTo(actor, orderNumber))?.destination ?? null)
        : undefined,
    documents: files.map(({ id, name, isPO, previewable, tags }) => ({
      id,
      name,
      isPO,
      previewable,
      tags,
    })),
    tracking,
  };
}

export async function jobDocument(
  context: PortalFileContext,
  orderNumber: string,
  id: string,
  view: boolean,
) {
  const { actor, headers } = context;
  if (!isUuid(id)) notFound(headers);
  // Runs again before sending, so a document withdrawn meanwhile is refused.
  const locate = async () => {
    const files = await documents(
      await assignedOrder(actor, orderNumber, headers),
      actor.vendorAccountId,
    );
    const file = files.find((f) => f.id === id);
    if (!file || (view && !file.previewable)) notFound(headers);
    return file;
  };
  const file = await inShop(actor, locate);
  const bytes = await readBytes(file.key, headers);
  await logPortalAccess(
    context,
    orderNumber,
    view ? "preview" : "download",
    [fileDetail("document-" + file.id, file.name)],
    async () => {
      if ((await locate()).key !== file.key) notFound(headers);
    },
  );
  const name = encodeURIComponent(file.name.replace(/[\\/\r\n]/g, "_")).replace(
    /'/g,
    "%27",
  );
  headers.set(
    "Content-Type",
    file.previewable ? file.mime : "application/octet-stream",
  );
  headers.set(
    "Content-Disposition",
    (view ? "inline" : "attachment") + "; filename*=UTF-8''" + name,
  );
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(new Uint8Array(bytes), { headers });
}
