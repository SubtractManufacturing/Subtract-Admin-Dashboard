import { expect, it } from "vitest";
import { differencePage } from "./difference-page";
import type { Difference } from "./differences";

it("exposes every Check result and filters across all pages before slicing", () => {
  const rows = Array.from(
    { length: 1266 },
    (_, legacyId): Difference => ({
      area: legacyId < 965 ? "missing" : "link",
      legacyId,
      legacyType: "customer",
      name: null,
      href: null,
      detail: "Different",
      fixable: true,
    }),
  );
  for (const area of ["all", "link"] as const) {
    const { pages } = differencePage(rows, area, 1);
    const visible = Array.from(
      { length: pages },
      (_, i) => differencePage(rows, area, i + 1).rows,
    ).flat();
    expect(visible).toEqual(area === "all" ? rows : rows.slice(965));
  }
  expect(differencePage(rows, "link", 13)).toMatchObject({
    page: 4,
    rows: [rows[1265]],
  });
  expect(differencePage([], "all", 3)).toEqual({ page: 1, pages: 1, rows: [] });
});
