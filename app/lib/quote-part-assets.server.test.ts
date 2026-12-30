import { describe, expect, it } from "vitest";

import { resolveQuotePartPreviewAssets } from "./quote-part-assets.server";

const placeholder = { cadUrl: " settings/ph.step ", meshUrl: "settings/ph.glb", conversionStatus: "completed" };
const own = { partFileUrl: "quote-parts/1/source/a.step", partMeshUrl: "quote-parts/1/mesh/a.glb" };

describe("which files a quote part previews", () => {
  it("uses the part's own files, and shows the mesh only when conversion is done", () => {
    const part = { ...own, specifications: { usesPlaceholderCad: "true" }, conversionStatus: "completed" };
    expect(resolveQuotePartPreviewAssets(part, placeholder)).toEqual({
      cadKey: own.partFileUrl,
      meshKey: own.partMeshUrl,
      effectiveConversionStatus: "completed",
    });
    for (const conversionStatus of ["pending", "failed", null]) {
      expect(
        resolveQuotePartPreviewAssets({ ...part, conversionStatus }, placeholder).effectiveConversionStatus,
      ).toBe("skipped");
    }
  });

  it("reads a blank file reference as no file", () => {
    const part = { specifications: null, partFileUrl: " ", partMeshUrl: "", conversionStatus: "completed" };
    expect(resolveQuotePartPreviewAssets(part, placeholder)).toMatchObject({ cadKey: null, meshKey: null });
  });

  it("uses the shared placeholder for drawing-only parts, never an old copy", () => {
    const part = { ...own, specifications: { usesPlaceholderCad: true }, conversionStatus: "completed" };
    expect(resolveQuotePartPreviewAssets(part, placeholder)).toEqual({
      cadKey: "settings/ph.step",
      meshKey: "settings/ph.glb",
      effectiveConversionStatus: "completed",
    });
  });

  it.each([
    [{ ...placeholder, meshUrl: null }],
    [{ ...placeholder, cadUrl: "" }],
    [{ ...placeholder, conversionStatus: "in_progress" }],
  ])("does not promise a preview while the placeholder is incomplete: %j", (settings) => {
    const part = { ...own, specifications: { usesPlaceholderCad: true }, conversionStatus: "completed" };
    expect(resolveQuotePartPreviewAssets(part, settings).effectiveConversionStatus).toBe("skipped");
  });
});
