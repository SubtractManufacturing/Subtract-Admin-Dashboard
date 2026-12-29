import { describe, expect, it } from "vitest";
import { printedDescription } from "./printed-description";

describe("printedDescription", () => {
  it.each([
    ["between other lines", "Threads / features: 4-40\nTarget price: 12.5\nTolerance detail: H7", "Threads / features: 4-40\nTolerance detail: H7"],
    ["after an edit in the browser, which saves CRLF", "Threads / features: 4-40\r\nTarget price: 12.5\r\nDeburr", "Threads / features: 4-40\nDeburr"],
    ["as the only line", "Target price: 12.5", ""],
  ])("leaves out the target price %s", (_where, description, printed) => {
    expect(printedDescription(description)).toBe(printed);
  });

  it("falls back when nothing is left to print", () => {
    expect(printedDescription("Target price: 12.5", null, " ", "From the drawing")).toBe("From the drawing");
  });

  it("keeps a sentence that only mentions a target price", () => {
    expect(printedDescription("Ask about the target price: see email")).toBe("Ask about the target price: see email");
  });
});
