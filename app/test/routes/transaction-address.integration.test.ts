import "~/test/route-stage";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "~/lib/db";
import { addresses, orders, quotes } from "~/lib/db/schema";
import { importOrderAddresses, loadTransactionAddresses } from "~/lib/transaction-addresses.server";
import * as route from "~/routes/_protected.transaction-address";
import { mockServices } from "~/test/mocks/server";
import { callAction, seedStaff } from "~/test/route-harness";
import { routeRecords } from "~/test/route-records";

mockServices();
const records = routeRecords();
beforeAll(seedStaff);
afterAll(records.cleanup);

const submit = (form: Record<string, string | number>) =>
  callAction(route.action, "/transaction-address", {
    as: "user",
    form: Object.fromEntries(Object.entries(form).map(([key, value]) => [key, String(value)])),
  });

const newCustomer = () =>
  records.customer({
    billingAddressLine1: "1 Bill St", billingCity: "Austin",
    shippingAddressLine1: "2 Ship Rd", shippingCity: "Dallas",
  });
const book = (organizationId: string) => db.select().from(addresses).where(eq(addresses.organizationId, organizationId));
const quoteRow = async (id: number) => (await db.select().from(quotes).where(eq(quotes.id, id)))[0];
const orderRow = async (id: number) => (await db.select().from(orders).where(eq(orders.id, id)))[0];
const oneOff = { intent: "oneOff", role: "shipping", line1: "9 Pier", line2: "", city: "Galveston", state: "TX", postalCode: "77550", country: "US" };

describe("choosing an address for a quote or order", () => {
  it("uses a saved address on this order only and keeps the customer's defaults", async () => {
    const customer = await newCustomer();
    const [order, other] = [await records.order(customer.id), await records.order(customer.id)];
    const billing = (await book(customer.organizationId)).find((row) => row.line1 === "1 Bill St")!;
    const response = await submit({ intent: "saved", type: "order", id: order.id, accountId: customer.id, role: "shipping", addressId: billing.id });
    expect(await response.json()).toEqual({ ok: true });
    expect(await orderRow(order.id)).toMatchObject({
      shippingSnapshot: { line1: "1 Bill St" }, billingSnapshot: { line1: "1 Bill St" },
    });
    expect((await loadTransactionAddresses("order", other.id))?.shipping?.line1).toBe("2 Ship Rd");
    expect((await book(customer.organizationId)).find((row) => row.isDefaultShipping)?.line1).toBe("2 Ship Rd");
  });

  it("uses a one-off address without adding it to the customer's address book", async () => {
    const customer = await newCustomer();
    const quote = await records.quote(customer.id);
    const before = (await book(customer.organizationId)).length;
    expect((await submit({ ...oneOff, type: "quote", id: quote.id, accountId: customer.id })).status).toBe(200);
    expect((await quoteRow(quote.id)).shippingSnapshot).toEqual({
      line1: "9 Pier", line2: null, city: "Galveston", state: "TX", postalCode: "77550", country: "US",
    });
    expect(await book(customer.organizationId)).toHaveLength(before);
  });

  it("does not ship to another customer's saved address", async () => {
    const [mine, other] = [await newCustomer(), await newCustomer()];
    const order = await records.order(mine.id);
    const [theirs] = await book(other.organizationId);
    const response = await submit({ intent: "saved", type: "order", id: order.id, accountId: mine.id, role: "shipping", addressId: theirs.id });
    expect(response.status).toBe(409);
    expect((await orderRow(order.id)).shippingSnapshot).toBeNull();
  });

  it("refuses when the record changed customer after the page was opened", async () => {
    const [opened, current] = [await newCustomer(), await newCustomer()];
    const quote = await records.quote(current.id);
    const response = await submit({ ...oneOff, type: "quote", id: quote.id, accountId: opened.id });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/customer changed/i);
    expect((await quoteRow(quote.id)).shippingSnapshot).toBeNull();
  });

  it.each([
    ["quote", "Sent"], ["quote", "Accepted"], ["quote", "Rejected"],
    ["order", "Shipped"], ["order", "Delivered"], ["order", "Completed"], ["order", "Cancelled"], ["order", "Archived"],
  ] as const)("does not change the address of a %s that is %s", async (type, status) => {
    const customer = await newCustomer();
    const row = type === "quote"
      ? await records.quote(customer.id, { status: status as "Sent" })
      : await records.order(customer.id, { status: status as "Shipped" });
    expect((await submit({ ...oneOff, type, id: row.id, accountId: customer.id })).status).toBe(409);
    const saved = type === "quote" ? await quoteRow(row.id) : await orderRow(row.id);
    expect(saved.shippingSnapshot).toBeNull();
  });

  it("answers 409 for a record that does not exist", async () => {
    const customer = await newCustomer();
    expect((await submit({ ...oneOff, type: "order", id: 2147483647, accountId: customer.id })).status).toBe(409);
  });

  it.each([
    ["an unknown intent", { intent: "erase" }],
    ["an unknown record type", { type: "invoice" }],
    ["an unknown role", { role: "home" }],
    ["a zero id", { id: "0" }],
    ["a malformed customer", { accountId: "12" }],
    ["a blank street", { line1: "   " }],
    ["no country", { country: "" }],
    ["an overlong city", { city: "x".repeat(301) }],
  ])("refuses a form with %s", async (_what, change) => {
    const customer = await newCustomer();
    const quote = await records.quote(customer.id);
    const response = await submit({ ...oneOff, type: "quote", id: quote.id, accountId: customer.id, ...change });
    expect(response.status).toBe(400);
    expect((await quoteRow(quote.id)).shippingSnapshot).toBeNull();
  });
});

describe("reviewing an address the customer typed at checkout", () => {
  const typed = { line1: "5 Checkout Ln", line2: null, city: "Waco", state: "TX", postalCode: "76701", country: "US" };

  async function checkedOut() {
    const customer = await newCustomer();
    const quote = await records.quote(customer.id, { status: "Accepted" });
    const order = await records.order(customer.id, { sourceQuoteId: quote.id });
    await importOrderAddresses(order.id, { shipping: typed }, customer.id, quote.id);
    const review = (await loadTransactionAddresses("order", order.id))!.reviews[0];
    return { customer, order, review };
  }
  const defaultShipping = async (organizationId: string) =>
    (await book(organizationId)).find((row) => row.isDefaultShipping)?.line1;

  it.each([
    ["makeDefault", "5 Checkout Ln"],
    ["once", "2 Ship Rd"],
  ])("%s on the order ships there and leaves the default at %s", async (decision, expected) => {
    const { customer, order, review } = await checkedOut();
    const response = await submit({ intent: "review", type: "order", id: order.id, accountId: customer.id, reviewId: review.id, decision });
    expect(response.status).toBe(200);
    expect((await orderRow(order.id)).shippingSnapshot).toMatchObject({ line1: "5 Checkout Ln" });
    expect(await defaultShipping(customer.organizationId)).toBe(expected);
    expect((await loadTransactionAddresses("order", order.id))!.reviews).toEqual([]);
  });

  it.each([["useLast", "5 Checkout Ln"], ["useDefault", "2 Ship Rd"]])(
    "%s on the customer's next quote ships it to %s",
    async (decision, expected) => {
      const { customer, review } = await checkedOut();
      const next = await records.quote(customer.id);
      await submit({ intent: "review", type: "quote", id: next.id, accountId: customer.id, reviewId: review.id, decision });
      expect((await quoteRow(next.id)).shippingSnapshot).toMatchObject({ line1: expected });
      expect((await loadTransactionAddresses("quote", next.id))!.reviews).toEqual([]);
    },
  );

  it("refuses a review that was already answered", async () => {
    const { customer, order, review } = await checkedOut();
    const form = { intent: "review", type: "order", id: order.id, accountId: customer.id, reviewId: review.id, decision: "makeDefault" };
    await submit(form);
    expect((await submit(form)).status).toBe(409);
  });
});
