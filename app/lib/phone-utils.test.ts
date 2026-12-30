import { describe, expect, it } from "vitest";

import { formatPhoneNumber } from "./phone-utils";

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
  });
});
