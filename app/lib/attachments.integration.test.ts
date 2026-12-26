import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  authorizeAttachmentDeletion,
  createAttachment,
  deleteAttachment,
  deleteAttachmentByS3Key,
  deleteAttachmentIfUnlinked,
  deleteUnreferencedFile,
  discardStoredFile,
  getAttachment,
  getAttachmentByS3Key,
  getOrderAttachments,
  getOrganizationAttachments,
  isReferencedByLegacyLinks,
  linkAttachmentToAccount,
  linkAttachmentToOrder,
  linkAttachmentToPart,
  unlinkAttachmentFromAccount,
  unlinkAttachmentFromOrder,
} from "./attachments";
import { getCustomerWithAttachments } from "./customers";
import { db } from "./db";
import {
  customerAttachments,
  customers,
  partModels,
  parts,
  quoteAttachments,
  quotes,
  vendorAttachments,
  vendors,
} from "./db/schema";
import { getOrderByNumberWithAttachments, getOrderWithAttachments } from "./orders";
import { getVendorWithAttachments } from "./vendors";
import { createOrdersFixture } from "~/test/orders-fixture";
import { ensureTestBucket, objectExists, putObject } from "~/test/services-s3";

const fixture = createOrdersFixture("att");
afterAll(() => fixture.cleanup());

const names = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
const types = async (type: string, id: string | number) => (await fixture.events(type, id)).map((e) => e.eventType);

describe("protected files", () => {
  const byId = (file: { id: string }, canDeleteProtected?: boolean) =>
    deleteAttachment(file.id, { canDeleteProtected });
  const byKey = (file: { s3Key: string }, canDeleteProtected?: boolean) =>
    deleteAttachmentByS3Key(file.s3Key, { canDeleteProtected });

  it.each([
    ["id", byId],
    ["storage key", byKey],
  ])("cannot be deleted by %s without the elevated role", async (_name, remove) => {
    const file = await fixture.attachment({ isProtected: true });
    await expect(remove(file)).rejects.toThrow(/Admin or Dev role required/);
    await expect(remove(file, false)).rejects.toThrow(/Admin or Dev role required/);
    expect(await getAttachment(file.id)).not.toBeNull();
    expect(await types("attachment", file.id)).toEqual([]);

    await remove(file, true);
    expect(await getAttachment(file.id)).toBeNull();
    expect(await types("attachment", file.id)).toEqual(["attachment_deleted"]);
  });

  it("are refused for deletion from an order page too", async () => {
    const order = await fixture.order();
    const file = await fixture.attachment({ isProtected: true });
    await linkAttachmentToOrder(order.id, file.id);
    const request = { attachmentId: file.id, entityType: "order", entityId: order.id } as const;
    await expect(authorizeAttachmentDeletion(request)).rejects.toThrow(/Admin or Dev role required/);
    expect(
      await authorizeAttachmentDeletion({ ...request, eventContext: { canDeleteProtected: true } }),
    ).toMatchObject({ id: file.id });
  });
});

describe("authorizeAttachmentDeletion", () => {
  it("finds a file only on the record it is linked to", async () => {
    const [order, other] = [await fixture.order(), await fixture.order()];
    const customer = await fixture.customer();
    const [onOrder, onQuote, onOrganization] = [
      await fixture.attachment(),
      await fixture.attachment(),
      await fixture.attachment(),
    ];
    const [quote] = await db
      .insert(quotes)
      .values({ quoteNumber: fixture.next(), customerAccountId: customer.id })
      .returning({ id: quotes.id });
    await linkAttachmentToOrder(order.id, onOrder.id);
    await db.insert(quoteAttachments).values({ quoteId: quote.id, attachmentId: onQuote.id });
    await linkAttachmentToAccount(customer, onOrganization.id);

    const found = async (entityType: string, entityId: string | number, attachmentId: string) =>
      (await authorizeAttachmentDeletion({ entityType, entityId, attachmentId } as Parameters<
        typeof authorizeAttachmentDeletion
      >[0]))?.id ?? null;
    expect(await found("order", order.id, onOrder.id)).toBe(onOrder.id);
    expect(await found("quote", quote.id, onQuote.id)).toBe(onQuote.id);
    expect(await found("organization", customer.organizationId, onOrganization.id)).toBe(onOrganization.id);

    expect(await found("order", other.id, onOrder.id)).toBeNull();
    expect(await found("order", order.id, onQuote.id)).toBeNull();
    expect(await found("quote", quote.id, onOrder.id)).toBeNull();
    expect(await found("organization", randomUUID(), onOrganization.id)).toBeNull();

    await db.delete(quoteAttachments).where(eq(quoteAttachments.quoteId, quote.id));
    await db.delete(quotes).where(eq(quotes.id, quote.id));
    await unlinkAttachmentFromAccount(customer, onOrganization.id);
  });
});

describe("order attachments", () => {
  it("follow the order until unlinked; the file record itself stays", async () => {
    const order = await fixture.order();
    const [a, b] = [await fixture.attachment(), await fixture.attachment()];
    await linkAttachmentToOrder(order.id, a.id, { userEmail: "ops@staff.example" });
    await linkAttachmentToOrder(order.id, b.id);
    expect(names((await getOrderWithAttachments(order.id))!.attachments)).toEqual(names([a, b]));

    await unlinkAttachmentFromOrder(order.id, a.id);
    expect(names((await getOrderByNumberWithAttachments(order.orderNumber))!.attachments)).toEqual([b.id]);
    expect(await getAttachment(a.id)).not.toBeNull();
    expect(await types("order", order.id)).toEqual(["attachment_linked", "attachment_linked", "attachment_unlinked"]);
    expect(await getOrderWithAttachments(2_000_000_000)).toBeNull();
    expect(await getOrderByNumberWithAttachments("no such order")).toBeNull();
  });

  it("refuses a double link and an unknown file without logging either", async () => {
    const order = await fixture.order();
    const file = await fixture.attachment();
    await linkAttachmentToOrder(order.id, file.id);
    await expect(linkAttachmentToOrder(order.id, file.id)).rejects.toThrow(/Failed to link/);
    await expect(linkAttachmentToOrder(order.id, randomUUID())).rejects.toThrow(/Failed to link/);
    expect(await getOrderAttachments(order.id)).toHaveLength(1);
    expect(await types("order", order.id)).toEqual(["attachment_linked"]);
  });

  it("cannot be deleted while an order still shows it", async () => {
    const order = await fixture.order();
    const file = await fixture.attachment();
    await linkAttachmentToOrder(order.id, file.id);
    await expect(deleteAttachment(file.id)).rejects.toThrow(/Failed to delete attachment/);
    expect(await getOrderAttachments(order.id)).toHaveLength(1);
  });
});

describe("creating files", () => {
  it("logs an upload, and stays silent for generated documents", async () => {
    const values = {
      s3Bucket: "rfq-contract",
      s3Key: `tests/${fixture.next()}/a.pdf`,
      fileName: "a.pdf",
      contentType: "application/pdf",
      fileSize: 12,
    };
    const uploaded = await createAttachment(values, { userEmail: "ops@staff.example" });
    const generated = await createAttachment({ ...values, s3Key: `${values.s3Key}2` }, { skipEventLogging: true });
    fixture.track.attachmentIds.push(uploaded.id, generated.id);
    expect(await types("attachment", uploaded.id)).toEqual(["attachment_created"]);
    expect(await types("attachment", generated.id)).toEqual([]);
    expect((await getAttachmentByS3Key(values.s3Key))?.id).toBe(uploaded.id);
    expect(await getAttachmentByS3Key("nothing/here")).toBeNull();
  });

  it("does nothing, quietly, when the file to delete is already gone", async () => {
    const id = randomUUID();
    await deleteAttachment(id);
    await deleteAttachmentByS3Key(`gone/${id}`);
    expect(await types("attachment", id)).toEqual([]);
  });

  it("links a 3D model to a part", async () => {
    const part = await fixture.part();
    const file = await fixture.attachment();
    await linkAttachmentToPart(part.id, file.id);
    expect(await db.select().from(partModels).where(eq(partModels.partId, part.id))).toMatchObject([
      { attachmentId: file.id, version: 1 },
    ]);
    await expect(linkAttachmentToPart(randomUUID(), file.id)).rejects.toThrow(/Failed to link attachment to part/);
  });
});

describe("files that several records use", () => {
  const stored = async (name = "a.step") => {
    await ensureTestBucket();
    return putObject(`${fixture.tag}/${randomUUID()}/${name}`);
  };

  it.each([
    ["the key", (key: string) => key],
    ["a customer page path", (key: string) => `/attachments/s3/${key}`],
    ["a full URL", (key: string) => `https://s3.example/${process.env.S3_BUCKET}/${key}`],
    ["an encoded URL", (key: string) => `https://s3.example/${process.env.S3_BUCKET}/${encodeURI(key)}`],
  ])("are kept while a part has them as %s, and go with the last one", async (_form, storedAs) => {
    const key = await stored("rev 2.step");
    const part = await fixture.part({ partFileUrl: storedAs(key) });
    await deleteUnreferencedFile(key);
    expect(await objectExists(key)).toBe(true);
    await db.update(parts).set({ partFileUrl: null }).where(eq(parts.id, part.id));
    await deleteUnreferencedFile(storedAs(key));
    expect(await objectExists(key)).toBe(false);
  });

  it("an attachment goes with its files when the last record lets go of it", async () => {
    const [first, second] = [await fixture.order(), await fixture.order()];
    const file = await fixture.attachment({ s3Key: await stored(), thumbnailS3Key: await stored("t.png") });
    for (const order of [first, second]) await linkAttachmentToOrder(order.id, file.id);

    await unlinkAttachmentFromOrder(first.id, file.id);
    expect(await deleteAttachmentIfUnlinked(file.id)).toBe(false);
    expect(await objectExists(file.s3Key)).toBe(true);

    await unlinkAttachmentFromOrder(second.id, file.id);
    expect(await deleteAttachmentIfUnlinked(file.id)).toBe(true);
    expect(await getAttachment(file.id)).toBeNull();
    expect([await objectExists(file.s3Key), await objectExists(file.thumbnailS3Key!)]).toEqual([false, false]);
  });

  it("a replaced thumbnail takes its attachment record along, but not a drawing still on file", async () => {
    const order = await fixture.order();
    const [thumbnail, drawing] = [
      await fixture.attachment({ s3Key: await stored("t.png") }),
      await fixture.attachment({ s3Key: await stored("d.png") }),
    ];
    await linkAttachmentToOrder(order.id, drawing.id);
    await discardStoredFile(thumbnail.s3Key);
    await discardStoredFile(drawing.s3Key);
    expect(await getAttachment(thumbnail.id)).toBeNull();
    expect(await objectExists(thumbnail.s3Key)).toBe(false);
    expect(await getAttachment(drawing.id)).not.toBeNull();
    expect(await objectExists(drawing.s3Key)).toBe(true);
  });
});

describe("organization files", () => {
  it.each(["customer", "vendor"] as const)("are shown on, and logged against, the %s", async (type) => {
    const account = await fixture[type]();
    const [first, second] = [await fixture.attachment(), await fixture.attachment()];
    await linkAttachmentToAccount(account, first.id);
    await linkAttachmentToAccount(account, second.id);
    await linkAttachmentToAccount(account, second.id);

    const page = type === "customer" ? getCustomerWithAttachments : getVendorWithAttachments;
    expect(names((await page(account.id))!.attachments)).toEqual(names([first, second]));
    await unlinkAttachmentFromAccount(account, first.id);
    expect(names(await getOrganizationAttachments(account.organizationId))).toEqual([second.id]);
    expect((await types(type, account.id)).at(-1)).toBe("attachment_unlinked");
    expect(await page(randomUUID())).toBeNull();
  });

  it("refuses an account id that is not on that organization", async () => {
    const [mine, theirs] = [await fixture.customer(), await fixture.customer()];
    const file = await fixture.attachment();
    await expect(
      linkAttachmentToAccount({ ...mine, organizationId: theirs.organizationId }, file.id),
    ).rejects.toThrow(/Failed to link attachment to customer/);
    await expect(
      unlinkAttachmentFromAccount({ ...mine, type: "vendor" }, file.id),
    ).rejects.toThrow(/Failed to unlink attachment from vendor/);
    expect(await getOrganizationAttachments(theirs.organizationId)).toEqual([]);
    expect(await types("customer", mine.id)).toEqual([]);
  });

  it("knows when the frozen legacy tables still hold a file", async () => {
    const [free, byCustomer, byVendor] = [
      await fixture.attachment(),
      await fixture.attachment(),
      await fixture.attachment(),
    ];
    const [customer] = await db.insert(customers).values({ displayName: fixture.next() }).returning();
    const [vendor] = await db.insert(vendors).values({ displayName: fixture.next() }).returning();
    await db.insert(customerAttachments).values({ customerId: customer.id, attachmentId: byCustomer.id });
    await db.insert(vendorAttachments).values({ vendorId: vendor.id, attachmentId: byVendor.id });
    try {
      expect(await Promise.all([free, byCustomer, byVendor].map((f) => isReferencedByLegacyLinks(f.id)))).toEqual([
        false,
        true,
        true,
      ]);
    } finally {
      await db.delete(customerAttachments).where(eq(customerAttachments.customerId, customer.id));
      await db.delete(vendorAttachments).where(eq(vendorAttachments.vendorId, vendor.id));
      await db.delete(customers).where(eq(customers.id, customer.id));
      await db.delete(vendors).where(eq(vendors.id, vendor.id));
    }
  });
});

it("shows an empty list when attachments cannot be read", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await getOrderAttachments(Number.NaN)).toEqual([]);
  expect(await getOrganizationAttachments("not-a-uuid")).toEqual([]);
  log.mockRestore();
});
