/** Generated documents, printed by the real Chrome, stored in S3Mock and Postgres. */
import "~/test/unlocked-stage";
import * as mupdf from "mupdf";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { cleanupParts, eventTypesFor, seedParts, type SeededParts } from "~/test/services-parts";
import { ensureTestBucket } from "~/test/services-s3";

import { db } from "./db";
import { attachments, eventLogs, orderAttachments, orders, quoteAttachments } from "./db/schema";
import { generatePdf } from "./pdf-generator.server";
import { generateDocumentPdf } from "./pdf-service.server";
import { downloadFile, getFileInfo } from "./s3.server";

let seed: SeededParts;
let orderId: number;

beforeAll(async () => {
  await ensureTestBucket();
  seed = await seedParts();
  const [order] = await db
    .insert(orders)
    .values({ orderNumber: `ORD-${randomUUID()}`, customerAccountId: seed.customerId })
    .returning();
  orderId = order.id;
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  const links = [
    ...(await db.delete(quoteAttachments).where(eq(quoteAttachments.quoteId, seed.quoteId)).returning()),
    ...(await db.delete(orderAttachments).where(eq(orderAttachments.orderId, orderId)).returning()),
  ];
  for (const { attachmentId } of links) await db.delete(attachments).where(eq(attachments.id, attachmentId));
  await db.delete(eventLogs).where(eq(eventLogs.entityId, String(orderId)));
  await db.delete(orders).where(eq(orders.id, orderId));
  await cleanupParts([seed]);
});

const textOf = (pdf: Buffer) => {
  const document = mupdf.Document.openDocument(pdf, "application/pdf");
  return Array.from({ length: document.countPages() }, (_, i) =>
    document.loadPage(i).toStructuredText().asText().replace(/\s+/g, " ").trim(),
  );
};

describe("generateDocumentPdf", () => {
  it("prints the document, stores it, and files it on the quote", async () => {
    const { pdfBuffer, attachmentId } = await generateDocumentPdf({
      entityType: "quote",
      entityId: seed.quoteId,
      htmlContent: `<h1>Quote Q-77</h1><p>Total $1,249.95 — 90° bend</p>
        <div data-pdf-page-footer="1in" style="font-size:12px">Subtract footer</div>
        <p style="break-before: page">Second page</p>`,
      filename: "Quote Q-77.pdf",
      documentKind: "quote",
      userEmail: "staff@staff.example",
    });

    const pages = textOf(pdfBuffer);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toContain("Total $1,249.95 — 90° bend");
    expect(pages[1]).toContain("Second page");
    for (const page of pages) expect(page.match(/Subtract footer/g)).toHaveLength(1);

    const [row] = await db
      .select({ attachment: attachments })
      .from(quoteAttachments)
      .innerJoin(attachments, eq(attachments.id, quoteAttachments.attachmentId))
      .where(eq(quoteAttachments.quoteId, seed.quoteId));
    expect(row.attachment).toMatchObject({
      id: attachmentId,
      fileName: "Quote Q-77.pdf",
      contentType: "application/pdf",
      fileSize: pdfBuffer.length,
      source: "generated",
      documentKind: "quote",
    });
    expect(await downloadFile(row.attachment.s3Key)).toEqual(pdfBuffer);
    expect((await getFileInfo(row.attachment.s3Key)).contentType).toBe("application/pdf");
    expect(await eventTypesFor(String(seed.quoteId))).toEqual(["pdf_generated"]);
  }, 60_000);

  it("leaves no attachment behind when Chrome cannot start", async () => {
    vi.stubEnv("PUPPETEER_EXECUTABLE_PATH", "/nonexistent/chrome");
    await expect(
      generateDocumentPdf({
        entityType: "order",
        entityId: orderId,
        htmlContent: "x",
        filename: "Invoice.pdf",
        documentKind: "invoice",
      }),
    ).rejects.toThrow("Failed to generate PDF");
    expect(await db.select().from(orderAttachments).where(eq(orderAttachments.orderId, orderId))).toEqual([]);
  });
});

describe("generatePdf", () => {
  it("prints a document without a footer edge to edge on US Letter", async () => {
    const pdf = await generatePdf({ html: "<body style='margin:0'>Packing slip</body>" });
    const document = mupdf.Document.openDocument(pdf, "application/pdf");
    expect(document.loadPage(0).getBounds()).toEqual([0, 0, 612, 792]);
    expect(textOf(pdf)).toEqual(["Packing slip"]);
  }, 60_000);
});
