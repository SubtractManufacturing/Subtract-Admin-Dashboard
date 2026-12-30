import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { db } from "./db";
import { attachments, partDrawings, partModels, parts } from "./db/schema";
import {
  archivePart,
  createPart,
  deletePart,
  getPart,
  getPartMeshUrl,
  getParts,
  getPartsByCustomerId,
  getPartWithAttachments,
  hydratePartThumbnail,
  hydratePartThumbnails,
  searchParts,
  updatePart,
} from "./parts";
import { createOrdersFixture } from "~/test/orders-fixture";
import { mockServices } from "~/test/mocks/server";

const fixture = createOrdersFixture("part");
const services = mockServices();
const actor = { userEmail: "ops@staff.example" };
afterEach(() => vi.restoreAllMocks());
afterAll(() => fixture.cleanup());

async function create(input: Parameters<typeof createPart>[0]) {
  const part = await createPart(input, actor);
  fixture.track.partIds.push(part.id);
  return part;
}
const events = async (id: string) => (await fixture.events("part", id)).map((e) => e.eventType);

describe("creating and changing parts", () => {
  it("stores the part under its customer and logs who made it", async () => {
    const customer = await fixture.customer();
    const part = await create({ customerAccountId: customer.id, partName: "Bracket", material: "6061" });
    expect(await getPart(part.id)).toMatchObject({ customerAccountId: customer.id, material: "6061", isArchived: false });
    expect(await fixture.events("part", part.id)).toEqual([
      expect.objectContaining({
        eventType: "part_created",
        userEmail: "ops@staff.example",
        metadata: expect.objectContaining({ partName: "Bracket", customerAccountId: customer.id }),
      }),
    ]);
  });

  it("changes only the submitted fields and logs their names", async () => {
    const part = await fixture.part({ partName: "Old", material: "6061", tolerance: "0.005" });
    const updated = await updatePart(part.id, { partName: "New", material: null });
    expect(updated).toMatchObject({ partName: "New", material: null, tolerance: "0.005" });
    expect((await fixture.events("part", part.id)).at(-1)?.metadata).toMatchObject({
      updatedFields: ["partName", "material"],
      partName: "New",
      material: null,
    });
  });

  it("fails for a missing part and a customer id that does not exist", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(updatePart(randomUUID(), { partName: "x" })).rejects.toThrow(/Failed to update part/);
    await expect(createPart({ partName: "x", customerAccountId: randomUUID() })).rejects.toThrow(
      /Failed to create part/,
    );
    expect(await getPart(randomUUID())).toBeNull();
  });

  it("still saves the part when no conversion service is set up", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const part = await create({ partName: "CAD", partFileUrl: "parts/x/source/a.step" });
    expect(part.partFileUrl).toBe("parts/x/source/a.step");
    expect(services.calls("conversion")).toEqual([]);
  });
});

describe("archive and delete", () => {
  it("hides an archived part from lists, search and its customer, but keeps the record", async () => {
    const customer = await fixture.customer();
    const [kept, gone] = [
      await fixture.part({ customerAccountId: customer.id, partName: `Kept ${fixture.tag}` }),
      await fixture.part({ customerAccountId: customer.id, partName: `Gone ${fixture.tag}` }),
    ];
    await archivePart(gone.id, actor);

    expect((await getPartsByCustomerId(customer.id)).map((p) => p.id)).toEqual([kept.id]);
    const listed = (await getParts()).map((p) => p.id);
    expect([listed.includes(kept.id), listed.includes(gone.id)]).toEqual([true, false]);
    expect((await searchParts(`gone ${fixture.tag}`)).map((p) => p.id)).toEqual([]);
    expect((await getPart(gone.id))?.isArchived).toBe(true);
    expect(await events(gone.id)).toEqual(["part_archived"]);
  });

  it("deletes an unused part once, and refuses while an order line uses it", async () => {
    const free = await fixture.part();
    await deletePart(free.id);
    await deletePart(free.id);
    expect(await getPart(free.id)).toBeNull();
    expect(await events(free.id)).toEqual(["part_deleted"]);

    const used = await fixture.part();
    const order = await fixture.order();
    await fixture.line(order.id, { partId: used.id });
    await expect(deletePart(used.id)).rejects.toThrow(/Failed to delete part/);
    expect(await getPart(used.id)).not.toBeNull();
    expect(await events(used.id)).toEqual([]);
  });
});

describe("search", () => {
  it("matches name, material or notes in any case", async () => {
    const mark = fixture.next().toUpperCase();
    const byName = await fixture.part({ partName: `Arm ${mark}` });
    const byMaterial = await fixture.part({ material: `Ti ${mark}` });
    const byNotes = await fixture.part({ notes: `see ${mark}` });
    const found = (await searchParts(mark.toLowerCase())).map((p) => p.id).sort();
    expect(found).toEqual([byName.id, byMaterial.id, byNotes.id].sort());
  });
});

describe("files of a part", () => {
  it("lists its models and drawings only", async () => {
    const part = await fixture.part();
    const other = await fixture.part();
    const [model, drawing, foreign] = [
      await fixture.attachment({ fileName: "a.step" }),
      await fixture.attachment({ fileName: "a.pdf" }),
      await fixture.attachment({ fileName: "b.pdf" }),
    ];
    await db.insert(partModels).values({ partId: part.id, attachmentId: model.id });
    await db.insert(partDrawings).values([
      { partId: part.id, attachmentId: drawing.id },
      { partId: other.id, attachmentId: foreign.id },
    ]);
    const result = await getPartWithAttachments(part.id);
    expect(result?.models.map((m) => m.attachment.fileName)).toEqual(["a.step"]);
    expect(result?.drawings.map((d) => d.attachment.fileName)).toEqual(["a.pdf"]);
    expect(await getPartWithAttachments(randomUUID())).toBeNull();
    await db.delete(partModels).where(eq(partModels.partId, part.id));
    await db.delete(attachments).where(eq(attachments.id, model.id));
  });

  it.each([
    ["a storage key", "parts/p1/mesh/part.glb"],
    ["a Supabase storage URL", "https://x.supabase.co/storage/v1/s3/testing-bucket/parts/p1/mesh/part.glb"],
    ["a full URL", "https://cdn.example/bucket/parts/p1/mesh/part.glb"],
    ["a URL without a mesh folder", "https://cdn.example/bucket/parts/p1/part.glb"],
  ])("signs the mesh stored as %s", async (_name, partMeshUrl) => {
    const part = await fixture.part({ partMeshUrl });
    const result = await getPartMeshUrl(part.id);
    const url = new URL((result as { url: string }).url);
    expect(url.pathname).toMatch(/^\/rfq-contract\/parts\/p1\/(mesh\/)?part\.glb$/);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
  });

  it("explains why a mesh cannot be opened", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const meshless = await fixture.part();
    const strange = await fixture.part({ partMeshUrl: "https://cdn.example/other.glb" });
    const broken = await fixture.part({ partMeshUrl: "https://x.supabase.co/storage/v1/object/x.glb" });
    expect(await getPartMeshUrl(randomUUID())).toEqual({ error: "Part not found" });
    expect(await getPartMeshUrl(meshless.id)).toEqual({ error: "Part has no mesh file" });
    expect(await getPartMeshUrl(strange.id)).toEqual({ error: "Cannot extract key from mesh URL" });
    expect(await getPartMeshUrl(broken.id)).toEqual({ error: "Invalid mesh URL format" });
  });

  it("signs stored thumbnail keys and leaves full URLs and blanks alone", async () => {
    const stored = await fixture.part({ thumbnailUrl: "parts/t/thumb.png" });
    const external = await fixture.part({ thumbnailUrl: "https://cdn.example/t.png" });
    const none = await fixture.part();
    const [a, b, c] = await hydratePartThumbnails([stored, external, none]);
    expect(new URL(a.thumbnailUrl!).searchParams.has("X-Amz-Signature")).toBe(true);
    expect(b.thumbnailUrl).toBe("https://cdn.example/t.png");
    expect(c.thumbnailUrl).toBeNull();
    const [again] = await db.select().from(parts).where(eq(parts.id, stored.id));
    expect((await hydratePartThumbnail(again)).thumbnailUrl).toContain("/parts/t/thumb.png?");
  });
});

describe("mesh conversion after an upload", () => {
  async function withConversion(run: (lib: typeof import("./parts")) => Promise<void>) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("CONVERSION_API_URL", "http://conversion.test");
    vi.resetModules();
    try {
      await run(await import("./parts"));
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  }

  it("keeps the part when the conversion service is down, and does not try non-CAD files", async () => {
    services.use(http.post("http://conversion.test/convert", () => HttpResponse.json({}, { status: 503 })));
    await withConversion(async (lib) => {
      const stl = await lib.createPart({ partName: "mesh", partFileUrl: "parts/x/a.stl" });
      const step = await lib.createPart({ partName: "cad", partFileUrl: "parts/missing/a.step" });
      fixture.track.partIds.push(stl.id, step.id);
      await vi.waitFor(async () => expect((await getPart(step.id))?.meshConversionStatus).toBe("failed"), 10_000);
      expect((await getPart(stl.id))?.meshConversionStatus).toBe("pending");
    });
  }, 20_000);
});
