import { renderToStaticMarkup } from "react-dom/server";
import { it, expect } from "vitest";
import { PartList } from "./PartList";

it("shows only varying specs on numbered lines and marks missing values", () => {
  const part = {
    name: "Block",
    quantity: 2,
    material: "6061",
    tolerance: null,
    finishing: "Anodize",
    files: [],
    mesh: null,
    thumbnailId: null,
  };
  const html = renderToStaticMarkup(
    <PartList
      parts={[part, { ...part, material: "303" }]}
      base="/"
      preview={() => {}}
    />,
  );
  expect(html).toContain("6061");
  expect(html).toContain("303");
  expect(html).not.toContain("Anodize");
  expect(html).toContain("Not specified");
  expect(html).not.toContain("SKU 1");
});
