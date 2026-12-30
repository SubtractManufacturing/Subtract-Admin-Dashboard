/** Owns the Stripe checkout settings. */
import "~/test/unlocked-stage";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { mockServices } from "~/test/mocks/server";
import { ownDeveloperSettings } from "~/test/services-settings";

import { setDeveloperSetting, STRIPE_SETTINGS } from "./developerSettings";
import { clearEnvCache } from "./env.server";
import { createQuotePaymentLink } from "./stripe.server";

const services = mockServices();
ownDeveloperSettings(Object.values(STRIPE_SETTINGS));

beforeAll(() => {
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_services");
  clearEnvCache();
});
afterAll(() => {
  vi.unstubAllEnvs();
  clearEnvCache();
});
beforeEach(async () => {
  for (const key of Object.values(STRIPE_SETTINGS)) await setDeveloperSetting(key, null);
});

async function linkSent() {
  await createQuotePaymentLink({ quoteId: 1, quoteNumber: "Q-1", totalDollars: "10.00", customerId: null });
  return services.calls("stripe", "paymentLinks.create")[0].body as Record<string, string>;
}

describe("checkout settings on a payment link", () => {
  it("collects everything and takes one payment by default", async () => {
    expect(await linkSent()).toMatchObject({
      billing_address_collection: "required",
      "shipping_address_collection[allowed_countries][0]": "US",
      "phone_number_collection[enabled]": "true",
      "restrictions[completed_sessions][limit]": "1",
    });
  });

  it.each([
    [STRIPE_SETTINGS.COLLECT_BILLING_ADDRESS, /^billing_address/],
    [STRIPE_SETTINGS.COLLECT_SHIPPING_ADDRESS, /^shipping_address/],
    [STRIPE_SETTINGS.REQUIRE_PHONE, /^phone_number/],
    [STRIPE_SETTINGS.LIMIT_PAYMENTS, /^restrictions/],
  ])("turning off %s changes only that", async (key, fields) => {
    await setDeveloperSetting(key, "false");
    const sent = Object.keys(await linkSent());
    expect(sent.filter((name) => fields.test(name))).toEqual([]);
    const optional = /^(billing_address|shipping_address|phone_number|restrictions)/;
    expect(sent.filter((name) => optional.test(name))).toHaveLength(3);
  });

  it.each([
    ["3", "3"],
    ["0", "1"],
    ["many", "1"],
  ])("with a payment limit of %j allows %s", async (saved, limit) => {
    await setDeveloperSetting(STRIPE_SETTINGS.LIMIT_PAYMENTS_COUNT, saved);
    expect((await linkSent())["restrictions[completed_sessions][limit]"]).toBe(limit);
  });
});
