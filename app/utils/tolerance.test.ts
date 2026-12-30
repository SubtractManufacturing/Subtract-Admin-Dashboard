import { describe, expect, it } from "vitest";

import { formatToleranceValue, initToleranceOnFocus, toleranceInInches, toleranceToSave } from "./tolerance";

/** Every keystroke passes the whole field value through the formatter. */
const type = (text: string) => [...text].reduce((value, key) => formatToleranceValue(value + key), initToleranceOnFocus(""));

describe("typing a tolerance", () => {
  it.each([
    ["0.005", "±0.005"],
    ["±0.01", "±0.01"],
    ["+/-0.005", "+/-0.005"],
    ["0.1 mm", "0.1 mm"],
    ["ISO 2768-m", "ISO 2768-m"],
  ])("%s ends up as %s", (typed, stored) => expect(type(typed)).toBe(stored));

  it("shows a single ± again when the field is cleared", () => {
    expect(formatToleranceValue("")).toBe("±");
    expect(formatToleranceValue("±±")).toBe("±");
  });

  it("does not touch an existing value on focus", () => expect(initToleranceOnFocus("±0.02")).toBe("±0.02"));
});

describe("reading a tolerance", () => {
  it.each([
    ["±0.010", 0.01],
    ["+/-0.010", 0.01],
    ['+/- 0.005"', 0.005],
    ["-/+ .01", 0.01],
    ['0.010"', 0.01],
    [".01", 0.01],
    ["0,005", 0.005],
    ["± 0.002 in", 0.002],
    ["0.25mm", 0.01],
    ["±0.13 mm", 0.005],
  ])("%s is %s inches", (text, inches) => expect(toleranceInInches(text)).toBe(inches));

  it.each(["", "±", "0", "standard", "ISO 2768-m", "+0.005/-0.002", "0.005 TIR", "±1/16", "5"])("%j is not guessed at", (text) =>
    expect(toleranceInInches(text)).toBeNull(),
  );
});

it("stores no tolerance when only the ± put there on focus is left", () => {
  expect(toleranceToSave("± ")).toBe("");
  expect(toleranceToSave("±0.01")).toBe("±0.01");
});
