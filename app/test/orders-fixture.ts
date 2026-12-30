/**
 * Seeds Orders, Parts and files for data-layer tests and removes exactly what
 * it (or the code under test, when told with `track`) created.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";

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
  partModels,
  parts,
  users,
} from "~/lib/db/schema";
import type { AccountProfileInput } from "~/lib/organizations/types";
import { createTestCustomer, createTestVendor, deleteTestOrganizations } from "./seed-organizations";

export function createOrdersFixture(prefix: string) {
  const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
  const orderIds: number[] = [];
  const partIds: string[] = [];
  const attachmentIds: string[] = [];
  const organizationIds: string[] = [];
  const userIds: string[] = [];
  let sequence = 0;
  const next = () => `${tag}-${++sequence}`;

  return {
    tag,
    next,
    track: { orderIds, partIds, attachmentIds, organizationIds, userIds },

    async user(values: Partial<typeof users.$inferInsert> = {}) {
      const id = values.id ?? randomUUID();
      const [row] = await db
        .insert(users)
        .values({ id, email: `${next()}@staff.example`, name: "Test Staff", ...values })
        .returning();
      userIds.push(id);
      return row;
    },
    async customer(input: AccountProfileInput = {}) {
      const record = await createTestCustomer({ name: `Customer ${next()}`, kind: "business", ...input });
      organizationIds.push(record.organizationId);
      return record;
    },
    async vendor(input: AccountProfileInput = {}) {
      const record = await createTestVendor({ name: `Vendor ${next()}`, kind: "business", ...input });
      organizationIds.push(record.organizationId);
      return record;
    },
    async order(values: Partial<typeof orders.$inferInsert> = {}) {
      const [row] = await db
        .insert(orders)
        .values({ orderNumber: next(), totalPrice: "0", vendorPay: "0", ...values })
        .returning();
      orderIds.push(row.id);
      return row;
    },
    async line(orderId: number, values: Partial<typeof orderLineItems.$inferInsert> = {}) {
      const [row] = await db
        .insert(orderLineItems)
        .values({ orderId, name: "Line", quantity: 1, unitPrice: "10.00", ...values })
        .returning();
      return row;
    },
    async part(values: Partial<typeof parts.$inferInsert> = {}) {
      const [row] = await db.insert(parts).values({ partName: next(), ...values }).returning();
      partIds.push(row.id);
      return row;
    },
    async attachment(values: Partial<typeof attachments.$inferInsert> = {}) {
      const name = next();
      const [row] = await db
        .insert(attachments)
        .values({
          s3Bucket: "rfq-contract",
          s3Key: `tests/${name}/file.pdf`,
          fileName: "file.pdf",
          contentType: "application/pdf",
          fileSize: 4,
          ...values,
        })
        .returning();
      attachmentIds.push(row.id);
      return row;
    },

    async readOrder(id: number) {
      const [row] = await db.select().from(orders).where(eq(orders.id, id));
      return row;
    },
    /** Event log entries of one entity, oldest first. */
    async events(entityType: string, entityId: string | number) {
      return db
        .select()
        .from(eventLogs)
        .where(and(eq(eventLogs.entityType, entityType), eq(eventLogs.entityId, String(entityId))))
        .orderBy(asc(eventLogs.createdAt));
    },

    async cleanup() {
      const none = ["00000000-0000-0000-0000-000000000000"];
      const linked = orderIds.length
        ? await db.select().from(orderAttachments).where(inArray(orderAttachments.orderId, orderIds))
        : [];
      const drawings = partIds.length
        ? await db.select().from(partDrawings).where(inArray(partDrawings.partId, partIds))
        : [];
      const files = [...new Set([...attachmentIds, ...[...linked, ...drawings].map((r) => r.attachmentId)])];
      const entityIds = [...orderIds.map(String), ...partIds, ...files, ...userIds];
      if (entityIds.length) {
        await db.delete(eventLogs).where(
          and(
            inArray(eventLogs.entityType, ["order", "part", "attachment", "user"]),
            inArray(eventLogs.entityId, entityIds),
          ),
        );
        await db.delete(notes).where(
          and(inArray(notes.entityType, ["order", "part"]), inArray(notes.entityId, entityIds)),
        );
      }
      if (orderIds.length) {
        await db.delete(orderAttachments).where(inArray(orderAttachments.orderId, orderIds));
        await db.delete(orderLineItems).where(inArray(orderLineItems.orderId, orderIds));
        await db.delete(orders).where(inArray(orders.id, orderIds));
      }
      const partList = partIds.length ? partIds : none;
      await db.delete(cadFileVersions).where(inArray(cadFileVersions.entityId, partList));
      await db.delete(partDrawings).where(inArray(partDrawings.partId, partList));
      await db.delete(partModels).where(inArray(partModels.partId, partList));
      await db.delete(parts).where(inArray(parts.id, partList));
      if (files.length) await db.delete(attachments).where(inArray(attachments.id, files));
      await deleteTestOrganizations(organizationIds);
      if (userIds.length) {
        await db.delete(eventLogs).where(inArray(eventLogs.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    },
  };
}
