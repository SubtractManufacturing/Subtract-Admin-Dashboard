import { renderToStaticMarkup } from "react-dom/server";
import { it, expect } from "vitest";
import { PartList } from "./PartList";

it("repeats shared specs on every line and marks missing values", () => {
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
  expect(html.match(/Anodize/g)).toHaveLength(2);
  expect(html.match(/Not specified/g)).toHaveLength(2);
  expect(html).not.toContain("SKU 1");
});

it("keeps each drawing accessible when a part has only prints", () => {
  const html = renderToStaticMarkup(
    <PartList
      parts={[
        {
          name: "Bracket",
          quantity: 1,
          material: null,
          tolerance: null,
          finishing: null,
          thumbnailId: null,
          mesh: null,
          files: [
            {
              kind: "drawing",
              id: "drawing-a",
              thumbnailId: "drawing-thumbnail-a",
            },
            { kind: "drawing", id: "drawing-b" },
          ],
        },
      ]}
      base="/files/"
      preview={() => {}}
    />,
  );
  expect(html.match(/<button/g)).toHaveLength(2);
  expect(html).toContain("View drawing 1 for Bracket");
  expect(html).toContain("View drawing 2 for Bracket");
  expect(html).toContain("/files/drawing-thumbnail-a");
  expect(html).not.toContain("/files/drawing-b");
});
