import { describe, expect, it } from "vitest";

import { normalizeCompanyName, normalizeContactName, normalizePhoneDigits } from "./customer-normalize";

describe("duplicate-customer signals", () => {
  it.each([
    ["ACME, Inc.", "acme inc"],
    ["  Acme   Inc ", "acme inc"],
    ["Acme-Inc", "acme inc"],
    ["Ａｃｍｅ Inc", "acme inc"],
    ["Müller & Söhne", "müller söhne"],
    ["東京製作所", "東京製作所"],
    ["---", null],
    ["", null],
    [null, null],
  ])("company %j reads as %j", (input, expected) => {
    expect(normalizeCompanyName(input)).toBe(expected);
  });

  it("does not merge different companies", () => {
    expect(normalizeCompanyName("A1 Metal")).not.toBe(normalizeCompanyName("A 1 Metal"));
    expect(normalizeCompanyName("Acme Inc")).not.toBe(normalizeCompanyName("Acme LLC"));
  });

  it.each([
    ["+1 (555) 123-4567", "15551234567"],
    ["n/a", null],
    [null, null],
  ])("phone %j reads as %j", (input, expected) => {
    expect(normalizePhoneDigits(input)).toBe(expected);
  });

  it.each([
    ["  Jane \t DOE ", "jane doe"],
    ["O'Hara", "o'hara"],
    [" ", null],
    [null, null],
  ])("contact %j reads as %j", (input, expected) => {
    expect(normalizeContactName(input)).toBe(expected);
  });
});
