import "~/test/route-stage";
import { http, HttpResponse } from "msw";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mockServices } from "~/test/mocks/server";
import { createQuoteWorld, type QuoteWorld } from "~/test/quotes-fixtures";
import { db } from "./db";
import { quotes } from "./db/schema";
import { createEvent } from "./events";
import { updateQuote } from "./quotes";
import {
  ensureQuoteStripePaymentLink,
  revertQuoteAfterPendingEmailRejection,
  transitionQuoteToSent,
  validateQuoteCanBeSent,
} from "./quotes.server";

// feature_flags is shared by every test file, so the flag is answered here.
const flags = vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test_quotes";
  return { stripe: true };
});
vi.mock("./featureFlags", async (original) => ({
  ...(await original<typeof import("./featureFlags")>()),
  isStripePaymentLinksEnabled: async () => flags.stripe,
}));

const services = mockServices();
let world: QuoteWorld;

beforeEach(async () => {
  flags.stripe = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  world = await createQuoteWorld();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

const row = async (id: number) => (await db.select().from(quotes).where(eq(quotes.id, id)))[0];
const chargedCents = () =>
  services.calls("stripe", "paymentLinks.create").map((call) => (call.body as Record<string, string>)["line_items[0][price_data][unit_amount]"]);

describe("sending a quote with Stripe on", () => {
  it("charges exactly the quote total and stores the link with the Sent status", async () => {
    const quote = await world.quote({ total: "1234.56", rejectionReason: "old reason" });

    expect(await transitionQuoteToSent(quote.id, {})).toEqual({ success: true });

    expect(chargedCents()).toEqual(["123456"]);
    const saved = await row(quote.id);
    expect(saved).toMatchObject({ status: "Sent", stripePaymentLinkActive: true, rejectionReason: null });
    expect(saved.stripePaymentLinkUrl).toBe(`https://buy.stripe.com/${saved.stripePaymentLinkId}`);
  });

  it.each(["0.00", "-5.00", null])("refuses a quote totalling %s", async (total) => {
    const quote = await world.quote({ total });
    expect(await transitionQuoteToSent(quote.id, {})).toEqual({ success: false, error: "Quote total must be greater than $0" });
    expect((await row(quote.id)).status).toBe("Draft");
    expect(services.calls("stripe")).toEqual([]);
  });

  it("replaces the link after a re-price: the old one is switched off and the new one charges the new total", async () => {
    const quote = await world.quote({ total: "100.00" });
    await ensureQuoteStripePaymentLink(quote.id, {});
    const first = await row(quote.id);
    await ensureQuoteStripePaymentLink(quote.id, {});
    expect((await row(quote.id)).stripePaymentLinkId).toBe(first.stripePaymentLinkId);
    await db.update(quotes).set({ total: "150.00" }).where(eq(quotes.id, quote.id));

    expect(await ensureQuoteStripePaymentLink(quote.id, {})).toMatchObject({ success: true });

    expect(chargedCents()).toEqual(["10000", "15000"]);
    const [off] = services.calls("stripe", "paymentLinks.update");
    expect(off.url).toContain(first.stripePaymentLinkId);
    expect(off.body).toMatchObject({ active: "false" });
    expect((await row(quote.id)).stripePaymentLinkId).not.toBe(first.stripePaymentLinkId);
    expect((await row(quote.id)).status).toBe("Draft");
  });

  it("ends up with a link for the new total when the quote was repriced meanwhile", async () => {
    const quote = await world.quote({ total: "100.00" });
    services.use(
      http.post("https://api.stripe.com/v1/payment_links", async () => {
        await db.update(quotes).set({ total: "150.00" }).where(eq(quotes.id, quote.id));
        return HttpResponse.json({ id: "plink_old", url: "https://buy.stripe.com/plink_old" });
      }, { once: true }),
    );
    expect(await ensureQuoteStripePaymentLink(quote.id, {})).toEqual({ success: true, linkTotal: "150.00" });
    expect(chargedCents()).toEqual(["15000"]); // The first request is answered above, so it is not listed.
    expect((await row(quote.id)).stripePaymentLinkId).not.toBe("plink_old");
  });

  it("keeps the link another request stored first and switches its own off", async () => {
    const quote = await world.quote({ total: "100.00" });
    let first: string | null = null;
    services.use(
      http.post("https://api.stripe.com/v1/payment_links", async () => {
        await ensureQuoteStripePaymentLink(quote.id, {});
        first = (await row(quote.id)).stripePaymentLinkId;
        return HttpResponse.json({ id: "plink_late", url: "https://buy.stripe.com/plink_late" });
      }, { once: true }),
    );
    expect(await ensureQuoteStripePaymentLink(quote.id, {})).toEqual({ success: true, linkTotal: "100.00" });
    expect(first).toBeTruthy();
    expect(await row(quote.id)).toMatchObject({ stripePaymentLinkId: first, stripePaymentLinkActive: true });
    expect(services.calls("stripe", "paymentLinks.update")).toMatchObject([
      { url: expect.stringContaining("plink_late"), body: { active: "false" } },
    ]);
  });

  it("does not record another request's new link as switched off when both replace an old one", async () => {
    const quote = await world.quote({ total: "100.00" });
    await ensureQuoteStripePaymentLink(quote.id, {});
    const { stripePaymentLinkId: old } = await row(quote.id);
    await db.update(quotes).set({ total: "150.00" }).where(eq(quotes.id, quote.id));
    let first: string | null = null;
    services.use(
      http.post(`https://api.stripe.com/v1/payment_links/${old}`, async () => {
        await ensureQuoteStripePaymentLink(quote.id, {});
        first = (await row(quote.id)).stripePaymentLinkId;
        return HttpResponse.json({ id: old, active: false });
      }, { once: true }),
    );
    await ensureQuoteStripePaymentLink(quote.id, {});
    expect(first).not.toBe(old);
    expect(await row(quote.id)).toMatchObject({ stripePaymentLinkId: first, stripePaymentLinkActive: true });
  });

  it("is not marked Sent when it was repriced after its payment link was checked", async () => {
    const quote = await world.quote({ total: "100.00" });
    const checked = await ensureQuoteStripePaymentLink(quote.id, {});
    await db.update(quotes).set({ total: "200.00" }).where(eq(quotes.id, quote.id));
    expect(await transitionQuoteToSent(quote.id, {}, checked.linkTotal)).toMatchObject({ success: false });
    expect((await row(quote.id)).status).toBe("Draft");
  });

  it("reports a Stripe refusal and leaves the quote without a link", async () => {
    services.use(
      http.post("https://api.stripe.com/v1/payment_links", () =>
        HttpResponse.json({ error: { type: "invalid_request_error", message: "Amount too large" } }, { status: 400 }),
      ),
    );
    const quote = await world.quote({ total: "100.00" });
    expect(await ensureQuoteStripePaymentLink(quote.id, {})).toEqual({ success: false, error: "Amount too large" });
    expect(await row(quote.id)).toMatchObject({ status: "Draft", stripePaymentLinkId: null });
  });
});

describe("sending a quote with Stripe off", () => {
  it("sends without a link, whatever the total", async () => {
    flags.stripe = false;
    const quote = await world.quote({ total: null });
    expect(await ensureQuoteStripePaymentLink(quote.id, {})).toMatchObject({ success: true });
    expect(await transitionQuoteToSent(quote.id, {})).toEqual({ success: true });
    expect(await row(quote.id)).toMatchObject({ status: "Sent", stripePaymentLinkId: null });
    expect(services.calls("stripe")).toEqual([]);
  });

  it("reports a quote that does not exist", async () => {
    flags.stripe = false;
    const missing = { success: false, error: "Quote not found" };
    expect(await validateQuoteCanBeSent(2_000_000_000)).toEqual(missing);
    expect(await transitionQuoteToSent(2_000_000_000, {})).toEqual(missing);
    expect(await revertQuoteAfterPendingEmailRejection(2_000_000_000, 1, {})).toEqual(missing);
  });
});

describe("a quote email rejected in the approval queue", () => {
  const awaiting = (quoteId: number, sentEmailId: number, previousStatus?: string) =>
    createEvent({
      entityType: "quote",
      entityId: String(quoteId),
      eventType: "quote_email_awaiting_approval",
      eventCategory: "communication",
      title: "Awaiting approval",
      metadata: { sentEmailId, previousStatus },
    });

  it("returns to the status recorded for that email, not for another one", async () => {
    const quote = await world.quote({ status: "Sent", sentAt: new Date(), validUntil: new Date("2099-01-01T00:00:00Z") });
    await awaiting(quote.id, 11, "RFQ");
    await awaiting(quote.id, 12, "Draft");

    expect(await revertQuoteAfterPendingEmailRejection(quote.id, 11, {})).toEqual({ success: true });

    expect(await row(quote.id)).toMatchObject({ status: "RFQ", sentAt: null, validUntil: null });
  });

  it("falls back to the status history, then to Draft", async () => {
    const fromRfq = await world.quote({ status: "RFQ" });
    await updateQuote(fromRfq.id, { status: "Sent" });
    const unknown = await world.quote({ status: "Sent", validUntil: new Date("2099-01-01T00:00:00Z") });

    await revertQuoteAfterPendingEmailRejection(fromRfq.id, 21, {});
    await revertQuoteAfterPendingEmailRejection(unknown.id, 22, {});

    expect((await row(fromRfq.id)).status).toBe("RFQ");
    expect((await row(unknown.id)).status).toBe("Draft");
  });

  it("does not reopen a quote the customer already accepted", async () => {
    const quote = await world.quote({ status: "Accepted" });
    await awaiting(quote.id, 31, "Draft");
    expect(await revertQuoteAfterPendingEmailRejection(quote.id, 31, {})).toEqual({ success: true });
    expect((await row(quote.id)).status).toBe("Accepted");
  });
});
