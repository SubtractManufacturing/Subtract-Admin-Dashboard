import "~/test/unlocked-stage";
import * as fc from "fast-check";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mockServices } from "~/test/mocks/server";

import { clearEnvCache } from "./env.server";
import {
  createQuotePaymentLink,
  deactivateQuotePaymentLink,
  isStripeConfigured,
  paymentLinkMatchesTotal,
} from "./stripe.server";

const services = mockServices();
const LINKS = "https://api.stripe.com/v1/payment_links";
const quote = { quoteId: 41, quoteNumber: "Q-2041", totalDollars: "1249.95", customerId: null };

const configure = (key: string) => {
  vi.stubEnv("STRIPE_SECRET_KEY", key);
  clearEnvCache();
};
beforeEach(() => configure("sk_test_services"));
afterEach(() => {
  vi.unstubAllEnvs();
  clearEnvCache();
});

const sentToStripe = () => services.calls("stripe", "paymentLinks.create").map((call) => call.body as Record<string, string>);

describe("createQuotePaymentLink", () => {
  it("asks for the quote total once, in US cents, labelled with the quote", async () => {
    const link = await createQuotePaymentLink({ ...quote, customerId: "9d0c5b1e-0000-4000-8000-000000000001" });
    expect(link.url).toBe(`https://buy.stripe.com/${link.id}`);
    expect(sentToStripe()).toHaveLength(1);
    expect(sentToStripe()[0]).toMatchObject({
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": "124995",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][product_data][name]": "Q-2041",
      "automatic_tax[enabled]": "false",
      "metadata[quoteId]": "41",
      "metadata[quoteNumber]": "Q-2041",
      "metadata[customerAccountId]": "9d0c5b1e-0000-4000-8000-000000000001",
    });
  });

  it("leaves the customer out of the metadata when the quote has none", async () => {
    await createQuotePaymentLink(quote);
    expect(Object.keys(sentToStripe()[0]).filter((key) => /customerA|customerI/.test(key))).toEqual([]);
  });

  // Each of these is off by one cent if the product is truncated instead of rounded.
  it.each([
    ["0.01", "1"],
    ["0.29", "29"],
    ["1.15", "115"],
    ["19.99", "1999"],
    ["1025.12", "102512"],
    ["4.35", "435"],
    ["8.2", "820"],
    ["99999999.99", "9999999999"],
  ])("charges $%s as %s cents", async (totalDollars, cents) => {
    await createQuotePaymentLink({ ...quote, totalDollars });
    expect(sentToStripe()[0]["line_items[0][price_data][unit_amount]"]).toBe(cents);
  });

  it("charges every two-decimal total to the cent, and recognises its own link", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 9_999_999_999 }), async (cents) => {
        const digits = String(cents).padStart(3, "0");
        const totalDollars = `${digits.slice(0, -2)}.${digits.slice(-2)}`;
        const link = await createQuotePaymentLink({ ...quote, totalDollars });
        expect(sentToStripe().at(-1)!["line_items[0][price_data][unit_amount]"]).toBe(String(cents));
        expect(await paymentLinkMatchesTotal(link.id, totalDollars)).toBe(true);
      }),
      { numRuns: 25 },
    );
  });

  it.each(["0.00", "-25.00", "0.004"])("never creates a link for a total of $%s", async (totalDollars) => {
    await expect(createQuotePaymentLink({ ...quote, totalDollars })).rejects.toThrow("greater than $0");
    expect(sentToStripe()).toHaveLength(0);
  });

  it.each(["", "abc", "Infinity", "1,200.00", null as unknown as string])("refuses a missing or unreadable total (%j) and says why", async (totalDollars) => {
    await expect(createQuotePaymentLink({ ...quote, totalDollars })).rejects.toThrow("no valid total");
    expect(sentToStripe()).toHaveLength(0);
  });

  it("passes on Stripe's reason when it refuses", async () => {
    services.use(http.post(LINKS, () =>
      HttpResponse.json({ error: { type: "invalid_request_error", message: "Amount too large" } }, { status: 400 }),
    ));
    await expect(createQuotePaymentLink(quote)).rejects.toThrow("Amount too large");
  });

  it("retries a dropped connection with the same idempotency key, so only one link can exist", async () => {
    const keys: Array<string | null> = [];
    services.use(http.post(LINKS, ({ request }) => {
      keys.push(request.headers.get("idempotency-key"));
      return keys.length === 1
        ? HttpResponse.error()
        : HttpResponse.json({ id: "plink_1", url: "https://buy.stripe.com/plink_1" });
    }));
    expect(await createQuotePaymentLink(quote)).toEqual({ id: "plink_1", url: "https://buy.stripe.com/plink_1" });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });
});

describe("existing links", () => {
  it("notices a one cent difference", async () => {
    const { id } = await createQuotePaymentLink({ ...quote, totalDollars: "100.00" });
    expect(await paymentLinkMatchesTotal(id, "100.00")).toBe(true);
    expect(await paymentLinkMatchesTotal(id, "100.01")).toBe(false);
  });

  it("switches off the link it was given", async () => {
    const { id } = await createQuotePaymentLink(quote);
    await deactivateQuotePaymentLink(id);
    const [call] = services.calls("stripe", "paymentLinks.update");
    expect(call.url).toBe(`${LINKS}/${id}`);
    expect(call.body).toEqual({ active: "false" });
  });

  it("reports an error rather than pretending a link was switched off", async () => {
    services.use(http.post(`${LINKS}/:id`, () =>
      HttpResponse.json({ error: { message: "No such payment link" } }, { status: 404 }),
    ));
    await expect(deactivateQuotePaymentLink("plink_gone")).rejects.toThrow("No such payment link");
  });
});

describe("without a Stripe key", () => {
  it("refuses to create or switch off links and calls nobody", async () => {
    configure("");
    expect(isStripeConfigured()).toBe(false);
    await expect(createQuotePaymentLink(quote)).rejects.toThrow("Stripe is not configured");
    await expect(deactivateQuotePaymentLink("plink_1")).rejects.toThrow("Stripe is not configured");
    expect(await paymentLinkMatchesTotal("plink_1", "1.00")).toBe(false);
    expect(services.calls("stripe")).toHaveLength(0);
  });
});
