import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { and, eq, sql } from "drizzle-orm";
import { PurchaseOrderPdfTemplate } from "~/components/orders/PurchaseOrderPdfTemplate";
import { db } from "~/lib/db";
import {
  attachments,
  orderAttachments,
  orders,
  orderLineItems as lines,
  parts,
  partDrawings,
} from "~/lib/db/schema";
import { createEvent } from "~/lib/events";
import {
  orderReservation,
  ReservationConflict,
} from "~/lib/job-board/reservations.server";
import {
  loadAccountRecord,
  type Executor,
} from "~/lib/organizations/accounts.server";
import type { OrderEventContext } from "~/lib/orders";
import { generatePdf } from "~/lib/pdf-generator.server";
import { deleteFile, uploadFile } from "~/lib/s3.server";
import type { Transaction } from "./evidence.server";

export class PurchaseOrderFailure extends Error {}

// Render only supplier-facing fields. Staff-only descriptions, notes and
// customer pricing must not become visible through an automatic approval.
async function renderPO(
  client: Executor,
  orderId: number,
  vendorId: string,
  logoSrc: string,
) {
  const [order] = await client
    .select({
      orderNumber: orders.orderNumber,
      vendorPay: orders.vendorPay,
      createdAt: orders.createdAt,
      deliveryDate: orders.deliveryDate,
      customerAccountId: orders.customerAccountId,
      addressSnapshotAt: orders.addressSnapshotAt,
      shippingSnapshot: orders.shippingSnapshot,
    })
    .from(orders)
    .where(eq(orders.id, orderId));
  if (!order) throw new ReservationConflict();
  const vendor = await loadAccountRecord("vendor", vendorId, client);
  if (!vendor) throw new ReservationConflict();
  const customer = order.customerAccountId
    ? await loadAccountRecord("customer", order.customerAccountId, client)
    : null;
  const items = await client
    .select({
      id: lines.id,
      partId: parts.id,
      name: lines.name,
      quantity: lines.quantity,
      partName: parts.partName,
      material: parts.material,
      tolerance: parts.tolerance,
      finishing: parts.finishing,
      hasDrawing: sql<boolean>`exists(select 1 from ${partDrawings} where ${partDrawings.partId} = ${parts.id})`,
    })
    .from(lines)
    .innerJoin(parts, eq(parts.id, lines.partId))
    .where(
      and(
        eq(lines.orderId, orderId),
        eq(lines.isArchived, false),
        eq(parts.isArchived, false),
      ),
    )
    .orderBy(lines.id);
  const html = renderToStaticMarkup(
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
      </head>
      <body>
        <PurchaseOrderPdfTemplate
          logoSrc={logoSrc}
          order={{
            ...order,
            vendor,
            customer: customer && { ...customer, email: null, phone: null },
          }}
          lineItems={items.map((item) => ({
            ...item,
            name: item.partName?.trim() || item.name,
          }))}
          parts={items.map((item) => ({ ...item, id: item.partId }))}
        />
      </body>
    </html>,
  );
  return { html: "<!DOCTYPE html>" + html, orderNumber: order.orderNumber };
}

export async function prepareApproval(
  orderId: number,
  vendorId: string,
  reservationId: string,
  actor?: OrderEventContext,
) {
  const hold = await orderReservation(orderId);
  if (
    hold?.id !== reservationId ||
    hold.vendorId !== vendorId ||
    hold.accountArchived ||
    hold.organizationArchived
  )
    throw new ReservationConflict();
  try {
    const logoSrc =
      "data:image/png;base64," +
      (
        await readFile(join(process.cwd(), "public", "subtract-logo.png"))
      ).toString("base64");
    const { html, orderNumber } = await renderPO(
      db,
      orderId,
      vendorId,
      logoSrc,
    );
    const fileName =
      "PO-" + orderNumber.replace(/[^a-zA-Z0-9_-]/g, "-") + ".pdf";
    const buffer = await generatePdf({ html, filename: fileName });
    const stored = await uploadFile({
      key: "vendor-uploads/po/" + crypto.randomUUID() + ".pdf",
      fileName,
      buffer,
      contentType: "application/pdf",
    });
    return {
      async publish(tx: Transaction) {
        if ((await renderPO(tx, orderId, vendorId, logoSrc)).html !== html)
          throw new ReservationConflict();
        const [file] = await tx
          .insert(attachments)
          .values({
            s3Key: stored.key,
            s3Bucket: stored.bucket,
            fileName,
            contentType: "application/pdf",
            fileSize: stored.size,
            source: "generated",
            documentKind: "purchase_order",
          })
          .returning({ id: attachments.id });
        await tx
          .insert(orderAttachments)
          .values({ orderId, attachmentId: file.id });
        await createEvent(
          {
            entityType: "order",
            entityId: String(orderId),
            eventType: "pdf_generated",
            eventCategory: "document",
            title: "Vendor purchase order generated",
            description: fileName,
            metadata: {
              attachmentId: file.id,
              vendorAccountId: vendorId,
              reservationId,
              fileName,
            },
            userId: actor?.userId,
            userEmail: actor?.userEmail,
          },
          tx,
        );
      },
      discard: () =>
        deleteFile(stored.key).catch(() =>
          console.error("Could not clean up unused PO", orderId),
        ),
    };
  } catch (error) {
    if (error instanceof ReservationConflict) throw error;
    throw new PurchaseOrderFailure(
      "Could not generate the purchase order. Dibs is still pending. Try again.",
    );
  }
}
