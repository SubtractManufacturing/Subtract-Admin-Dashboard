/**
 * Quotes with exactly the rows a test asks for, against real Postgres and
 * S3Mock. Each world owns one Customer; `cleanup` removes everything that hangs
 * off it, including Orders and Parts made by converting its Quotes.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { CreateBucketCommand } from "@aws-sdk/client-s3";
import { vi } from "vitest";

import { db } from "~/lib/db";
import {
  attachments,
  cadFileVersions,
  eventLogs,
  notes,
  orderAttachments,
  orderLineItems,
  orders,
  partDrawings,
  parts,
  quoteAttachments,
  quoteLineItems,
  quotePartDrawings,
  quoteParts,
  quotePriceCalculations,
  quotes,
} from "~/lib/db/schema";
import { downloadFile, getS3Client, uploadFile } from "~/lib/s3.server";
import type { AccountProfileInput } from "~/lib/organizations/types";
import { createTestCustomer, createTestVendor, deleteTestOrganizations } from "./seed-organizations";

type QuoteValues = Partial<typeof quotes.$inferInsert>;
type LineValues = Partial<typeof quoteLineItems.$inferInsert>;
type PartValues = Partial<typeof quoteParts.$inferInsert>;

export const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);

export async function ensureBucket(): Promise<void> {
  try {
    await getS3Client().send(new CreateBucketCommand({ Bucket: process.env.S3_BUCKET! }));
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw error;
  }
}

export async function putObject(key: string, content: string): Promise<string> {
  await uploadFile({
    key,
    buffer: Buffer.from(content),
    contentType: "application/octet-stream",
    fileName: key.split("/").pop()!,
  });
  return key;
}

/** The object's text, or null when it is not in the bucket. */
export async function readObject(key: string): Promise<string | null> {
  try {
    return (await downloadFile(key)).toString();
  } catch (error) {
    if ((error as { name?: string }).name === "NoSuchKey") return null;
    throw error;
  }
}

export async function eventsFor(entityType: "quote" | "order", id: number) {
  return db
    .select()
    .from(eventLogs)
    .where(and(eq(eventLogs.entityType, entityType), eq(eventLogs.entityId, String(id))))
    .orderBy(eventLogs.createdAt);
}

/**
 * Resolves once `waiters` other connections wait, directly or in line, on a lock
 * held by backend `pid`.
 * Polls outside the locking transaction: a transaction sees one frozen copy of
 * pg_stat_activity.
 */
export async function waitUntilBlocking(pid: number, waiters = 1): Promise<void> {
  await vi.waitFor(
    async () => {
      const [row] = await db.execute<{ count: number }>(
        sql`with recursive waiting(pid) as (
              select pid from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))
              union
              select a.pid from pg_stat_activity a join waiting w on w.pid = any(pg_blocking_pids(a.pid))
            ) select count(*)::int as count from waiting`,
      );
      if (row.count < waiters) throw new Error(`${row.count} of ${waiters} waiting on the lock`);
    },
    { timeout: 10_000, interval: 20 },
  );
}

export async function backendPid(tx: Parameters<Parameters<typeof db.transaction>[0]>[0]): Promise<number> {
  const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
  return row.pid;
}

export async function createQuoteWorld(profile: Partial<AccountProfileInput> = {}) {
  const tag = randomUUID().slice(0, 8);
  const customer = await createTestCustomer({
    name: `Quote Customer ${tag}`,
    kind: "business",
    email: `buyer-${tag}@customer.example`,
    ...profile,
  });
  const organizationIds = [customer.organizationId];
  const accountIds = [customer.id];
  let sequence = 0;

  return {
    tag,
    customer,

    async vendor(name = `Quote Vendor ${tag}`) {
      const vendor = await createTestVendor({ name, kind: "business" });
      organizationIds.push(vendor.organizationId);
      return vendor;
    },

    async otherCustomer(extra: Partial<AccountProfileInput> = {}) {
      const other = await createTestCustomer({
        name: `Other Customer ${tag}`,
        kind: "business",
        ...extra,
      });
      organizationIds.push(other.organizationId);
      accountIds.push(other.id);
      return other;
    },

    async quote(values: QuoteValues = {}) {
      const [row] = await db
        .insert(quotes)
        .values({
          quoteNumber: `T-${tag}-${++sequence}`,
          customerAccountId: customer.id,
          status: "Draft",
          ...values,
        })
        .returning();
      return row;
    },

    /** Unit and total price are stored as given: no arithmetic is done here. */
    async line(quoteId: number, values: LineValues = {}) {
      const [row] = await db
        .insert(quoteLineItems)
        .values({
          quoteId,
          name: "Setup",
          quantity: 1,
          unitPrice: "100.00",
          totalPrice: "100.00",
          ...values,
        })
        .returning();
      return row;
    },

    async part(quoteId: number, values: PartValues = {}) {
      const [row] = await db
        .insert(quoteParts)
        .values({
          quoteId,
          partNumber: `QP-${tag}-${++sequence}`,
          partName: "Bracket",
          conversionStatus: "completed",
          ...values,
        })
        .returning();
      return row;
    },

    async attachment(s3Key: string, values: Partial<typeof attachments.$inferInsert> = {}) {
      const [row] = await db
        .insert(attachments)
        .values({
          s3Bucket: process.env.S3_BUCKET!,
          s3Key,
          fileName: s3Key.split("/").pop()!,
          contentType: "application/pdf",
          fileSize: 4,
          ...values,
        })
        .returning();
      return row;
    },

    async drawing(quotePartId: string, s3Key: string, values: Partial<typeof attachments.$inferInsert> = {}) {
      const attachment = await this.attachment(s3Key, values);
      await db.insert(quotePartDrawings).values({ quotePartId, attachmentId: attachment.id, version: 1 });
      return attachment;
    },

    ordersOf: () => db.select().from(orders).where(eq(orders.customerAccountId, customer.id)),

    async cleanup() {
      const quoteIds = (
        await db.select({ id: quotes.id }).from(quotes).where(inArray(quotes.customerAccountId, accountIds))
      ).map((row) => row.id);
      const orderIds = (
        await db.select({ id: orders.id }).from(orders).where(inArray(orders.customerAccountId, accountIds))
      ).map((row) => row.id);
      const quotePartIds = quoteIds.length
        ? (await db.select({ id: quoteParts.id }).from(quoteParts).where(inArray(quoteParts.quoteId, quoteIds))).map((row) => row.id)
        : [];
      const partIds = (
        await db.select({ id: parts.id }).from(parts).where(inArray(parts.customerAccountId, accountIds))
      ).map((row) => row.id);

      const attachmentIds: string[] = [];
      const collect = (rows: { id: string }[]) => attachmentIds.push(...rows.map((row) => row.id));
      if (quotePartIds.length)
        collect(await db.delete(quotePartDrawings).where(inArray(quotePartDrawings.quotePartId, quotePartIds)).returning({ id: quotePartDrawings.attachmentId }));
      if (partIds.length)
        collect(await db.delete(partDrawings).where(inArray(partDrawings.partId, partIds)).returning({ id: partDrawings.attachmentId }));
      if (orderIds.length)
        collect(await db.delete(orderAttachments).where(inArray(orderAttachments.orderId, orderIds)).returning({ id: orderAttachments.attachmentId }));
      if (quoteIds.length)
        collect(await db.delete(quoteAttachments).where(inArray(quoteAttachments.quoteId, quoteIds)).returning({ id: quoteAttachments.attachmentId }));

      const versioned = [...quotePartIds, ...partIds];
      if (versioned.length) await db.delete(cadFileVersions).where(inArray(cadFileVersions.entityId, versioned));

      for (const [type, ids] of [["quote", quoteIds], ["order", orderIds]] as const) {
        if (!ids.length) continue;
        const entityIds = ids.map(String);
        await db.delete(eventLogs).where(and(eq(eventLogs.entityType, type), inArray(eventLogs.entityId, entityIds)));
        await db.delete(notes).where(and(eq(notes.entityType, type), inArray(notes.entityId, entityIds)));
      }
      if (quoteIds.length) {
        await db.delete(quotePriceCalculations).where(inArray(quotePriceCalculations.quoteId, quoteIds));
        await db.delete(quoteLineItems).where(inArray(quoteLineItems.quoteId, quoteIds));
        await db.delete(quoteParts).where(inArray(quoteParts.quoteId, quoteIds));
        await db.update(quotes).set({ convertedToOrderId: null }).where(inArray(quotes.id, quoteIds));
      }
      if (orderIds.length) await db.delete(orderLineItems).where(inArray(orderLineItems.orderId, orderIds));
      await db.delete(orders).where(inArray(orders.customerAccountId, accountIds));
      await db.delete(quotes).where(inArray(quotes.customerAccountId, accountIds));
      await db.delete(parts).where(inArray(parts.customerAccountId, accountIds));
      if (attachmentIds.length) await db.delete(attachments).where(inArray(attachments.id, attachmentIds));
      await deleteTestOrganizations(organizationIds);
    },
  };
}

export type QuoteWorld = Awaited<ReturnType<typeof createQuoteWorld>>;
