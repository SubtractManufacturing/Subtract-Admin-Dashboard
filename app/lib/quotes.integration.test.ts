import "~/test/unlocked-stage";
/**
 * Integration test: convertQuoteToOrder delivery fields
 *
 * Requires DATABASE_URL with migrations applied. Run via:
 *   DATABASE_URL=postgres://... npm run test:ci
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { businessDaysFrom } from "./business-days";
import { getEnv } from "./env.server";
import { getOrder, updateOrder } from "./orders";
import { convertQuoteToOrder, getQuote, updateQuote } from "./quotes";
import { getEventsByEntity } from "./events";
import type { SeededConversionQuoteIds } from "~/test/seed-quote-for-conversion";
import {
  cleanupQuoteForConversion,
  seedQuoteForConversion,
} from "~/test/seed-quote-for-conversion";

describe("convertQuoteToOrder delivery fields", () => {
  let seeded: SeededConversionQuoteIds;
  let convertedOrderId: number | undefined;

  beforeEach(async () => {
    if (!getEnv("DATABASE_URL")) {
      throw new Error(
        "DATABASE_URL or DATABASE_URL_FILE is not set. Configure a migrated Postgres instance to run integration tests.",
      );
    }
    seeded = await seedQuoteForConversion();
  });

  afterEach(async () => {
    if (seeded) {
      await cleanupQuoteForConversion(seeded, convertedOrderId);
    }
  });

  it("copies lead time range to order delivery fields anchored on placement", async () => {
    const result = await convertQuoteToOrder(seeded.quoteId);
    expect(result.success).toBe(true);
    expect(result.orderId).toBeDefined();

    convertedOrderId = result.orderId;
    const order = await getOrder(result.orderId!);
    expect(order).not.toBeNull();
    expect(order!.deliveryDate).not.toBeNull();
    expect(order!.deliveryDateStart).not.toBeNull();
    expect(order!.leadTimeBusinessDaysMin).toBe(7);
    expect(order!.leadTime).not.toBeNull();
    expect(order!.leadTime).toBe(
      businessDaysFrom(order!.createdAt, order!.deliveryDate!)
    );

    expect(order!.sourceQuoteId).toBe(seeded.quoteId);
    const quote = await getQuote(seeded.quoteId);
    expect(quote?.quoteNumber).toBe(seeded.quoteNumber);
    expect(quote?.convertedToOrderId).toBe(result.orderId);
    expect(order!.ndaRequired).toBe(true);
  });

  it("copies NDA once, then audits independent Quote and Order edits", async () => {
    convertedOrderId = (await convertQuoteToOrder(seeded.quoteId)).orderId;
    expect(convertedOrderId).toBeDefined();
    const actor = { userEmail: "nda-test@example.com" };

    await updateOrder(convertedOrderId!, { ndaRequired: false }, actor);
    await updateQuote(seeded.quoteId, { ndaRequired: false }, actor);
    await updateQuote(seeded.quoteId, { ndaRequired: true }, actor);

    expect((await getOrder(convertedOrderId!))?.ndaRequired).toBe(false);
    expect((await getQuote(seeded.quoteId))?.ndaRequired).toBe(true);

    const quoteEvents = await getEventsByEntity("quote", String(seeded.quoteId), 20);
    const ndaEvent = quoteEvents.find(
      (event) => event.eventType === "quote_nda_required_changed",
    );
    expect(ndaEvent?.metadata).toMatchObject({ oldValue: false, newValue: true });
    expect(ndaEvent?.userEmail).toBe("nda-test@example.com");
  });
});
