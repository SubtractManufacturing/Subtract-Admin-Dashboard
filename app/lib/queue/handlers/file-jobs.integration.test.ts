import "~/test/unlocked-stage";
/**
 * The two jobs that derive files for the shop: CAD previews and drawing
 * thumbnails, with real storage and a mocked conversion service.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import * as mupdf from "mupdf";
import { http, HttpResponse } from "msw";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { attachments, eventLogs, parts, quoteParts } from "~/lib/db/schema";
import { downloadFile, extractS3Key, uploadFile } from "~/lib/s3.server";
import { emailEntities } from "~/test/email-fixtures";
import { CONVERSION_TEST_URL } from "~/test/mocks/handlers";
import { mockServices } from "~/test/mocks/server";
import { handleCadConversion } from "./cad-conversion";
import { handleDrawingThumbnail } from "./drawing-thumbnail";

vi.hoisted(() => {
  process.env.CONVERSION_API_URL = "http://conversion.test";
  process.env.CONVERSION_POLLING_INTERVAL = "1";
});

const services = mockServices();
const seed = emailEntities();
const quotePartIds: string[] = [];
const partIds: string[] = [];

afterAll(async () => {
  const ids = [...quotePartIds, ...partIds];
  if (ids.length > 0) await db.delete(eventLogs).where(inArray(eventLogs.entityId, ids));
  if (quotePartIds.length > 0) await db.delete(quoteParts).where(inArray(quoteParts.id, quotePartIds));
  if (partIds.length > 0) await db.delete(parts).where(inArray(parts.id, partIds));
});

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const jobOf = <T>(data: T) => ({ id: randomUUID(), name: "test", data }) as never;

describe("CAD conversion", () => {
  async function quotePart(partFileUrl: string | null | undefined = undefined) {
    const quote = await seed.quote();
    const id = randomUUID();
    const key = `quote-parts/${id}/source/bracket.step`;
    if (partFileUrl === undefined) {
      await uploadFile({ key, buffer: Buffer.from("ISO-10303-21;"), contentType: "application/step", fileName: "bracket.step" });
    }
    await db.insert(quoteParts).values({
      id,
      quoteId: quote.id,
      partNumber: "P1",
      partName: "Bracket",
      partFileUrl: partFileUrl === undefined ? key : partFileUrl,
    });
    quotePartIds.push(id);
    return id;
  }
  const reload = async (id: string) => (await db.select().from(quoteParts).where(eq(quoteParts.id, id)))[0];
  const completedEvents = (id: string) =>
    db.select().from(eventLogs).where(and(eq(eventLogs.entityId, id), eq(eventLogs.eventType, "mesh_conversion_completed")));
  const convert = (entityId: string, entityType = "quote_part") => handleCadConversion([jobOf({ entityType, entityId })]);

  it("stores a viewable mesh for a quote part and notes it in the history", async () => {
    const id = await quotePart();
    await convert(id);
    const part = await reload(id);
    expect(part).toMatchObject({ conversionStatus: "completed", meshConversionError: null });
    expect(part.partMeshUrl).toContain(`quote-parts/${id}/mesh/`);
    expect((await downloadFile(extractS3Key(part.partMeshUrl!))).toString()).toBe("glTF-test-mesh");
    expect(await completedEvents(id)).toMatchObject([{ entityType: "quote_part" }]);
  });

  it("does the same for a customer part", async () => {
    const id = randomUUID();
    const key = `parts/${id}/source/arm.step`;
    await uploadFile({ key, buffer: Buffer.from("ISO"), contentType: "application/step", fileName: "arm.step" });
    await db.insert(parts).values({ id, partName: "Arm", partFileUrl: key });
    partIds.push(id);
    await convert(id, "part");
    const [part] = await db.select().from(parts).where(eq(parts.id, id));
    expect(part).toMatchObject({ meshConversionStatus: "completed" });
    expect(await completedEvents(id)).toHaveLength(1);
  });

  it("fails the job while the service is broken, says why on the part, and recovers on the retry", async () => {
    const id = await quotePart();
    services.use(
      http.get(`${CONVERSION_TEST_URL}/status/:id`, ({ params }) =>
        HttpResponse.json({ job_id: params.id, status: "failed", error: "Unreadable solid" }),
        { once: true },
      ),
    );
    await expect(convert(id)).rejects.toThrow("Unreadable solid");
    expect(await reload(id)).toMatchObject({ conversionStatus: "failed", meshConversionError: "Unreadable solid", partMeshUrl: null });
    expect(await completedEvents(id)).toEqual([]);

    await convert(id);
    expect(await reload(id)).toMatchObject({ conversionStatus: "completed", meshConversionError: null });
    expect(await completedEvents(id)).toHaveLength(1);
  });

  it.each([
    ["has no CAD file", async () => quotePart(null), /No CAD file found/],
    ["no longer exists", async () => randomUUID(), /No CAD file found/],
    ["is already a mesh", async () => quotePart("quote-parts/x/source/model.stl"), /not a BREP format/],
    ["lost its file in storage", async () => quotePart(`quote-parts/${randomUUID()}/source/gone.step`), /.+/],
  ])("reports a part that %s without calling the service", async (_case, arrange, message) => {
    const id = await arrange();
    await expect(convert(id)).rejects.toThrow(message);
    expect(services.calls("conversion")).toEqual([]);
    expect(await completedEvents(id)).toEqual([]);
  });
});

describe("drawing thumbnails", () => {
  const reload = async (id: string) => (await db.select().from(attachments).where(eq(attachments.id, id)))[0];
  const run = (...ids: string[]) => handleDrawingThumbnail(ids.map((attachmentId) => jobOf({ attachmentId })));

  async function drawing(body: Buffer, input: Partial<typeof attachments.$inferInsert>) {
    const file = await seed.file({ s3Key: `test-drawings/${randomUUID()}`, ...input });
    await uploadFile({ key: file.s3Key, buffer: body, contentType: file.contentType, fileName: file.fileName });
    return file;
  }

  function onePagePdf(width: number, height: number): Buffer {
    const pdf = new mupdf.PDFDocument();
    pdf.insertPage(-1, pdf.addPage([0, 0, width, height], 0, pdf.newDictionary(), ""));
    return Buffer.from(pdf.saveToBuffer().asUint8Array());
  }

  it("renders the first page of a PDF into a picture that fits the list", async () => {
    const file = await drawing(onePagePdf(800, 400), { fileName: "plan.pdf" });
    await run(file.id);
    const key = (await reload(file.id)).thumbnailS3Key!;
    expect(key).toBe(`attachment-thumbnails/${file.id}.png`);
    const png = await downloadFile(key);
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([200, 100]);
  });

  it("uses an image as its own thumbnail and skips what it cannot draw, without stopping the batch", async () => {
    const zip = await drawing(Buffer.from("PK"), { fileName: "all.zip", contentType: "application/zip" });
    const photo = await drawing(Buffer.from("jpeg-bytes"), { fileName: "Front.JPG", contentType: "image/jpeg" });
    await run(randomUUID(), zip.id, photo.id);
    expect((await reload(zip.id)).thumbnailS3Key).toBeNull();
    const key = (await reload(photo.id)).thumbnailS3Key!;
    expect(key).toBe(`attachment-thumbnails/${photo.id}.jpg`);
    expect((await downloadFile(key)).toString()).toBe("jpeg-bytes");
  });

  it("leaves an existing thumbnail alone when the job is delivered twice", async () => {
    const file = await seed.file({ thumbnailS3Key: "attachment-thumbnails/kept.png", s3Key: "test-drawings/not-there" });
    await run(file.id);
    expect((await reload(file.id)).thumbnailS3Key).toBe("attachment-thumbnails/kept.png");
  });

  it("fails, so the queue retries, when the drawing cannot be read", async () => {
    const missing = await seed.file({ s3Key: `test-drawings/${randomUUID()}` });
    const broken = await drawing(Buffer.from("this is not a pdf"), { fileName: "broken.pdf" });
    await expect(run(missing.id)).rejects.toThrow();
    await expect(run(broken.id)).rejects.toThrow();
    expect((await reload(broken.id)).thumbnailS3Key).toBeNull();
  });
});
