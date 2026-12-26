import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { formatPhoneNumber, getPhoneDigits, getStorageFormat, isValidPhoneNumber } from "./phone-utils";

describe("US phone numbers", () => {
  it.each([
    ["5551234567", "+1 (555) 123-4567"],
    ["15551234567", "+1 (555) 123-4567"],
    ["+1 (555) 123-4567", "+1 (555) 123-4567"],
    ["555.123.4567", "+1 (555) 123-4567"],
    // While typing:
    ["5", "+1 (5"],
    ["+1 (555", "+1 (555"],
    ["+1 (5551", "+1 (555) 1"],
    ["+1 (555) 1234", "+1 (555) 123-4"],
    ["+1 (555) 123-", "+1 (555) 123"],
    ["+1 (555) 123-456a", "+1 (555) 123-456"],
    ["+1 (", ""],
    ["1", ""],
    ["", ""],
  ])("formats %j as %j", (input, expected) => {
    expect(formatPhoneNumber(input)).toBe(expected);
  });

  it.each([
    ["5551234567", true],
    ["+1 555 123 4567", true],
    ["555123456", false],
    ["55512345678", false],
    ["", false],
  ])("validates %j as %s", (input, expected) => {
    expect(isValidPhoneNumber(input)).toBe(expected);
  });

  it("stores complete numbers with a country code and leaves others as typed", () => {
    expect(getStorageFormat("(555) 123-4567")).toBe("+15551234567");
    expect(getStorageFormat("555-1234")).toBe("555-1234");
    expect(getPhoneDigits("+1 (555) 123-4567")).toBe("5551234567");
  });

  it("round-trips: showing a stored number and saving it again changes nothing", async () => {
    const usNumber = fc.stringMatching(/^[2-9]\d{9}$/);
    await fc.assert(
      fc.property(usNumber, (digits) => {
        const stored = getStorageFormat(digits);
        expect(getStorageFormat(formatPhoneNumber(stored))).toBe(stored);
      }),
    );
  });

  // The profile form runs every stored number through this and saves the result.
  it.each([
    "+44 20 7946 0958",
    "+49 30 1234567",
    "+33 12345678", // ten digits, but not from the US
    "030 1234567", // German number without its country code
    "555-123-4567 x89",
    "+1 (555) 123-4567 ext. 12",
    "555-1234",
    "5551234",
    "ask for Bob",
    "+",
  ])("leaves %j as it is", (stored) => {
    expect(formatPhoneNumber(stored)).toBe(stored);
    expect(getStorageFormat(stored)).toBe(stored);
  });

  it.each([
    ["+44 20 7946 0958", "442079460958"],
    ["555-123-4567 x89", "555123456789"],
  ])("opening and saving a profile keeps every digit of the stored number %j", (stored, digits) => {
    expect(formatPhoneNumber(stored).replace(/\D/g, "")).toContain(digits);
  });
});
