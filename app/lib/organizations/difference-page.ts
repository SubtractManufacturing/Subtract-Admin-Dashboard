import type { Difference, DifferenceArea } from "./differences";

export function differencePage(
  differences: Difference[],
  area: DifferenceArea | "all",
  requested: number,
) {
  const matches =
    area === "all" ? differences : differences.filter((d) => d.area === area);
  const size = 100;
  const pages = Math.max(1, Math.ceil(matches.length / size));
  const page = Math.min(pages, Math.max(1, requested));
  const start = (page - 1) * size;
  return { page, pages, rows: matches.slice(start, start + size) };
}
