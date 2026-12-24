import type { VendorJobPart } from "./types";
export const fields = ["material", "finishing", "tolerance"] as const;
export const labels = {
  material: "Material",
  finishing: "Finish",
  tolerance: "Tolerance",
};
type Specs = Pick<VendorJobPart, (typeof fields)[number]>;
export function summarizeSpecs(parts: Specs[]) {
  const shared: Partial<Specs> = {};
  const varying: (keyof Specs)[] = [];
  for (const key of fields) {
    const value = parts[0]?.[key]?.trim();
    if (value && parts.every((p) => p[key]?.trim() === value))
      shared[key] = value;
    else varying.push(key);
  }
  const materials = [
    ...new Set(parts.map((p) => p.material?.trim() || "Material pending")),
  ];
  function summary(key: "finishing" | "tolerance", plural: string) {
    if (shared[key]) return shared[key];
    const values = new Set(parts.map((p) => p[key]?.trim() || null));
    if (values.has(null)) return labels[key] + " pending";
    return values.size > 1 ? values.size + " " + plural : null;
  }
  return {
    shared,
    varying,
    materials,
    finish: summary("finishing", "finishes"),
    tolerance: summary("tolerance", "tolerances"),
  };
}
