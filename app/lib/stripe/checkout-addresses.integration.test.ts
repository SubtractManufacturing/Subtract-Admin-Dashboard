/**
 * Importing the address a customer typed into Stripe checkout: real Postgres
 * and the real Stripe client against a mocked API, in both cutover stages.
 */
import "~/test/unlocked-stage";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { mockServices } from "~/test/mocks/server";
import { cleanupParts, eventTypesFor, seedParts, type SeededParts } from "~/test/services-parts";

import { getCustomer, updateCustomer, type CustomerInput } from "../customers";
import { db } from "../db";
import { orders, quotes } from "../db/schema";
import {
  applyCheckoutAddressImportForOrder,
  importCheckoutAddressesQuickFromOrder,
  previewCheckoutAddressImportForOrder,
  tryAutoFillBlankCustomerFromQuoteCheckout,
} from "./checkout-addresses.server";

const stage = vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test_services";
  return { unlocked: true, flag: true };
});
vi.mock("../organizations/gate.server", () => ({ isUnlocked: async () => stage.unlocked }));
vi.mock("../featureFlags", async (original) => ({
  ...(await original<typeof import("../featureFlags")>()),
  isStripePaymentLinksEnabled: async () => stage.flag,
}));

const services = mockServices();
const SESSIONS = "https://api.stripe.com/v1/checkout/sessions";
const seeds: SeededParts[] = [];

const OFFICE = {
  billingAddressLine1: "1 Office Rd",
  billingCity: "Salem",
  billingState: "OR",
  billingPostalCode: "97301",
  billingCountry: "US",
};
const DOCK = {
  shippingAddressLine1: "2 Dock St",
  shippingCity: "Salem",
  shippingState: "OR",
  shippingPostalCode: "97302",
  shippingCountry: "US",
};
const address = (line1: string | null, city: string | null = "Portland") => ({
  line1,
  line2: null,
  city,
  state: city && "OR",
  postal_code: "97205",
  country: "US",
});
const paid = { customer_details: { phone: "+1 503 555 0100", address: address("9 Card Ave") } };

/** Stripe has one completed checkout (plus an older one) for the quote's link. */
function checkoutCompleted(session: Record<string, unknown>) {
  const asked: string[] = [];
  services.use(
    http.get(SESSIONS, ({ request }) => {
      asked.push(new URL(request.url).search);
      return HttpResponse.json({
        object: "list",
        has_more: false,
        data: [
          { id: "cs_old", created: 100 },
          { id: "cs_latest", created: 200 },
        ],
      });
    }),
    http.get(`${SESSIONS}/cs_latest`, () => HttpResponse.json({ id: "cs_latest", ...session })),
    http.get(`${SESSIONS}/cs_old`, () =>
      HttpResponse.json({ id: "cs_old", customer_details: { address: address("Old address") } }),
    ),
  );
  return asked;
}

async function convertedOrder(customer: CustomerInput = {}) {
  const seed = await seedParts();
  seeds.push(seed);
  if (Object.keys(customer).length) await updateCustomer(seed.customerId, customer);
  await db.update(quotes).set({ stripePaymentLinkId: `plink_${seed.quoteId}` }).where(eq(quotes.id, seed.quoteId));
  const [order] = await db
    .insert(orders)
    .values({ orderNumber: `ORD-${randomUUID()}`, customerAccountId: seed.customerId, sourceQuoteId: seed.quoteId })
    .returning();
  return { orderId: order.id, sourceQuoteId: seed.quoteId, customerId: seed.customerId };
}
const orderRow = async (id: number) => (await db.select().from(orders).where(eq(orders.id, id)))[0];

beforeEach(() => {
  stage.unlocked = true;
  stage.flag = true;
});
afterAll(async () => {
  for (const { quoteId } of seeds) await db.delete(orders).where(eq(orders.sourceQuoteId, quoteId));
  await cleanupParts(seeds);
});

describe.each([true, false])("when there is nothing to import (unlocked: %s)", (unlocked) => {
  beforeEach(() => void (stage.unlocked = unlocked));

  it("gives the reason", async () => {
    const order = await convertedOrder();
    const reason = async (params: Partial<typeof order> | { customerId: null } | { sourceQuoteId: null } = {}) => {
      const preview = await previewCheckoutAddressImportForOrder({ ...order, ...params });
      return preview.ok ? "ok" : preview.reason;
    };
    expect(await reason({ sourceQuoteId: null })).toBe("no_source_quote");
    expect(await reason({ customerId: null })).toBe("no_customer");
    expect(await reason()).toBe("no_completed_checkout"); // The default mock has no sessions.
    await db.update(quotes).set({ stripePaymentLinkId: null }).where(eq(quotes.id, order.sourceQuoteId));
    expect(await reason()).toBe("no_payment_link");
    stage.flag = false;
    expect(await reason()).toBe("flag_off");
  });

  it("shows Stripe's error and changes nothing when Stripe is down", async () => {
    const order = await convertedOrder(OFFICE);
    services.use(http.get(SESSIONS, () => HttpResponse.json({ error: { message: "Stripe is down" } }, { status: 400 })));
    expect(await importCheckoutAddressesQuickFromOrder(order)).toMatchObject({
      kind: "error",
      reason: "stripe_error",
      message: "Stripe is down",
    });
    await tryAutoFillBlankCustomerFromQuoteCheckout({ ...order, quoteId: order.sourceQuoteId });
    expect(await getCustomer(order.customerId)).toMatchObject({ ...OFFICE, shippingAddressLine1: null });
    expect((await orderRow(order.orderId)).checkoutImportedAt).toBeNull();
  });
});

describe("before the switch to shared accounts is unlocked", () => {
  beforeEach(() => void (stage.unlocked = false));

  it("fills a customer without addresses from the latest checkout, once", async () => {
    const asked = checkoutCompleted(paid);
    const order = await convertedOrder({ phone: null });
    expect(await importCheckoutAddressesQuickFromOrder(order)).toEqual({ kind: "applied" });
    expect(await getCustomer(order.customerId)).toMatchObject({
      billingAddressLine1: "9 Card Ave",
      billingPostalCode: "97205",
      shippingAddressLine1: "9 Card Ave",
      phone: "+1 503 555 0100",
    });
    expect(asked[0]).toContain(`payment_link=plink_${order.sourceQuoteId}`);
    expect(asked[0]).toContain("status=complete");
    expect(await eventTypesFor(order.customerId)).toContain("customer_checkout_addresses_imported");

    expect(await importCheckoutAddressesQuickFromOrder(order)).toMatchObject({ kind: "error", reason: "already_matches" });
  });

  it("fills only the empty side when the other side already matches", async () => {
    checkoutCompleted({
      customer_details: { address: { ...address("1 office rd "), city: "SALEM", postal_code: "97301" } },
      collected_information: { shipping_details: { address: address("7 Warehouse Way") } },
    });
    const order = await convertedOrder(OFFICE);
    expect(await importCheckoutAddressesQuickFromOrder(order)).toEqual({ kind: "applied" });
    expect(await getCustomer(order.customerId)).toMatchObject({ ...OFFICE, shippingAddressLine1: "7 Warehouse Way" });
  });

  it("asks before replacing an address and applies only what was chosen", async () => {
    checkoutCompleted(paid);
    const order = await convertedOrder({ ...OFFICE, ...DOCK, phone: "503-555-9999" });
    const answer = await importCheckoutAddressesQuickFromOrder(order);
    expect(answer).toMatchObject({
      kind: "conflict",
      preview: {
        chooseBilling: true,
        chooseShipping: true,
        choosePhone: true,
        stripeBillingText: "9 Card Ave\nPortland OR 97205",
        onFileBillingText: "1 Office Rd\nSalem OR 97301",
        onFilePhone: "503-555-9999",
      },
    });
    expect((await getCustomer(order.customerId))?.billingAddressLine1).toBe("1 Office Rd");

    for (const missing of ["billingChoice", "shippingChoice", "phoneChoice"] as const) {
      const choices = { billingChoice: "checkout", shippingChoice: "on_file", phoneChoice: "on_file", [missing]: undefined };
      expect(await applyCheckoutAddressImportForOrder({ ...order, ...choices } as never)).toMatchObject({
        ok: false,
        reason: "validation",
      });
    }
    expect((await getCustomer(order.customerId))?.billingAddressLine1).toBe("1 Office Rd");

    expect(
      await applyCheckoutAddressImportForOrder({
        ...order,
        billingChoice: "checkout",
        shippingChoice: "on_file",
        phoneChoice: "checkout",
      }),
    ).toEqual({ ok: true, updated: true });
    expect(await getCustomer(order.customerId)).toMatchObject({
      billingAddressLine1: "9 Card Ave",
      phone: "+1 503 555 0100",
      ...DOCK,
    });
  });

  it("keeping everything on file changes nothing", async () => {
    checkoutCompleted(paid);
    const order = await convertedOrder({ ...OFFICE, ...DOCK, phone: "503-555-9999" });
    expect(
      await applyCheckoutAddressImportForOrder({ ...order, billingChoice: "on_file", shippingChoice: "on_file", phoneChoice: "on_file" }),
    ).toEqual({ ok: true, updated: false });
    expect(await getCustomer(order.customerId)).toMatchObject({ ...OFFICE, ...DOCK, phone: "503-555-9999" });
  });

  it("after conversion it fills blank customers only", async () => {
    checkoutCompleted(paid);
    const blank = await convertedOrder();
    const known = await convertedOrder(OFFICE);
    for (const order of [blank, known]) {
      await tryAutoFillBlankCustomerFromQuoteCheckout({ ...order, quoteId: order.sourceQuoteId });
    }
    expect((await getCustomer(blank.customerId))?.billingAddressLine1).toBe("9 Card Ave");
    expect(await getCustomer(known.customerId)).toMatchObject({ ...OFFICE, shippingAddressLine1: null });
  });
});

describe("after unlock", () => {
  it("writes the address on the order and leaves the customer's own default alone", async () => {
    checkoutCompleted({ collected_information: { shipping_details: { address: address("7 Warehouse Way") } } });
    const order = await convertedOrder({ ...OFFICE, ...DOCK });
    const autoFill = () => tryAutoFillBlankCustomerFromQuoteCheckout({ ...order, quoteId: order.sourceQuoteId });
    await autoFill();
    const first = await orderRow(order.orderId);
    expect(first.shippingSnapshot).toMatchObject({ line1: "7 Warehouse Way" });
    expect(first.billingSnapshot).toMatchObject({ line1: "1 Office Rd" });
    expect(await getCustomer(order.customerId)).toMatchObject(DOCK);

    await autoFill(); // A second run must not import again.
    expect(await orderRow(order.orderId)).toEqual(first);
  });

  it("ignores a card check that only gave a ZIP code", async () => {
    checkoutCompleted({ customer_details: { address: address(null, null) } });
    const order = await convertedOrder();
    expect(await previewCheckoutAddressImportForOrder(order)).toMatchObject({ ok: false, reason: "no_completed_checkout" });
  });

  it.each([
    ["another quote", { quoteId: "1" }],
    ["another customer", { customerAccountId: randomUUID() }],
  ])("never imports a checkout that was paid for %s", async (_name, metadata) => {
    checkoutCompleted({ ...paid, metadata });
    const order = await convertedOrder();
    expect(await previewCheckoutAddressImportForOrder(order)).toMatchObject({ ok: false, reason: "no_completed_checkout" });
    await tryAutoFillBlankCustomerFromQuoteCheckout({ ...order, quoteId: order.sourceQuoteId });
    expect((await orderRow(order.orderId)).checkoutImportedAt).toBeNull();
    expect((await getCustomer(order.customerId))?.billingAddressLine1).toBeNull();
  });

  it("accepts a checkout whose metadata names this quote and customer", async () => {
    const order = await convertedOrder();
    checkoutCompleted({ ...paid, metadata: { quoteId: String(order.sourceQuoteId), customerAccountId: order.customerId } });
    expect(await importCheckoutAddressesQuickFromOrder(order)).toEqual({ kind: "applied" });
    expect((await orderRow(order.orderId)).billingSnapshot).toMatchObject({ line1: "9 Card Ave" });
  });

  it("refuses when the quote now belongs to another customer", async () => {
    checkoutCompleted(paid);
    const order = await convertedOrder();
    const stranger = await convertedOrder();
    expect(
      await previewCheckoutAddressImportForOrder({ ...order, customerId: stranger.customerId }),
    ).toMatchObject({ ok: false, reason: "no_customer", message: "Order and quote customers differ." });
  });

  it.each(["Shipped", "Completed", "Cancelled"] as const)("does not touch a %s order", async (status) => {
    checkoutCompleted(paid);
    const order = await convertedOrder();
    await db.update(orders).set({ status }).where(eq(orders.id, order.orderId));
    expect(await importCheckoutAddressesQuickFromOrder(order)).toMatchObject({ kind: "error", reason: "no_customer" });
    await tryAutoFillBlankCustomerFromQuoteCheckout({ ...order, quoteId: order.sourceQuoteId });
    const after = await orderRow(order.orderId);
    expect(after.billingSnapshot).toBeNull();
    expect((await getCustomer(order.customerId))?.phone ?? null).toBeNull();
  });
});
