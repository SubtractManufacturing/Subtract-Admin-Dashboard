/** Owns the placeholder part settings. */
import "~/test/unlocked-stage";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { cadState, cleanupParts, seedParts, type SeededParts } from "~/test/services-parts";
import { ensureTestBucket } from "~/test/services-s3";
import { ownDeveloperSettings } from "~/test/services-settings";

import { db } from "./db";
import { quoteParts } from "./db/schema";
import { DEV_SETTINGS, setPlaceholderPartUrls } from "./developerSettings";
import { ensureDrawingOnlyQuotePartAssets } from "./quote-part-assets.server";
import { getQuotePartConversionStatus } from "./quote-part-mesh-converter.server";
import { downloadFile, getFileInfo } from "./s3.server";

const seeds: SeededParts[] = [];
let id: string;

ownDeveloperSettings([
  DEV_SETTINGS.PLACEHOLDER_PART_CAD_URL,
  DEV_SETTINGS.PLACEHOLDER_PART_MESH_URL,
  DEV_SETTINGS.PLACEHOLDER_PART_CONVERSION_STATUS,
]);
beforeAll(ensureTestBucket);
beforeEach(async () => {
  await setPlaceholderPartUrls({ cadUrl: "settings/ph.step", meshUrl: "settings/ph.glb", conversionStatus: "completed" });
  const seed = await seedParts();
  seeds.push(seed);
  id = seed.quotePartId;
});
afterAll(() => cleanupParts(seeds));

const ONE_PAGE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\ntrailer << /Root 1 0 R /Size 4 >>\n%%EOF",
);

describe("a quote part made from a drawing only", () => {
  it("previews the placeholder without copying it, and keeps the other specifications", async () => {
    await db.update(quoteParts).set({ specifications: { threads: "M6" } }).where(eq(quoteParts.id, id));
    await ensureDrawingOnlyQuotePartAssets(id);

    expect(await cadState("quote_part", id)).toMatchObject({ status: "completed", cad: null, mesh: null, thumbnail: null });
    const [row] = await db.select().from(quoteParts).where(eq(quoteParts.id, id));
    expect(row.specifications).toEqual({ threads: "M6", usesPlaceholderCad: true, primarySource: "drawing_only" });
    expect(await getQuotePartConversionStatus(id)).toMatchObject({
      part: { hasModelFile: true, hasMeshFile: true, meshUrl: "settings/ph.glb" },
    });
  });

  it("does not wait for a conversion when no placeholder is set up", async () => {
    await setPlaceholderPartUrls({ meshUrl: null });
    await ensureDrawingOnlyQuotePartAssets(id);
    expect((await cadState("quote_part", id)).status).toBe("skipped");
    expect((await getQuotePartConversionStatus(id))?.part.hasMeshFile).toBe(false);
  });

  it("makes a thumbnail from the first page of a PDF drawing", async () => {
    await ensureDrawingOnlyQuotePartAssets(id, { primaryDrawingBuffer: ONE_PAGE_PDF, primaryDrawingFileName: "Rev B.PDF" });
    const { thumbnail } = await cadState("quote_part", id);
    expect(thumbnail).toMatch(new RegExp(`^quote-parts/${id}/thumbnails/\\d+-primary\\.png$`));
    expect(await sharp(await downloadFile(thumbnail!)).metadata()).toMatchObject({ format: "png", height: 200 });
  });

  it("uses a photo as its own thumbnail, with a safe name", async () => {
    const photo = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).jpeg().toBuffer();
    await ensureDrawingOnlyQuotePartAssets(id, { primaryDrawingBuffer: photo, primaryDrawingFileName: "../../shop photo#1.jpg" });
    const { thumbnail } = await cadState("quote_part", id);
    expect(thumbnail).toMatch(new RegExp(`^quote-parts/${id}/thumbnails/\\d+-primary-\\.\\.\\.\\.shop-photo1\\.jpg$`));
    expect((await getFileInfo(thumbnail!)).contentType).toBe("image/jpeg");
  });

  it.each([
    ["a damaged PDF", "broken.pdf"],
    ["a format without a preview", "part.dxf"],
  ])("still creates the part for %s", async (_name, primaryDrawingFileName) => {
    await ensureDrawingOnlyQuotePartAssets(id, { primaryDrawingBuffer: Buffer.alloc(0), primaryDrawingFileName });
    expect(await cadState("quote_part", id)).toMatchObject({ status: "completed", thumbnail: null });
  });
});
