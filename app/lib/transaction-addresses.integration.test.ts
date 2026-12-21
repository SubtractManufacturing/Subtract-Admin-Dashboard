import "~/test/unlocked-stage";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import {
  createTestCustomer,
  deleteTestOrganizations,
} from "~/test/seed-organizations";
import { db } from "./db";
import { orders, quotes } from "./db/schema";
import {
  initializeTransactionAddresses as init,
  importOrderAddresses as checkout,
  loadTransactionAddresses as load,
  resolveAddressReview as resolve,
  saveTransactionAddress as save,
} from "./transaction-addresses.server";

vi.mock("~/lib/organizations/gate.server", () => ({
  isUnlocked: async () => true,
}));
it("keeps checkout changes local, surfaces them on Net 30, and preserves snapshots through promotion", async () => {
  const customer = await createTestCustomer({
    name: randomUUID(),
    shippingAddressLine1: "1 Original",
    billingAddressLine1: "2 Billing",
  });
  const account = customer.id;
  const newAddress = {
    line1: "3 New",
    line2: null,
    city: null,
    state: null,
    country: "US",
    postalCode: null,
  };
  try {
    const createQuote = () =>
      db
        .insert(quotes)
        .values({ customerAccountId: account, quoteNumber: randomUUID() })
        .returning();
    const [quote] = await createQuote();
    await init("quote", quote.id);
    const [order] = await db
      .insert(orders)
      .values({
        customerAccountId: account,
        sourceQuoteId: quote.id,
        orderNumber: randomUUID(),
      })
      .returning();
    await init("order", order.id, db, quote.id);
    expect(
      await checkout(order.id, { shipping: newAddress, billing: { ...newAddress, line1: null, postalCode: "97035" } }, account, quote.id),
    ).toBe(true);
    expect(
      await checkout(order.id, { shipping: newAddress }, account, quote.id),
    ).toBe(false);
    expect((await load("order", order.id))?.billing?.line1).toBe("2 Billing");
    const [next] = await createQuote();
    await init("quote", next.id);
    const prior = await load("quote", next.id);
    expect(prior?.shipping?.line1).toBe("1 Original");
    expect(prior?.billing?.line1).toBe("2 Billing");
    expect(
      prior?.addresses.filter((a) => a.line1 === newAddress.line1),
    ).toHaveLength(1);
    expect(
      prior?.addresses.find((a) => a.line1 === newAddress.line1)?.lastUsedAt,
    ).toBeTruthy();
    const review = prior!.reviews[0].id;
    await resolve("quote", next.id, review, "useLast", account);
    expect((await load("quote", next.id))?.shipping).toEqual(newAddress);
    expect((await load("quote", next.id))?.reviews).toEqual([]);
    await resolve("order", order.id, review, "makeDefault", account);
    const original = await load("quote", quote.id);
    expect(original?.shipping?.line1).toBe("1 Original");
    expect(original?.addresses.find((a) => a.isDefaultShipping)?.line1).toBe(
      "3 New",
    );
    await expect(
      save("quote", quote.id, "billing", newAddress, randomUUID()),
    ).rejects.toThrow("Customer changed");
    await save(
      "quote",
      quote.id,
      "shipping",
      { ...newAddress, line1: "One off" },
      account,
    );
    expect(
      (await load("quote", quote.id))?.addresses.some(
        (a) => a.line1 === "One off",
      ),
    ).toBe(false);
    await db
      .update(orders)
      .set({ status: "Shipped" })
      .where(eq(orders.id, order.id));
    await expect(
      save("order", order.id, "billing", newAddress, account),
    ).rejects.toThrow("locked");
  } finally {
    await db.delete(orders).where(eq(orders.customerAccountId, account));
    await db.delete(quotes).where(eq(quotes.customerAccountId, account));
    await deleteTestOrganizations([customer.organizationId]);
  }
});
