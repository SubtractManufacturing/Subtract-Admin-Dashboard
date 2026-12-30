import "~/test/route-stage";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  backendPid,
  createQuoteWorld,
  eventsFor,
  inDays,
  waitUntilBlocking,
  type QuoteWorld,
} from "~/test/quotes-fixtures";
import { endOfAppCalendarDay } from "./business-days";
import { db } from "./db";
import { quotes } from "./db/schema";
import {
  archiveQuote,
  createQuote,
  getQuote,
  getQuotes,
  restoreQuote,
  updateQuote,
} from "./quotes";

let world: QuoteWorld;
/** Quote numbers follow the clock, so numbering tests use a month no other file does. */
const MAY_2003 = new Date("2003-05-14T15:00:00Z");

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  world = await createQuoteWorld({ shippingAddressLine1: "1 Dock Road" });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await world.cleanup();
});

const row = async (id: number) => (await db.select().from(quotes).where(eq(quotes.id, id)))[0];
const daysFromNow = (date: Date | null) => (date!.getTime() - Date.now()) / 86_400_000;

describe("creating a quote", () => {
  it("starts as an RFQ, freezes the customer's address and logs who made it", async () => {
    const quote = await createQuote(
      { quoteNumber: `C-${world.tag}`, customerAccountId: world.customer.id, expirationDays: 21 },
      { userEmail: "ops@staff.example" },
    );

    expect(quote).toMatchObject({ status: "RFQ", expirationDays: 21, isArchived: false, convertedToOrderId: null });
    expect((await row(quote!.id)).shippingSnapshot).toMatchObject({ line1: "1 Dock Road" });
    expect(await eventsFor("quote", quote!.id)).toMatchObject([{ eventType: "quote_created", userEmail: "ops@staff.example" }]);
  });

  it("numbers quotes in a row within the month", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: MAY_2003 });
    const input = { customerAccountId: world.customer.id };
    expect((await createQuote(input))!.quoteNumber).toBe("Q035-A100");
    expect((await createQuote(input))!.quoteNumber).toBe("Q035-A101");
  });

  it("numbers both quotes when two people create one at the same moment", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: MAY_2003 });
    let created!: ReturnType<typeof createQuote>;
    await db.transaction(async (tx) => {
      const pid = await backendPid(tx);
      await tx.insert(quotes).values({ quoteNumber: "Q035-A100", customerAccountId: world.customer.id });
      created = createQuote({ customerAccountId: world.customer.id });
      await waitUntilBlocking(pid);
    });
    expect((await created)?.quoteNumber).toBe("Q035-A101");
  });

  it("does not create a second quote under a number already in use", async () => {
    const taken = await world.quote();
    expect(await createQuote({ quoteNumber: taken.quoteNumber, customerAccountId: world.customer.id })).toBeNull();
    expect(await db.select().from(quotes).where(eq(quotes.customerAccountId, world.customer.id))).toHaveLength(1);
  });
});

describe("status changes", () => {
  it.each([
    { stored: 30, days: 30 },
    { stored: null, days: 14 },
  ])("sending stamps the date and opens a $days-day window (quote says $stored)", async ({ stored, days }) => {
    const quote = await world.quote({ expirationDays: stored });

    await updateQuote(quote.id, { status: "Sent" }, { userEmail: "ops@staff.example" });

    const sent = await row(quote.id);
    expect(sent.status).toBe("Sent");
    expect(Math.abs(daysFromNow(sent.sentAt))).toBeLessThan(0.01);
    // Through the end of the last day.
    expect(sent.validUntil).toEqual(endOfAppCalendarDay(inDays(days)));
    const [event] = await eventsFor("quote", quote.id);
    expect(event).toMatchObject({
      eventType: "quote_status_changed",
      metadata: { oldStatus: "Draft", newStatus: "Sent" },
      userEmail: "ops@staff.example",
    });
  });

  it("keeps a valid-until date given together with the send", async () => {
    const quote = await world.quote({ expirationDays: 30 });
    const validUntil = new Date("2099-03-04T05:00:00Z");
    await updateQuote(quote.id, { status: "Sent", validUntil });
    expect((await row(quote.id)).validUntil).toEqual(validUntil);
  });

  it("does not restart the window or log again when a Sent quote is saved as Sent", async () => {
    const sentAt = new Date("2026-01-05T12:00:00Z");
    const validUntil = inDays(3);
    const quote = await world.quote({ status: "Sent", sentAt, validUntil });

    await updateQuote(quote.id, { status: "Sent" });

    expect(await row(quote.id)).toMatchObject({ sentAt, validUntil });
    expect(await eventsFor("quote", quote.id)).toEqual([]);
  });

  it.each([
    { to: "Accepted", stamp: "acceptedAt" },
    { to: "Expired", stamp: "expiredAt" },
    { to: "Rejected", stamp: null },
    { to: "Dropped", stamp: null },
  ] as const)("Sent to $to clears the sent date and stamps $stamp", async ({ to, stamp }) => {
    const quote = await world.quote({ status: "Sent", sentAt: new Date(), validUntil: inDays(3) });

    await updateQuote(quote.id, { status: to, rejectionReason: to === "Rejected" ? "Too expensive" : null });

    const saved = await row(quote.id);
    expect(saved.status).toBe(to);
    expect(saved.sentAt).toBeNull();
    expect(saved.acceptedAt !== null).toBe(stamp === "acceptedAt");
    expect(saved.expiredAt !== null).toBe(stamp === "expiredAt");
    expect(saved.rejectionReason).toBe(to === "Rejected" ? "Too expensive" : null);
  });

  it("editing a sent quote keeps its dates, and an NDA change is logged once", async () => {
    const dates = { sentAt: new Date("2026-01-05T12:00:00Z"), validUntil: inDays(3) };
    const quote = await world.quote({ status: "Sent", ndaRequired: false, ...dates });

    await updateQuote(quote.id, { ndaRequired: true }, { userEmail: "ops@staff.example" });
    await updateQuote(quote.id, { ndaRequired: true });

    expect(await row(quote.id)).toMatchObject({ status: "Sent", ndaRequired: true, ...dates });
    expect(await eventsFor("quote", quote.id)).toMatchObject([
      { eventType: "quote_nda_required_changed", metadata: { oldValue: false, newValue: true }, userEmail: "ops@staff.example" },
    ]);
  });

  it.each([
    { status: "Accepted", stamp: "acceptedAt" },
    { status: "Expired", stamp: "expiredAt" },
  ] as const)("saving $status again keeps the original $stamp", async ({ status, stamp }) => {
    const first = new Date("2026-01-05T12:00:00Z");
    const quote = await world.quote({ status, [stamp]: first });
    await updateQuote(quote.id, { status });
    expect((await row(quote.id))[stamp]).toEqual(first);
  });

  it("does not put a quote back to Draft when it was sent after the editor loaded it", async () => {
    const quote = await world.quote({ status: "Sent", sentAt: new Date() });
    expect(await updateQuote(quote.id, { status: "Draft" }, undefined, { status: "RFQ" })).toBeNull();
    expect((await row(quote.id)).status).toBe("Sent");
  });

  it("returns null for a quote that does not exist", async () => {
    expect(await updateQuote(2_000_000_000, { status: "Sent" })).toBeNull();
  });
});

describe("changing who the quote is for", () => {
  it("moves the quote and its frozen address to the new customer and names both in the log", async () => {
    const quote = await createQuote({ quoteNumber: `M-${world.tag}`, customerAccountId: world.customer.id });
    const other = await world.otherCustomer({ shippingAddressLine1: "77 New Street" });

    await updateQuote(quote!.id, { customerAccountId: other.id });

    const moved = await row(quote!.id);
    expect(moved.customerAccountId).toBe(other.id);
    expect(moved.shippingSnapshot).toMatchObject({ line1: "77 New Street" });
    const event = (await eventsFor("quote", quote!.id)).find((e) => e.eventType === "quote_customer_changed");
    expect(event?.description).toBe(`Quote customer changed from ${world.customer.displayName} to ${other.displayName}`);
  });

  it("logs assigning and clearing the vendor", async () => {
    const vendor = await world.vendor();
    const quote = await world.quote();

    await updateQuote(quote.id, { vendorAccountId: vendor.id });
    await updateQuote(quote.id, { vendorAccountId: null });

    expect((await row(quote.id)).vendorAccountId).toBeNull();
    expect((await eventsFor("quote", quote.id)).map((e) => e.description)).toEqual([
      `Quote vendor changed from None to ${vendor.displayName}`,
      `Quote vendor changed from ${vendor.displayName} to None`,
    ]);
  });

  it("does not log a vendor change when an unrelated field is saved", async () => {
    const vendor = await world.vendor();
    const quote = await world.quote({ vendorAccountId: vendor.id });
    await updateQuote(quote.id, { expirationDays: 10 });
    expect(await eventsFor("quote", quote.id)).toEqual([]);
    expect(await row(quote.id)).toMatchObject({ expirationDays: 10, vendorAccountId: vendor.id });
  });
});

describe("archiving", () => {
  it("takes the quote off the list and brings it back with its status intact", async () => {
    const quote = await world.quote({ status: "Rejected" });
    const listed = async (archived?: boolean) => (await getQuotes(archived)).some((q) => q.id === quote.id);
    expect(await listed()).toBe(true);

    expect(await archiveQuote(quote.id, { userEmail: "ops@staff.example" })).toBe(true);
    expect(await listed()).toBe(false);
    expect(await listed(true)).toBe(true);
    expect((await row(quote.id)).archivedAt).not.toBeNull();

    expect(await restoreQuote(quote.id)).toBe(true);
    expect(await listed()).toBe(true);
    expect(await row(quote.id)).toMatchObject({ status: "Rejected", isArchived: false, archivedAt: null });
    expect((await eventsFor("quote", quote.id)).map((e) => e.eventType)).toEqual(["quote_archived", "quote_restored"]);
  });

  it("answers false for a quote that does not exist", async () => {
    expect(await archiveQuote(2_000_000_000)).toBe(false);
    expect(await restoreQuote(2_000_000_000)).toBe(false);
  });
});

describe("reading quotes", () => {
  it("lists each quote with its own customer, vendor, live lines and parts, newest first", async () => {
    const vendor = await world.vendor();
    const older = await world.quote({ createdAt: inDays(-3), vendorAccountId: vendor.id });
    const newer = await world.quote({ createdAt: inDays(-2), sourceReceiptNumber: `SECRET-${world.tag}` });
    const part = await world.part(older.id, { partName: "Housing" });
    await world.part(older.id, { partName: "Removed part", isArchived: true });
    await world.line(older.id, { name: "Second", sortOrder: 2 });
    await world.line(older.id, { name: "First", sortOrder: 1, quotePartId: part.id });
    await world.line(older.id, { name: "Removed", isArchived: true });

    const mine = (await getQuotes()).filter((quote) => quote.customerAccountId === world.customer.id);

    expect(mine.map((quote) => quote.id)).toEqual([newer.id, older.id]);
    expect(mine[1].customer?.displayName).toBe(world.customer.displayName);
    expect(mine[1].vendor?.displayName).toBe(vendor.displayName);
    expect(mine[1].lineItems?.map((line) => line.name)).toEqual(["First", "Second"]);
    expect(mine[1].parts?.map((p) => p.partName)).toEqual(["Housing"]);
    expect(mine[0]).toMatchObject({ vendor: null, lineItems: [], parts: [] });
    // The intake receipt number unlocks the customer's submission: it must not reach the browser.
    expect(JSON.stringify(mine)).not.toContain(`SECRET-${world.tag}`);
    expect(JSON.stringify(await getQuote(newer.id))).not.toContain(`SECRET-${world.tag}`);
  });

  it("returns null for an unknown quote", async () => {
    expect(await getQuote(2_000_000_000)).toBeNull();
  });
});

describe("expiry", () => {
  it("expires a Sent quote past its date the next time anyone opens it", async () => {
    const quote = await world.quote({ status: "Sent", validUntil: new Date(Date.now() - 60_000) });

    const opened = await getQuote(quote.id);

    expect(opened?.status).toBe("Expired");
    expect(opened?.expiredAt).not.toBeNull();
    expect((await eventsFor("quote", quote.id)).map((e) => e.eventType)).toContain("quote_expired");
  });

  it.each([
    { name: "a Sent quote with an hour left", status: "Sent", hours: 1 },
    { name: "a Draft with an old date", status: "Draft", hours: -48 },
    { name: "an Accepted quote with an old date", status: "Accepted", hours: -48 },
  ] as const)("leaves $name alone", async ({ status, hours }) => {
    const quote = await world.quote({ status, validUntil: inDays(hours / 24) });
    expect((await getQuote(quote.id))?.status).toBe(status);
  });

  it("expires a quote again after it expired once and was sent again", async () => {
    const quote = await world.quote({ status: "Expired", expiredAt: inDays(-10), validUntil: inDays(-10) });
    await updateQuote(quote.id, { status: "Draft" });
    await updateQuote(quote.id, { status: "Sent", validUntil: new Date(Date.now() - 60_000) });

    expect((await getQuote(quote.id))?.status).toBe("Expired");
  });
});
