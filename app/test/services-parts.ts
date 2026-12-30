/**
 * One customer with a quote part and an order part, for tests of CAD, mesh and
 * drawing files. Values are unique, so files can run in parallel.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";

import { db } from "~/lib/db";
import {
  attachments,
  cadFileVersions,
  eventLogs,
  partDrawings,
  parts,
  quotePartDrawings,
  quoteParts,
  quotes,
} from "~/lib/db/schema";
import { createTestCustomer, deleteTestOrganizations } from "./seed-organizations";

export type SeededParts = {
  customerId: string;
  organizationId: string;
  quoteId: number;
  quotePartId: string;
  partId: string;
};

/** Both parts share the files, as after a failed copy, unless `owner` names the one that has them. */
export async function seedParts(
  files: { partFileUrl?: string; partMeshUrl?: string; thumbnailUrl?: string } = {},
  owner?: "part" | "quote_part",
): Promise<SeededParts> {
  const customer = await createTestCustomer({ name: "Mesh Test Co", kind: "business" });
  const [quote] = await db
    .insert(quotes)
    .values({ quoteNumber: `MESH-${randomUUID()}`, customerAccountId: customer.id, status: "Draft" })
    .returning({ id: quotes.id });
  const [quotePart] = await db
    .insert(quoteParts)
    .values({ quoteId: quote.id, partNumber: "QP-1", partName: "Bracket", ...(owner === "part" ? {} : files) })
    .returning({ id: quoteParts.id });
  const [part] = await db
    .insert(parts)
    .values({ customerAccountId: customer.id, partName: "Bracket", ...(owner === "quote_part" ? {} : files) })
    .returning({ id: parts.id });
  return {
    customerId: customer.id,
    organizationId: customer.organizationId,
    quoteId: quote.id,
    quotePartId: quotePart.id,
    partId: part.id,
  };
}

export async function cleanupParts(seeds: SeededParts[]): Promise<void> {
  for (const seed of seeds) {
    const drawingIds = [
      ...(await db.delete(quotePartDrawings).where(eq(quotePartDrawings.quotePartId, seed.quotePartId)).returning()),
      ...(await db.delete(partDrawings).where(eq(partDrawings.partId, seed.partId)).returning()),
    ].map((row) => row.attachmentId);
    if (drawingIds.length) await db.delete(attachments).where(inArray(attachments.id, drawingIds));
    const entityIds = [seed.quotePartId, seed.partId];
    await db.delete(cadFileVersions).where(inArray(cadFileVersions.entityId, entityIds));
    await db.delete(eventLogs).where(inArray(eventLogs.entityId, entityIds));
    await db
      .delete(eventLogs)
      .where(and(eq(eventLogs.entityType, "quote"), eq(eventLogs.entityId, String(seed.quoteId))));
    await db.delete(quoteParts).where(eq(quoteParts.quoteId, seed.quoteId));
    await db.delete(quotes).where(eq(quotes.id, seed.quoteId));
    await db.delete(parts).where(eq(parts.customerAccountId, seed.customerId));
    await deleteTestOrganizations([seed.organizationId]);
  }
}

/** The CAD columns of a quote part and an order part under one set of names. */
export async function cadState(kind: "part" | "quote_part", id: string) {
  if (kind === "part") {
    const [row] = await db.select().from(parts).where(eq(parts.id, id));
    return {
      status: row.meshConversionStatus,
      error: row.meshConversionError,
      jobId: row.meshConversionJobId,
      cad: row.partFileUrl,
      mesh: row.partMeshUrl,
      thumbnail: row.thumbnailUrl,
    };
  }
  const [row] = await db.select().from(quoteParts).where(eq(quoteParts.id, id));
  return {
    status: row.conversionStatus,
    error: row.meshConversionError,
    jobId: row.meshConversionJobId,
    cad: row.partFileUrl,
    mesh: row.partMeshUrl,
    thumbnail: row.thumbnailUrl,
  };
}

export async function eventTypesFor(entityId: string): Promise<string[]> {
  const rows = await db.select({ type: eventLogs.eventType }).from(eventLogs).where(eq(eventLogs.entityId, entityId));
  return rows.map((row) => row.type);
}
