import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import {
  accounts,
  attachments,
  contactEmailAliases,
  orders,
  quoteLineItems,
  quotePartDrawings,
  quoteParts,
  quotes,
} from "~/lib/db/schema";
import * as list from "~/routes/_protected.quotes._index";
import * as create from "~/routes/_protected.quotes.new";
import { mockServices } from "~/test/mocks/server";
import { STAFF_USERS } from "~/test/mocks/users";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";
import { routeRecords, storedText, unique } from "~/test/route-records";

mockServices();
const records = routeRecords();
beforeAll(seedStaff);
afterAll(records.cleanup);
afterEach(() => void vi.useRealTimers());

type Form = Record<string, string | Blob>;
const file = (text: string, name: string) => new File([text], name, { type: "application/octet-stream" });
const quotesOf = (customerId: string) => db.select().from(quotes).where(eq(quotes.customerAccountId, customerId));
const partsOf = (quoteId: number) => db.select().from(quoteParts).where(eq(quoteParts.quoteId, quoteId)).orderBy(asc(quoteParts.partNumber));
const linesOf = (quoteId: number) =>
  db.select().from(quoteLineItems).where(eq(quoteLineItems.quoteId, quoteId)).orderBy(asc(quoteLineItems.sortOrder));

describe("quote list", () => {
  const submit = (form: Record<string, string>) => callAction(list.action, "/quotes", { as: "user", form });
  const load = async () => (await callLoader(list.loader, "/quotes", { as: "user" })).json() as Promise<{
    quotes: Array<{ id: number; status: string }>;
  }>;

  it("lists live quotes, leaves archived ones out and expires overdue ones on the way", async () => {
    const customer = await records.customer();
    const live = await records.quote(customer.id);
    const archived = await records.quote(customer.id, { isArchived: true });
    const overdue = await records.quote(customer.id, { status: "Sent", validUntil: new Date("2026-01-01") });
    const rows = new Map((await load()).quotes.map((quote) => [quote.id, quote.status]));
    expect(rows.get(live.id)).toBe("Draft");
    expect(rows.has(archived.id)).toBe(false);
    expect(rows.get(overdue.id)).toBe("Expired");
  });

  it("creates an RFQ for the chosen customer and vendor, signed by its author", async () => {
    const [customer, vendor] = [await records.customer(), await records.vendor()];
    const { quoteNumber } = await (await submit({ intent: "generateQuoteNumber" })).json();
    expect(quoteNumber).toMatch(/\d/);
    const number = unique("QX");
    const response = await submit({ intent: "create", quoteNumber: number, customerId: customer.id, vendorId: vendor.id, expirationDays: "21" });
    expect(await response.json()).toEqual({ success: true });
    expect(await quotesOf(customer.id)).toMatchObject([{
      quoteNumber: number, status: "RFQ", vendorAccountId: vendor.id, expirationDays: 21,
      createdById: STAFF_USERS.find((user) => user.role === "User")!.id,
    }]);
  });

  it.each(["", "12"])("creates nothing for the customer %j", async (customerId) => {
    const number = unique("QX");
    expect((await submit({ intent: "create", quoteNumber: number, customerId })).status).toBe(500);
    expect(await db.select().from(quotes).where(eq(quotes.quoteNumber, number))).toEqual([]);
  });

  it.fails("BUG: creating a quote under a number already in use reports success but creates nothing", async () => {
    const customer = await records.customer();
    const taken = await records.quote(customer.id);
    const other = await records.customer();
    const body = await (await submit({ intent: "create", quoteNumber: taken.quoteNumber, customerId: other.id })).json();
    expect(await quotesOf(other.id)).toEqual([]);
    expect(body).not.toHaveProperty("success");
  });

  it("archives a quote", async () => {
    const quote = await records.quote((await records.customer()).id);
    expect(await (await submit({ intent: "archive", quoteId: String(quote.id) })).json()).toEqual({ success: true });
    expect((await quotesOf(quote.customerAccountId!))[0].isArchived).toBe(true);
  });

  it.fails("BUG: archiving a quote that does not exist is reported as done", async () => {
    expect(await (await submit({ intent: "archive", quoteId: "2147483647" })).json()).not.toHaveProperty("success");
  });

  it("converts a priced quote into an order once", async () => {
    const quote = await records.quote((await records.customer()).id, { status: "Sent", total: "100.00" });
    const part = await records.quotePart(quote.id);
    await records.quoteLine(quote.id, { quotePartId: part.id });
    const { success, orderId } = await (await submit({ intent: "convertToOrder", quoteId: String(quote.id) })).json();
    expect(success).toBe(true);
    const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
    expect(order).toMatchObject({ sourceQuoteId: quote.id, totalPrice: "100.00", customerAccountId: quote.customerAccountId });
    const again = await submit({ intent: "convertToOrder", quoteId: String(quote.id) });
    expect(again.status).toBe(400);
    expect(await db.select().from(orders).where(eq(orders.customerAccountId, quote.customerAccountId!))).toHaveLength(1);
  });

  it("refuses an unknown action", async () => {
    expect((await submit({ intent: "explode" })).status).toBe(400);
  });
});

describe("new quote form", () => {
  const submit = (form: Form) =>
    callAction(create.action, "/quotes/new", { as: "user", form: { "parts[9][unused]": file("", "x"), ...form } });

  it("creates the RFQ with every part, its files and its request details", async () => {
    const customer = await records.customer();
    const response = await submit({
      customerId: customer.id, partsCount: "2",
      "parts[0][name]": "Plate", "parts[0][file]": file("plate-cad", "plate v2.step"), "parts[0][mode]": "cad_with_drawings",
      "parts[0][drawings][0]": file("front", "front.png"), "parts[0][drawings][1]": file("back", "back.png"),
      "parts[0][material]": "6061", "parts[0][tolerances]": "±0.005", "parts[0][surfaceFinish]": "Anodize",
      "parts[0][quantity]": "25", "parts[0][notes]": "Deburr",
      "parts[1][name]": "Pin", "parts[1][file]": file("pin-cad", "pin.step"), "parts[1][quantity]": "3",
    });
    const { success, quoteId } = await response.json();
    expect(success).toBe(true);

    expect(await quotesOf(customer.id)).toMatchObject([{ id: quoteId, status: "RFQ", expirationDays: 14 }]);
    const parts = await partsOf(quoteId);
    expect(parts).toMatchObject([
      { partName: "Plate", material: "6061", tolerance: "±0.005", finish: "Anodize", specifications: { notes: "Deburr", primarySource: "mixed" } },
      { partName: "Pin", material: null, specifications: { primarySource: "cad" } },
    ]);
    expect(await Promise.all(parts.map((part) => storedText(part.partFileUrl)))).toEqual(["plate-cad", "pin-cad"]);
    expect(await linesOf(quoteId)).toMatchObject([
      { quotePartId: parts[0].id, name: "Plate", quantity: 25, notes: "Deburr" },
      { quotePartId: parts[1].id, name: "Pin", quantity: 3 },
    ]);
    const drawings = await db.select({ attachment: attachments }).from(quotePartDrawings)
      .innerJoin(attachments, eq(attachments.id, quotePartDrawings.attachmentId))
      .where(eq(quotePartDrawings.quotePartId, parts[0].id));
    const stored = await Promise.all(drawings.map(async ({ attachment }) => [attachment.fileName, await storedText(attachment.s3Key)]));
    expect(Object.fromEntries(stored)).toEqual({ "front.png": "front", "back.png": "back" });
  });

  it("creates the customer together with the quote", async () => {
    const name = unique("Newco");
    const email = `${unique("rfq")}@example.com`;
    const { quoteId } = await (await submit({
      createCustomer: "true", customerName: name, customerEmail: email, customerPhone: "555-0100",
      partsCount: "1", "parts[0][name]": "Pin", "parts[0][file]": file("cad", "pin.step"), "parts[0][quantity]": "1",
    })).json();
    const [quote] = await db.select().from(quotes).where(eq(quotes.id, quoteId));
    const [account] = await db.select().from(accounts).where(eq(accounts.id, quote.customerAccountId!));
    records.adopt(account);
    expect(await db.select().from(contactEmailAliases).where(eq(contactEmailAliases.email, email.toLowerCase()))).toHaveLength(1);
  });

  it.each([
    ["no customer", {}],
    ["an old integer customer id", { customerId: "12" }],
    ["a customer that does not exist", { customerId: randomUUID() }],
    ["a new customer without an email", { createCustomer: "true", customerName: "NoMail", customerEmail: "" }],
  ])("reports an error for %s", async (_what, form) => {
    const response = await submit({ partsCount: "0", ...form });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect((await response.json()).error).toEqual(expect.any(String));
  });

  it("tells the user the acknowledgment was not sent when the customer has no email, but keeps the quote", async () => {
    const customer = await records.customer();
    const body = await (await submit({ customerId: customer.id, partsCount: "0", sendQuoteReceivedEmail: "true" })).json();
    expect(body).toMatchObject({ success: true, emailWarning: expect.stringMatching(/no email address/) });
    expect(await quotesOf(customer.id)).toHaveLength(1);
  });

  it.fails("BUG: two parts whose files share a name both get the last file", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const customer = await records.customer();
    const { quoteId } = await (await submit({
      customerId: customer.id, partsCount: "2",
      "parts[0][name]": "Left", "parts[0][file]": file("left-cad", "part.step"), "parts[0][quantity]": "1",
      "parts[1][name]": "Right", "parts[1][file]": file("right-cad", "part.step"), "parts[1][quantity]": "1",
    })).json();
    const stored = await Promise.all((await partsOf(quoteId)).map(async (part) => [part.partName, await storedText(part.partFileUrl)]));
    expect(Object.fromEntries(stored)).toEqual({ Left: "left-cad", Right: "right-cad" });
  });

  it.fails("BUG: a refused part leaves a half-made quote behind, so trying again makes a duplicate", async () => {
    const customer = await records.customer();
    const response = await submit({
      customerId: customer.id, partsCount: "2",
      "parts[0][name]": "Good", "parts[0][file]": file("cad", "good.step"), "parts[0][quantity]": "1",
      "parts[1][name]": "No drawing", "parts[1][mode]": "drawing_only", "parts[1][quantity]": "1",
    });
    expect(response.status).toBe(400);
    expect(await quotesOf(customer.id)).toEqual([]);
  });

  it.fails("BUG: a negative quantity is accepted", async () => {
    const customer = await records.customer();
    const response = await submit({
      customerId: customer.id, partsCount: "1",
      "parts[0][name]": "Pin", "parts[0][file]": file("cad", "pin.step"), "parts[0][quantity]": "-5",
    });
    const [quote] = await quotesOf(customer.id);
    const quantities = quote ? (await linesOf(quote.id)).map((line) => line.quantity) : [];
    expect({ status: response.status, quantities }).not.toEqual({ status: 200, quantities: [-5] });
  });
});
