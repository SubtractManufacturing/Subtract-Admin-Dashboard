import { expect, it } from "vitest";
import { resolveZoom, type Sheet } from "./drawing-zoom";

const a4 = { width: 794, height: 1123, readable: 1.25 };
const landscape = { width: 1123, height: 794, readable: 1.25 };
const desktop = { width: 1800, height: 800 };
const phone = { width: 375, height: 600 };

it.each<[string, Sheet, typeof desktop, string | number, number]>([
  ["a portrait print above fit on desktop", a4, desktop, 1.25, 1.25],
  ["a landscape print whole", landscape, desktop, "sheet", 768 / 794],
  ["a phone print at full width", a4, phone, "sheet", 343 / 794],
  [
    "a large portrait print at full width",
    { width: 2245, height: 3179, readable: 1.25 },
    desktop,
    "width",
    1768 / 2245,
  ],
  [
    "a landscape print at full width on a phone held sideways",
    landscape,
    { width: 568, height: 75 },
    "width",
    536 / 1123,
  ],
  [
    "it the same way once expanded",
    landscape,
    { width: 844, height: 277 },
    "width",
    812 / 1123,
  ],
  [
    "a small landscape scan no larger than its readable scale",
    { width: 400, height: 300, readable: 1 },
    { width: 844, height: 170 },
    1,
    1,
  ],
  [
    "a landscape print whole on a small upright phone",
    landscape,
    { width: 320, height: 207 },
    "sheet",
    175 / 794,
  ],
  [
    "a landscape print whole in a short desktop window",
    landscape,
    { width: 1126, height: 460 },
    "sheet",
    428 / 794,
  ],
])("opens %s", (_, sheet, area, mode, scale) => {
  const zoom = resolveZoom("auto", sheet, area);
  expect(zoom.mode).toBe(mode);
  expect(zoom.scale).toBeCloseTo(scale);
});

it("keeps the whole sheet available on a short screen", () => {
  const zoom = resolveZoom("sheet", landscape, { width: 568, height: 75 });
  expect(zoom.mode).toBe("sheet");
  expect(zoom.scale).toBeCloseTo(43 / 794);
});

it("limits zoom between the whole sheet and 800%", () => {
  expect(resolveZoom(0.01, a4, desktop).scale).toBeCloseTo(768 / 1123);
  expect(resolveZoom(50, a4, desktop).scale).toBe(8);
  expect(resolveZoom(1, a4, { width: 0, height: 0 }).scale).toBeGreaterThan(0);
});
