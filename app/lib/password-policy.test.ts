import { describe, expect, it } from "vitest";

import { getPasswordPolicyChecks, normalizePassword, validatePasswordPolicy } from "./password-policy";

describe("password policy", () => {
  it.each([
    [11, "Password must be at least 12 characters."],
    [12, null],
    [128, null],
    [129, "Password must be no more than 128 characters."],
  ])("judges a %i character password", (length, message) => {
    const password = "a".repeat(length);
    expect(validatePasswordPolicy(password)).toBe(message);
    expect(getPasswordPolicyChecks(password)).toEqual({
      hasMinimumLength: length >= 12,
      withinMaximumLength: length <= 128,
    });
  });

  it("gives the same password whichever keyboard typed it", () => {
    // Full-width "Ａ", the "ﬁ" ligature, and "e" + combining accent.
    expect(normalizePassword("Ａﬁne-cafe\u0301")).toBe("Afine-caf\u00e9");
  });

  it("keeps spaces and case, which are part of the password", () => {
    expect(normalizePassword(" Correct Horse ")).toBe(" Correct Horse ");
  });
});
