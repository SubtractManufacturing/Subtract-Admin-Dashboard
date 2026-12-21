import "~/test/unlocked-stage";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { cleanupQuoteForConversion, seedQuoteForConversion } from "~/test/seed-quote-for-conversion";
import { db } from "../db";
import { quotes } from "../db/schema";
import { getCustomer, updateCustomer } from "../customers";
import { convertQuoteToOrder, createQuote } from "../quotes";
import { getOrder } from "../orders";
import { initializeTransactionAddresses, loadTransactionAddresses, resolveAddressReview } from "../transaction-addresses.server";
import { applyCheckoutAddressImportForOrder, importCheckoutAddressesQuickFromOrder } from "./checkout-addresses.server";

vi.mock("../organizations/gate.server", () => ({ isUnlocked: async () => true }));
vi.mock("../featureFlags", async (original) => ({
  ...await original<typeof import("../featureFlags")>(),
  isStripePaymentLinksEnabled: async () => true,
}));
const retrieve = vi.hoisted(() => vi.fn());
vi.mock("../stripe.server", () => ({
  getStripeClient: () => ({ checkout: { sessions: {
    list: async () => ({ data: [{ id: "cs_test", created: 123 }] }),
    retrieve,
  } } }),
}));

it("converts a quote, imports checkout, and offers the unconfirmed address on the next Net 30 quote", async () => {
  const seed = await seedQuoteForConversion();
  const { customerId, quoteId } = seed;
  let orderId: number | undefined;
  let nextId: number | undefined;
  try {
    await updateCustomer(customerId, { shippingAddressLine1: "Original", billingAddressLine1: "Office", paymentTerms: "Net 30" });
    await db.update(quotes).set({ stripePaymentLinkId: "plink_test" }).where(eq(quotes.id, quoteId));
    await initializeTransactionAddresses("quote", quoteId);
    retrieve.mockResolvedValue({ collected_information: { shipping_details: { address: { line1: "Warehouse", country: "US" } } } });
    const result = await convertQuoteToOrder(quoteId);
    orderId = result.orderId;
    expect(result.success).toBe(true);
    const order = await getOrder(orderId!);
    expect(order?.shippingSnapshot?.line1).toBe("Warehouse");
    expect(order?.billingSnapshot?.line1).toBe("Office");
    expect((await getCustomer(customerId))?.shippingAddressLine1).toBe("Original");

    const next = await createQuote({ customerAccountId: customerId, status: "Draft" });
    nextId = next!.id;
    const pending = await loadTransactionAddresses("quote", nextId);
    expect(pending?.reviews.map(r => r.role)).toEqual(["shipping"]);
    await resolveAddressReview("quote", nextId, pending!.reviews[0].id, "useLast", customerId);
    expect((await loadTransactionAddresses("quote", nextId))?.shipping?.line1).toBe("Warehouse");

    retrieve.mockResolvedValue({ customer_details: { address: { line1: "Card billing", country: "US" } } });
    const params = { orderId: orderId!, sourceQuoteId: quoteId, customerId };
    expect(await importCheckoutAddressesQuickFromOrder(params)).toMatchObject({ kind: "conflict" });
    expect(await applyCheckoutAddressImportForOrder({ ...params, billingChoice: "checkout" })).toMatchObject({ updated: true });
    const changed = await getOrder(orderId!);
    expect(changed?.billingSnapshot?.line1).toBe("Card billing");
    expect(changed?.shippingSnapshot?.line1).toBe("Warehouse");
    expect((await getCustomer(customerId))?.billingAddressLine1).toBe("Office");
  } finally {
    if (nextId) await db.delete(quotes).where(eq(quotes.id, nextId));
    await cleanupQuoteForConversion(seed, orderId);
  }
});
