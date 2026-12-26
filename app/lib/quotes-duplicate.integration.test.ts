import "~/test/route-stage";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createQuoteWorld,
  ensureBucket,
  eventsFor,
  inDays,
  putObject,
  readObject,
  type QuoteWorld,
} from "~/test/quotes-fixtures";
import { db } from "./db";
import { attachments, cadFileVersions, quoteAttachments, quoteParts, quotes } from "./db/schema";
import { convertQuoteToOrder, createQuote, duplicateQuote, getQuote } from "./quotes";
import { getQuotePartWithAttachments } from "./quoteParts";

// feature_flags is shared by every test file, so the flag is answered here.
const flags = vi.hoisted(() => ({ includeAttachments: false }));
vi.mock("./featureFlags.js", async (original) => ({
  ...(await original<typeof import("./featureFlags")>()),
  isFeatureEnabled: async () => flags.includeAttachments,
}));

// Runs before each copy in S3, which really happens.
const s3 = vi.hoisted(() => ({ beforeCopy: (async () => {}) as (destKey: string) => Promise<void> }));
vi.mock("./s3.server.js", async (original) => {
  const actual = await original<typeof import("./s3.server")>();
  return {
    ...actual,
    copyFile: async (sourceKey: string, destKey: string) => {
      await s3.beforeCopy(destKey);
      await actual.copyFile(sourceKey, destKey);
    },
  };
});

let world: QuoteWorld;

beforeAll(ensureBucket);
beforeEach(async () => {
  // Quote numbers follow the clock: stay in a month no other file numbers in.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2003-04-02T15:00:00Z") });
  flags.includeAttachments = false;
  s3.beforeCopy = async () => {};
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  world = await createQuoteWorld();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await world.cleanup();
});

const row = async (id: number) => (await db.select().from(quotes).where(eq(quotes.id, id)))[0];

describe("duplicating a quote", () => {
  it("copies prices, lines and lead time into a fresh RFQ with a new number", async () => {
    const vendor = await world.vendor();
    const source = await world.quote({
      status: "Rejected",
      vendorAccountId: vendor.id,
      expirationDays: 21,
      subtotal: "150.00",
      total: "150.00",
      sentAt: inDays(-9),
      validUntil: inDays(-2),
      expiredAt: inDays(-2),
      isArchived: true,
      archivedAt: inDays(-1),
      rejectionReason: "Too slow",
      stripePaymentLinkId: "plink_old",
      stripePaymentLinkUrl: "https://buy.stripe.com/old",
      stripePaymentLinkActive: true,
      leadTimeBusinessDaysMin: 3,
      leadTimeBusinessDaysMax: 5,
      estimatedDeliveryDateStart: inDays(-20),
      estimatedDeliveryDateEnd: inDays(-15),
    });
    const part = await world.part(source.id, { partName: "Housing", material: "6061", tolerance: "±0.005", finish: "Anodize" });
    await world.line(source.id, { name: "Housing", quotePartId: part.id, quantity: 2, unitPrice: "50.00", totalPrice: "100.00", notes: "internal remark", description: "Deburr" });
    await world.line(source.id, { name: "Freight", unitPrice: "50.00", totalPrice: "50.00", sortOrder: 1 });
    await world.line(source.id, { name: "Removed", isArchived: true, sortOrder: 2 });

    const result = await duplicateQuote(source.id, { userEmail: "ops@staff.example" });

    expect(result.success).toBe(true);
    const copy = (await getQuote(result.quoteId!))!;
    expect(copy).toMatchObject({
      quoteNumber: result.quoteNumber,
      status: "RFQ",
      customerAccountId: world.customer.id,
      vendorAccountId: vendor.id,
      expirationDays: 21,
      subtotal: "150.00",
      total: "150.00",
      sentAt: null,
      validUntil: null,
      expiredAt: null,
      acceptedAt: null,
      isArchived: false,
      archivedAt: null,
      rejectionReason: null,
      convertedToOrderId: null,
      stripePaymentLinkId: null,
      stripePaymentLinkUrl: null,
      stripePaymentLinkActive: null,
    });
    expect(copy.quoteNumber).toBe("Q034-A100");
    // Wednesday April 2nd plus 3 and 5 business days, midnight Eastern.
    expect(copy.estimatedDeliveryDateStart?.toISOString()).toBe("2003-04-07T04:00:00.000Z");
    expect(copy.estimatedDeliveryDateEnd?.toISOString()).toBe("2003-04-09T04:00:00.000Z");

    expect(copy.parts).toHaveLength(1);
    expect(copy.parts![0]).toMatchObject({ partName: "Housing", material: "6061", tolerance: "±0.005", finish: "Anodize" });
    expect(copy.parts![0].id).not.toBe(part.id);
    expect(copy.lineItems).toMatchObject([
      { name: "Housing", quantity: 2, unitPrice: "50.00", totalPrice: "100.00", description: "Deburr", notes: null, quotePartId: copy.parts![0].id },
      { name: "Freight", quantity: 1, unitPrice: "50.00", totalPrice: "50.00", quotePartId: null },
    ]);

    expect((await eventsFor("quote", source.id)).at(-1)).toMatchObject({ eventType: "quote_duplicated", metadata: { newQuoteId: copy.id } });
    expect((await eventsFor("quote", copy.id)).at(-1)).toMatchObject({ eventType: "quote_created", metadata: { sourceQuoteId: source.id } });
  });

  it("duplicates an accepted quote without tying the copy to the first order", async () => {
    const source = await world.quote({ status: "Accepted", total: "100.00" });
    await world.line(source.id);
    const first = await convertQuoteToOrder(source.id);

    const copy = await duplicateQuote(source.id);

    expect(await row(copy.quoteId!)).toMatchObject({ status: "RFQ", convertedToOrderId: null, acceptedAt: null });
    expect((await row(source.id)).convertedToOrderId).toBe(first.orderId);
  });

  it("gives the copy its own files, so replacing one quote's CAD never touches the other", async () => {
    const base = `quote-parts/${world.tag}`;
    const source = await world.quote();
    const part = await world.part(source.id, {
      partFileUrl: await putObject(`${base}/source/a.step`, "cad"),
      partMeshUrl: `http://files.example/bucket/${await putObject(`${base}/mesh/a.glb`, "mesh")}`,
      thumbnailUrl: await putObject(`${base}/thumbnails/a.png`, "thumb"),
    });
    await db.insert(cadFileVersions).values({ entityType: "quote_part", entityId: part.id, version: 1, isCurrentVersion: true, s3Key: `${base}/source/a.step`, fileName: "a.step" });
    const drawing = await world.drawing(part.id, await putObject(`${base}/drawings/a.pdf`, "drawing"), {
      thumbnailS3Key: await putObject(`${base}/drawings/a.png`, "sheet thumb"),
    });

    const { quoteId } = await duplicateQuote(source.id);

    const [copied] = await db.select().from(quoteParts).where(eq(quoteParts.quoteId, quoteId!));
    const copy = (await getQuotePartWithAttachments(copied.id))!;
    for (const [key, content] of [[copy.partFileUrl, "cad"], [copy.partMeshUrl, "mesh"], [copy.thumbnailUrl, "thumb"]] as const) {
      expect(key).toMatch(new RegExp(`^quote-parts/${copy.id}/`));
      expect(await readObject(key!)).toBe(content);
    }
    expect(copy.drawings).toHaveLength(1);
    expect(copy.drawings[0].attachment.id).not.toBe(drawing.id);
    expect(await readObject(copy.drawings[0].attachment.s3Key)).toBe("drawing");
    expect(await readObject(copy.drawings[0].attachment.thumbnailS3Key!)).toBe("sheet thumb");
    const [version] = await db
      .select()
      .from(cadFileVersions)
      .where(and(eq(cadFileVersions.entityType, "quote_part"), eq(cadFileVersions.entityId, copy.id)));
    expect(version).toMatchObject({ version: 1, isCurrentVersion: true });
    expect(await readObject(version.s3Key)).toBe("cad");
  });

  it("still duplicates when a file is gone, without a link to the missing file", async () => {
    const source = await world.quote();
    await world.part(source.id, { partFileUrl: `quote-parts/${world.tag}/gone.step`, partMeshUrl: `quote-parts/${world.tag}/gone.glb`, thumbnailUrl: `quote-parts/${world.tag}/gone.png` });

    const { success, quoteId } = await duplicateQuote(source.id);

    expect(success).toBe(true);
    const [copy] = await db.select().from(quoteParts).where(eq(quoteParts.quoteId, quoteId!));
    expect(copy).toMatchObject({ partFileUrl: null, partMeshUrl: null, thumbnailUrl: null });
  });

  it.each([true, false])("copies quote attachments only when the flag is on (%s)", async (enabled) => {
    flags.includeAttachments = enabled;
    const source = await world.quote();
    const file = await world.attachment(await putObject(`quotes/${world.tag}/terms.pdf`, "terms"), { documentKind: "quote" });
    await db.insert(quoteAttachments).values({ quoteId: source.id, attachmentId: file.id });

    const { quoteId } = await duplicateQuote(source.id);

    const copies = await db
      .select({ attachment: attachments })
      .from(quoteAttachments)
      .innerJoin(attachments, eq(quoteAttachments.attachmentId, attachments.id))
      .where(eq(quoteAttachments.quoteId, quoteId!));
    expect(copies).toHaveLength(enabled ? 1 : 0);
    if (enabled) {
      expect(copies[0].attachment).toMatchObject({ fileName: "terms.pdf", documentKind: "quote" });
      expect(copies[0].attachment.id).not.toBe(file.id);
      expect(await readObject(copies[0].attachment.s3Key)).toBe("terms");
    }
  });

  it("reports a quote that does not exist", async () => {
    expect(await duplicateQuote(2_000_000_000)).toEqual({ success: false, error: "Quote not found" });
  });

  it("keeps the NDA requirement", async () => {
    const source = await world.quote({ ndaRequired: true });
    const { quoteId } = await duplicateQuote(source.id);
    expect((await row(quoteId!)).ndaRequired).toBe(true);
  });

  it("does not leave the copy waiting for the source's mesh conversion", async () => {
    const source = await world.quote({ total: "100.00" });
    const part = await world.part(source.id, { conversionStatus: "in_progress", meshConversionJobId: "job-1" });
    await world.line(source.id, { quotePartId: part.id });

    const { quoteId } = await duplicateQuote(source.id);

    // The source's job never touches the copy.
    const [copy] = await db.select().from(quoteParts).where(eq(quoteParts.quoteId, quoteId!));
    expect(copy.meshConversionJobId).toBeNull();
    expect(copy.conversionStatus).not.toBe("in_progress");
  });

  it("lets others create quotes while it copies files", async () => {
    flags.includeAttachments = true;
    const source = await world.quote();
    await world.part(source.id, { partFileUrl: await putObject(`quote-parts/${world.tag}/source/a.step`, "cad") });
    const file = await world.attachment(await putObject(`quotes/${world.tag}/terms.pdf`, "terms"));
    await db.insert(quoteAttachments).values({ quoteId: source.id, attachmentId: file.id });
    let finishCopying = () => {};
    const copying = new Promise<void>((resolve) => (finishCopying = resolve));
    const started = new Promise<void>((resolve) => {
      s3.beforeCopy = async () => {
        resolve();
        await copying;
      };
    });

    const duplicating = duplicateQuote(source.id);
    await started;
    const creating = createQuote({ customerAccountId: world.customer.id });
    const winner = await Promise.race([
      creating.then((quote) => quote?.quoteNumber),
      new Promise((resolve) => setTimeout(resolve, 2_000, "still waiting for the copies")),
    ]);
    finishCopying();
    const [created, copy] = [await creating, await duplicating];

    expect(winner).toBe(created!.quoteNumber);
    expect(copy.success).toBe(true);
    expect(copy.quoteNumber).not.toBe(created!.quoteNumber);
  });

  it("leaves no quote and no files behind when it cannot be saved", async () => {
    const source = await world.quote();
    await world.part(source.id, { partFileUrl: await putObject(`quote-parts/${world.tag}/source/a.step`, "cad") });
    const copies: string[] = [];
    s3.beforeCopy = async (destKey) => {
      copies.push(destKey);
      // Something else takes the new part's id, so saving the duplicate fails.
      await world.part(source.id, { id: destKey.split("/")[1] });
    };

    expect(await duplicateQuote(source.id)).toEqual({ success: false, error: "Failed to duplicate quote" });

    expect(copies).toHaveLength(1);
    expect(await readObject(copies[0])).toBeNull();
    const left = await db.select({ id: quotes.id }).from(quotes).where(eq(quotes.customerAccountId, world.customer.id));
    expect(left).toEqual([{ id: source.id }]);
  });
});
