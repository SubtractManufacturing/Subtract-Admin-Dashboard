import { describe, expect, it } from "vitest";

import { formatAddress, isAddressComplete, isAddressMeaningfullyEmpty } from "./address-utils";

const full = { line1: "1 Dock Road", line2: "Unit 4", city: "Portland", state: "OR", postalCode: "97201", country: "US" };

describe("formatAddress", () => {
  it.each([
    { name: "a home address without its country", address: full, text: "1 Dock Road\nUnit 4\nPortland OR 97201" },
    { name: "a foreign address with its country", address: { ...full, line2: null, state: null, country: "CA" }, text: "1 Dock Road\nPortland 97201\nCA" },
    { name: "only a street", address: { line1: "1 Dock Road" }, text: "1 Dock Road" },
    { name: "nothing", address: {}, text: "" },
  ])("prints $name", ({ address, text }) => expect(formatAddress(address)).toBe(text));
});

describe("whether an address can be printed on a document", () => {
  it("needs street, city, state and postal code", () => {
    expect(isAddressComplete({ ...full, line2: null, country: null })).toBe(true);
    for (const field of ["line1", "city", "state", "postalCode"]) expect(isAddressComplete({ ...full, [field]: "" })).toBe(false);
  });

  it("counts as empty when only the default country or blanks are stored", () => {
    expect(isAddressMeaningfullyEmpty({ country: "US", line1: "  " })).toBe(true);
    for (const field of ["line1", "line2", "city", "state", "postalCode"]) expect(isAddressMeaningfullyEmpty({ [field]: "x" })).toBe(false);
  });
});
