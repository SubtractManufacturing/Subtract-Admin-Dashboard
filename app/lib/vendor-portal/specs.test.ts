import { expect, it } from "vitest";
import { summarizeSpecs } from "./specs";
const part = { material: "6061", finishing: "Anodize", tolerance: "±0.1 mm" };
it("distinguishes shared specs from differences on one or many SKUs", () => {
  expect(summarizeSpecs([part]).shared).toEqual(part);
  const mixed = summarizeSpecs([
    part,
    { ...part, material: "303", finishing: "Passivate" },
    part,
  ]);
  expect(mixed).toEqual({
    shared: { tolerance: part.tolerance },
    varying: ["material", "finishing"],
    materials: ["6061", "303"],
    finish: "2 finishes",
    tolerance: part.tolerance,
  });
});
it("never reports missing or blank specs as shared", () => {
  expect(
    summarizeSpecs([part, { material: null, finishing: " ", tolerance: null }])
      .shared,
  ).toEqual({});
  expect(
    summarizeSpecs([
      { ...part, tolerance: null },
      { ...part, tolerance: null },
    ]).varying,
  ).toEqual(["tolerance"]);
  expect(summarizeSpecs([part, { ...part, tolerance: null }]).tolerance).toBe(
    "Tolerance pending",
  );
  expect(summarizeSpecs([]).shared).toEqual({});
});
