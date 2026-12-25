import { describe, expect, it } from "vitest";

import { formatToleranceValue, initToleranceOnFocus } from "./tolerance";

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
