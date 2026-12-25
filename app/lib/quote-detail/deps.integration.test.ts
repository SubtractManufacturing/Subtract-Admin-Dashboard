import "~/test/route-stage";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createQuoteWorld, inDays, type QuoteWorld } from "~/test/quotes-fixtures";
import { db } from "~/lib/db";
import { quoteLineItems, quotes } from "~/lib/db/schema";
import { getQuote } from "~/lib/quotes";
import { runQuoteIntent } from "./action";
import { createQuoteDeps } from "./deps.server";
import { formOf } from "./test-support";

// The intents against real Postgres; app/test/routes/quote-detail covers the HTTP side.
let world: QuoteWorld;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  world = await createQuoteWorld();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

/** Signed in as someone without a staff row, so events carry only the email. */
async function run(quoteId: number, intent: string, fields: Record<string, string> = {}) {
  return runQuoteIntent({
    quote: (await getQuote(quoteId))!,
    auth: { user: { email: "ops@staff.example" }, userDetails: { email: "ops@staff.example", name: "Ops", role: "User" } } as never,
    formData: formOf({ intent, ...fields }),
    intent,
    deps: createQuoteDeps(),
  });
}
const row = async (id: number) => (await db.select().from(quotes).where(eq(quotes.id, id)))[0];

it("revising an expired quote reopens it as a Draft without its old payment link", async () => {
  const quote = await world.quote({
    status: "Expired",
    expiredAt: inDays(-1),
    total: "100.00",
    stripePaymentLinkId: "plink_old",
    stripePaymentLinkUrl: "https://buy.stripe.com/old",
    stripePaymentLinkActive: false,
  });

  expect((await run(quote.id, "reviseQuote")).status).toBe(302);

  expect(await row(quote.id)).toMatchObject({
    status: "Draft",
    total: "100.00",
    stripePaymentLinkId: null,
    stripePaymentLinkUrl: null,
    stripePaymentLinkActive: null,
  });
});

it("editing an RFQ line prices it from the live lines and makes the quote a Draft", async () => {
  const quote = await world.quote({ status: "RFQ" });
  await world.line(quote.id, { unitPrice: "200.00", totalPrice: "200.00" });
  await world.line(quote.id, { unitPrice: "1000.00", totalPrice: "1000.00", isArchived: true });
  const discount = await world.line(quote.id, { name: "Discount", unitPrice: "0.00", totalPrice: "0.00" });

  const response = await run(quote.id, "updateLineItem", { lineItemId: String(discount.id), unitPrice: "10%" });

  expect(await response.json()).toEqual({ success: true, totals: { subtotal: 180, total: 180 } });
  expect(await row(quote.id)).toMatchObject({ status: "Draft", total: "180.00" });
});

it.fails("BUG: a new percentage discount is also taken off lines that were removed from the quote", async () => {
  const quote = await world.quote();
  await world.line(quote.id, { unitPrice: "200.00", totalPrice: "200.00" });
  await world.line(quote.id, { unitPrice: "1000.00", totalPrice: "1000.00", isArchived: true });

  await run(quote.id, "addLineItem", { name: "Discount", quantity: "1", unitPrice: "10%" });

  const lines = await db.select().from(quoteLineItems).where(eq(quoteLineItems.quoteId, quote.id));
  expect(lines.find((line) => line.name === "Discount")?.totalPrice).toBe("-20.00");
});
