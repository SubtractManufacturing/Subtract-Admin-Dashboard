import { describe, expect, it } from "vitest";

import { parseQuoteCreationMetadata } from "./creation-metadata";

describe("reading the intake details stored on a quote", () => {
  const stored = { version: 1, origin: "rfq_intake", contact: { email: "buyer@customer.example" }, receiptNumber: "R-1" };

  it("returns what the importer stored", () => expect(parseQuoteCreationMetadata(stored)).toEqual(stored));

  it.each([
    null,
    "text",
    { ...stored, version: 2 },
    { ...stored, origin: "manual" },
    { ...stored, contact: null },
    { ...stored, contact: { email: 5 } },
  ])("ignores %j, so the page shows no contact instead of crashing", (raw) => {
    expect(parseQuoteCreationMetadata(raw)).toBeNull();
  });
});
