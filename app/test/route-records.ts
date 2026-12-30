/**
 * Rows and stored files for route tests. Everything hangs off accounts made
 * with `customer()` / `vendor()`; `cleanup()` removes those accounts and every
 * Quote, Order, Part, file link and event the routes added to them.
 *
 *   const records = routeRecords();
 *   afterAll(records.cleanup);
 */
import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { eq, inArray, or, sql } from "drizzle-orm";

import { db } from "~/lib/db";
import {
  attachments,
  cadFileVersions,
  eventLogs,
  notes,
  orderAttachments,
  orderLineItems,
  orders,
  organizationAttachments,
  partDrawings,
  partModels,
  parts,
  quoteAttachments,
  quoteLineItems,
  quotePartDrawings,
  quoteParts,
  quotePriceCalculations,
  quotes,
  type NewAttachment,
} from "~/lib/db/schema";
import type { AccountProfileInput } from "~/lib/organizations/types";
import { downloadFile, uploadFile } from "~/lib/s3.server";
import { createTestCustomer, createTestVendor, deleteTestOrganizations } from "./seed-organizations";

type Insert<T extends { $inferInsert: unknown }> = Partial<T["$inferInsert"]>;

export const unique = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

/** Text of a stored object, or null when nothing is stored under the key. */
export async function storedText(key: string | null | undefined): Promise<string | null> {
  if (!key) return null;
  try {
    return (await downloadFile(key)).toString("utf8");
  } catch (error) {
    if ((error as { name?: string }).name === "NoSuchKey") return null;
    throw error;
  }
}

export async function storeText(key: string, text: string, fileName = "file.txt"): Promise<string> {
  await uploadFile({ key, buffer: Buffer.from(text), contentType: "application/octet-stream", fileName });
  return key;
}

/** Fetches a signed URL the way the browser does; null when the object is missing. */
export async function fetchSigned(url: string | null | undefined): Promise<string | null> {
  if (!url) return null;
  const response = await fetch(url);
  return response.ok ? response.text() : null;
}

/** Entry name to text, read from a ZIP's central directory. Repeated names keep every entry. */
export function readZip(zip: Buffer): Array<{ name: string; text: string }> {
  const end = zip.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0) throw new Error("Not a ZIP file");
  const entries: Array<{ name: string; text: string }> = [];
  let at = zip.readUInt32LE(end + 16);
  for (let index = zip.readUInt16LE(end + 10); index > 0; index -= 1) {
    const compressed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + compressed);
    entries.push({
      name: zip.toString("utf8", at + 46, at + 46 + nameLength),
      text: (zip.readUInt16LE(at + 10) === 8 ? inflateRawSync(body) : body).toString("utf8"),
    });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return entries;
}

export function routeRecords() {
  const organizationIds = new Set<string>();
  const accountIds = new Set<string>();
  const attachmentIds = new Set<string>();

  const track = <T extends { id: string; organizationId: string }>(account: T): T => {
    organizationIds.add(account.organizationId);
    accountIds.add(account.id);
    return account;
  };

  async function customer(input: AccountProfileInput = {}) {
    return track(await createTestCustomer({ name: unique("Customer"), kind: "business", ...input }));
  }

  async function vendor(input: AccountProfileInput = {}) {
    return track(await createTestVendor({ name: unique("Vendor"), kind: "business", ...input }));
  }

  async function quote(customerAccountId: string, values: Insert<typeof quotes> = {}) {
    const [row] = await db
      .insert(quotes)
      .values({ quoteNumber: unique("Q"), status: "Draft", customerAccountId, ...values })
      .returning();
    return row;
  }

  async function quotePart(quoteId: number, values: Insert<typeof quoteParts> = {}) {
    const [row] = await db
      .insert(quoteParts)
      .values({ quoteId, partNumber: unique("QP"), partName: "Bracket", conversionStatus: "completed", ...values })
      .returning();
    return row;
  }

  async function quoteLine(quoteId: number, values: Insert<typeof quoteLineItems> = {}) {
    const [row] = await db
      .insert(quoteLineItems)
      .values({ quoteId, name: "Milling", quantity: 2, unitPrice: "50.00", totalPrice: "100.00", ...values })
      .returning();
    return row;
  }

  async function order(customerAccountId: string, values: Insert<typeof orders> = {}) {
    const [row] = await db
      .insert(orders)
      .values({ orderNumber: unique("O"), customerAccountId, status: "Pending", totalPrice: "0", vendorPay: "0", ...values })
      .returning();
    return row;
  }

  async function orderLine(orderId: number, values: Insert<typeof orderLineItems> = {}) {
    const [row] = await db
      .insert(orderLineItems)
      .values({ orderId, name: "Milling", quantity: 2, unitPrice: "50.00", ...values })
      .returning();
    return row;
  }

  async function part(customerAccountId: string, values: Insert<typeof parts> = {}) {
    const [row] = await db
      .insert(parts)
      .values({ customerAccountId, partName: "Bracket", ...values })
      .returning();
    return row;
  }

  /** An attachment row; `text` also stores the object. Link it with the matching option. */
  async function attachment(
    options: Partial<NewAttachment> & {
      text?: string;
      quoteId?: number;
      orderId?: number;
      organizationId?: string;
      quotePartId?: string;
      partId?: string;
    } = {},
  ) {
    const { text, quoteId, orderId, organizationId, quotePartId, partId, ...values } = options;
    const s3Key = values.s3Key ?? `route-records/${randomUUID()}/file.txt`;
    if (text !== undefined) await storeText(s3Key, text);
    const [row] = await db
      .insert(attachments)
      .values({ s3Bucket: "rfq-contract", fileName: "file.txt", contentType: "text/plain", ...values, s3Key })
      .returning();
    attachmentIds.add(row.id);
    const attachmentId = row.id;
    if (quoteId) await db.insert(quoteAttachments).values({ quoteId, attachmentId });
    if (orderId) await db.insert(orderAttachments).values({ orderId, attachmentId });
    if (organizationId) await db.insert(organizationAttachments).values({ organizationId, attachmentId });
    if (quotePartId) await db.insert(quotePartDrawings).values({ quotePartId, attachmentId });
    if (partId) await db.insert(partDrawings).values({ partId, attachmentId });
    return row;
  }

  async function find(attachmentId: string) {
    const [row] = await db.select().from(attachments).where(eq(attachments.id, attachmentId));
    return row ?? null;
  }

  /** Also clean up an account the route itself created. */
  const adopt = (account: { id: string; organizationId: string }) => void track(account);

  async function cleanup(): Promise<void> {
    const accounts = [...accountIds];
    if (accounts.length > 0) {
      const quoteRows = await db
        .select({ id: quotes.id })
        .from(quotes)
        .where(inArray(quotes.customerAccountId, accounts));
      const orderRows = await db
        .select({ id: orders.id })
        .from(orders)
        .where(or(inArray(orders.customerAccountId, accounts), inArray(orders.vendorAccountId, accounts)));
      const partRows = await db
        .select({ id: parts.id })
        .from(parts)
        .where(inArray(parts.customerAccountId, accounts));
      const quoteIds = quoteRows.map((row) => row.id);
      const orderIds = orderRows.map((row) => row.id);
      const partIds = partRows.map((row) => row.id);
      const quotePartIds = quoteIds.length
        ? (await db.select({ id: quoteParts.id }).from(quoteParts).where(inArray(quoteParts.quoteId, quoteIds))).map((row) => row.id)
        : [];
      const removed = async (rows: Promise<Array<{ id: string }>>) => {
        for (const row of await rows) attachmentIds.add(row.id);
      };
      const entities = (type: string, ids: Array<string | number>) =>
        ids.length ? [{ type, ids: ids.map(String) }] : [];

      if (quoteIds.length) {
        await db.update(quotes).set({ convertedToOrderId: null }).where(inArray(quotes.id, quoteIds));
        await removed(db.delete(quoteAttachments).where(inArray(quoteAttachments.quoteId, quoteIds)).returning({ id: quoteAttachments.attachmentId }));
        await db.delete(quotePriceCalculations).where(inArray(quotePriceCalculations.quoteId, quoteIds));
        await db.delete(quoteLineItems).where(inArray(quoteLineItems.quoteId, quoteIds));
      }
      if (quotePartIds.length) {
        await removed(db.delete(quotePartDrawings).where(inArray(quotePartDrawings.quotePartId, quotePartIds)).returning({ id: quotePartDrawings.attachmentId }));
        await db.delete(quoteParts).where(inArray(quoteParts.id, quotePartIds));
      }
      if (quoteIds.length) await db.delete(quotes).where(inArray(quotes.id, quoteIds));
      if (orderIds.length) {
        await removed(db.delete(orderAttachments).where(inArray(orderAttachments.orderId, orderIds)).returning({ id: orderAttachments.attachmentId }));
        await db.delete(orderLineItems).where(inArray(orderLineItems.orderId, orderIds));
        await db.delete(orders).where(inArray(orders.id, orderIds));
      }
      if (partIds.length) {
        await removed(db.delete(partDrawings).where(inArray(partDrawings.partId, partIds)).returning({ id: partDrawings.attachmentId }));
        await removed(db.delete(partModels).where(inArray(partModels.partId, partIds)).returning({ id: partModels.attachmentId }));
        await db.delete(parts).where(inArray(parts.id, partIds));
      }
      const versionOwners = [...quotePartIds, ...partIds];
      if (versionOwners.length) await db.delete(cadFileVersions).where(inArray(cadFileVersions.entityId, versionOwners));
      for (const { type, ids } of [
        ...entities("quote", quoteIds),
        ...entities("order", orderIds),
        ...entities("part", partIds),
        ...entities("quote_part", quotePartIds),
      ]) {
        await db.delete(notes).where(sql`${notes.entityType} = ${type} and ${inArray(notes.entityId, ids)}`);
        await db.delete(eventLogs).where(sql`${eventLogs.entityType} = ${type} and ${inArray(eventLogs.entityId, ids)}`);
      }
      const orgFiles = await db
        .select({ id: organizationAttachments.attachmentId })
        .from(organizationAttachments)
        .where(inArray(organizationAttachments.organizationId, [...organizationIds]));
      for (const row of orgFiles) attachmentIds.add(row.id);
      await deleteTestOrganizations([...organizationIds]);
    }
    if (attachmentIds.size) await db.delete(attachments).where(inArray(attachments.id, [...attachmentIds]));
  }

  return {
    customer, vendor, quote, quotePart, quoteLine, order, orderLine, part, attachment, find, adopt, cleanup,
  };
}
