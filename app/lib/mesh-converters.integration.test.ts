/**
 * The CAD to mesh pipeline for order parts and quote parts: real Postgres and
 * S3Mock, a mocked conversion service, and a mocked job queue.
 */
import "~/test/unlocked-stage";
import { randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { eq } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CONVERSION_TEST_URL } from "~/test/mocks/handlers";
import { mockServices } from "~/test/mocks/server";
import { cadState, cleanupParts, eventTypesFor, seedParts, type SeededParts } from "~/test/services-parts";
import { ensureTestBucket, objectExists, putObject } from "~/test/services-s3";

import { createCadVersion } from "./cadVersions";
import { db } from "./db";
import { parts, quoteParts } from "./db/schema";
import {
  convertPartToMesh as convertPartInProcess,
  getPartConversionStatusWithLive,
  handleBatchConversion,
  retryPartConversion,
  triggerPartConversion,
} from "./mesh-converter.server";
import {
  convertPartToMesh,
  deletePartMesh,
  getPartCadUrl,
  getPartMeshUrl,
  remakeMeshForNewCad as remakePartMesh,
  triggerPartMeshConversion,
} from "./part-mesh-converter.server";
import {
  convertQuotePartToMesh,
  deleteQuotePartMesh,
  getQuotePartCadUrl,
  getQuotePartConversionStatus,
  getQuotePartMeshUrl,
  remakeMeshForNewCad as remakeQuotePartMesh,
  triggerQuotePartMeshConversion,
} from "./quote-part-mesh-converter.server";
import { downloadFromS3, getFileInfo, extractS3Key } from "./s3.server";

const { sendCadConversionJob } = vi.hoisted(() => {
  process.env.CONVERSION_API_URL = "http://conversion.test";
  process.env.CONVERSION_POLLING_INTERVAL = "1";
  return { sendCadConversionJob: vi.fn() };
});
vi.mock("./queue/producer.server", () => ({ sendCadConversionJob }));

const services = mockServices();
const seeds: SeededParts[] = [];
const NO_PLACEHOLDER = { cadUrl: null, meshUrl: null, conversionStatus: null };

async function seed(...args: Parameters<typeof seedParts>) {
  const seeded = await seedParts(...args);
  seeds.push(seeded);
  return seeded;
}

const STAFF = [null as unknown as string, "staff@staff.example"] as const;
type Kind = "part" | "quote_part";
const makeCurrent = (kind: Kind, id: string, s3Key: string) =>
  createCadVersion(kind, id, { s3Key, fileName: "a.step", fileSize: 1, contentType: "model/step" }, ...STAFF);
/** What the revision routes do once the file is stored. */
async function reviseCad(kind: Kind, id: string, s3Key: string) {
  await makeCurrent(kind, id, s3Key);
  await (kind === "part" ? remakePartMesh : remakeQuotePartMesh)(id, s3Key, ...STAFF, "revision");
}

beforeAll(ensureTestBucket);
beforeEach(() => {
  sendCadConversionJob.mockReset().mockImplementation(async () => randomUUID());
});
afterAll(() => cleanupParts(seeds));

const convert = {
  "order part (worker)": { kind: "part", folder: "parts", run: convertPartToMesh },
  "order part (on save)": { kind: "part", folder: "parts", run: convertPartInProcess },
  "quote part": { kind: "quote_part", folder: "quote-parts", run: convertQuotePartToMesh },
} as const;

describe.each(Object.entries(convert))("converting CAD to a mesh: %s", (_name, { kind, folder, run }) => {
  /** Seeds a part whose CAD file is in S3, unless `stored` is false. */
  async function withCad(fileName = "1700-bracket.step", stored = true) {
    const cadKey = `${folder}/${randomUUID()}/source/${fileName}`;
    if (stored) await putObject(cadKey, "ISO-10303-21;");
    const seeded = await seed({ partFileUrl: cadKey });
    return { id: kind === "part" ? seeded.partId : seeded.quotePartId, cadKey };
  }

  it("stores the mesh in the part's own folder and marks the part ready", async () => {
    const { id, cadKey } = await withCad();
    const result = await run(id, cadKey);

    expect(result).toMatchObject({ success: true });
    const state = await cadState(kind, id);
    expect(state).toMatchObject({ status: "completed", error: null, cad: cadKey, mesh: result.meshUrl, jobId: result.jobId });
    expect(extractS3Key(state.mesh!)).toMatch(new RegExp(`^${folder}/${id}/mesh/[\\w-]+/part\\.glb$`));
    expect((await downloadFromS3(state.mesh!)).toString()).toBe("glTF-test-mesh");
    expect((await getFileInfo(extractS3Key(state.mesh!))).contentType).toBe("model/gltf-binary");
    expect(services.calls("conversion", "convert")[0].body).toMatchObject({ file: { file: "1700-bracket.step", size: 13 } });
  });

  it.each([
    ["refuses the upload", http.post(`${CONVERSION_TEST_URL}/convert`, () => new HttpResponse("busy", { status: 503 })), "Failed to submit conversion job"],
    ["is unreachable", http.post(`${CONVERSION_TEST_URL}/convert`, () => HttpResponse.error()), "Failed to submit conversion job"],
    ["cannot read the CAD", http.get(`${CONVERSION_TEST_URL}/status/:id`, () => HttpResponse.json({ status: "failed", error: "Invalid STEP header" })), "Invalid STEP header"],
    ["goes down while converting", http.get(`${CONVERSION_TEST_URL}/status/:id`, () => HttpResponse.error()), "Conversion failed"],
    ["loses the result", http.get(`${CONVERSION_TEST_URL}/download/:id`, () => new HttpResponse(null, { status: 404 })), "Failed to download converted file"],
  ])("shows a failed part when the service %s", async (_case, handler, reason) => {
    const { id, cadKey } = await withCad();
    services.use(handler);
    expect(await run(id, cadKey)).toMatchObject({ success: false });
    expect(await cadState(kind, id)).toMatchObject({ status: "failed", error: reason, mesh: null, cad: cadKey });
  });

  it("shows a failed part when the CAD file is gone from storage", async () => {
    const { id, cadKey } = await withCad("missing.step", false);
    expect(await run(id, cadKey)).toMatchObject({ success: false });
    const state = await cadState(kind, id);
    expect(state.status).toBe("failed");
    expect(state.error).toBeTruthy();
    expect(services.calls("conversion", "convert")).toHaveLength(0);
  });

  it("does not send a file the service cannot convert", async () => {
    const { id, cadKey } = await withCad("drawing.pdf");
    expect(await run(id, cadKey)).toMatchObject({ success: false });
    expect(await cadState(kind, id)).toMatchObject({ status: "failed", error: "File is not a BREP format" });
    expect(services.calls("conversion")).toHaveLength(0);
  });

  it("a retry that works clears the earlier error", async () => {
    const { id, cadKey } = await withCad();
    services.use(http.post(`${CONVERSION_TEST_URL}/convert`, () => HttpResponse.error(), { once: true }));
    await run(id, cadKey);
    await run(id, cadKey);
    expect(await cadState(kind, id)).toMatchObject({ status: "completed", error: null });
  });

  const oddName = () =>
    services.use(
      http.get(`${CONVERSION_TEST_URL}/download/:id`, () =>
        HttpResponse.arrayBuffer(new TextEncoder().encode("mesh").buffer, {
          headers: { "content-disposition": 'attachment; filename="../../rev 2#final.glb"' },
        }),
      ),
    );
  it("keeps a mesh with an odd name in the part's own folder, and it opens", async () => {
    const { id, cadKey } = await withCad();
    oddName();
    const { meshUrl } = await run(id, cadKey);
    expect(extractS3Key(meshUrl!)).toMatch(new RegExp(`^${folder}/${id}/mesh/[\\w-]+/\\.{4}rev-2final\\.glb$`));
    expect((await downloadFromS3(meshUrl!)).toString()).toBe("mesh");
  });

  it("drops the result of a conversion that finishes after a new revision was uploaded", async () => {
    const { id, cadKey } = await withCad();
    const revision = await putObject(`${folder}/${id}/source/v2/bracket.step`, "rev 2");
    services.use(
      http.get(`${CONVERSION_TEST_URL}/status/:id`, async () => {
        await reviseCad(kind, id, revision);
        return HttpResponse.json({ status: "completed" });
      }),
    );
    await run(id, cadKey);
    const state = await cadState(kind, id);
    expect(state.cad).toBe(revision);
    expect(state.mesh).toBeNull();
  });

  it("keeps the revision's mesh when the older upload cleans up last", async () => {
    const { id, cadKey } = await withCad();
    const revision = await putObject(`${folder}/${id}/source/v2/bracket.step`, "rev 2");
    await reviseCad(kind, id, revision);
    const { meshUrl } = await run(id, revision);
    await (kind === "part" ? deletePartMesh : deleteQuotePartMesh)(id, ...STAFF, "revision", cadKey);
    sendCadConversionJob.mockResolvedValue(null);
    await (kind === "part" ? triggerPartMeshConversion : triggerQuotePartMeshConversion)(id, cadKey, cadKey);
    expect(await run(id, `${folder}/${id}/source/deleted.step`)).toMatchObject({ success: false });
    expect(await cadState(kind, id)).toMatchObject({ mesh: meshUrl, status: "completed" });
    expect((await downloadFromS3(meshUrl!)).toString()).toBe("glTF-test-mesh");
  });

  it("keeps the revision's mesh when the older conversion is stored last", async () => {
    const { id, cadKey } = await withCad();
    const revision = await putObject(`${folder}/${id}/source/v2/bracket.step`, "rev 2");
    services.use(
      http.get(
        `${CONVERSION_TEST_URL}/download/:id`,
        async () => {
          await reviseCad(kind, id, revision);
          await run(id, revision);
          return HttpResponse.arrayBuffer(new TextEncoder().encode("old mesh").buffer, {
            headers: { "content-disposition": 'attachment; filename="part.glb"' },
          });
        },
        { once: true },
      ),
    );
    expect(await run(id, cadKey)).toMatchObject({ success: false });
    const state = await cadState(kind, id);
    expect((await downloadFromS3(state.mesh!)).toString()).toBe("glTF-test-mesh");
  });
});

const queueing = [
  ["part", "parts", triggerPartMeshConversion],
  ["quote_part", "quote-parts", triggerQuotePartMeshConversion],
] as const;

describe.each(queueing)("queueing a conversion: %s", (kind, folder, trigger) => {
  const idOf = (s: SeededParts) => (kind === "part" ? s.partId : s.quotePartId);

  it("queues CAD files for the worker", async () => {
    const id = idOf(await seed());
    await trigger(id, `${folder}/${id}/source/a.STEP`);
    expect((await cadState(kind, id)).status).toBe("queued");
    expect(sendCadConversionJob.mock.calls).toEqual([[{ entityType: kind, entityId: id }]]);
  });

  it("skips files that are already meshes, so the page does not wait for them", async () => {
    const id = idOf(await seed());
    await trigger(id, `${folder}/${id}/source/a.stl`);
    expect((await cadState(kind, id)).status).toBe("skipped");
    expect(sendCadConversionJob).not.toHaveBeenCalled();
  });

  it("marks the part failed when the queue does not take the job", async () => {
    sendCadConversionJob.mockResolvedValue(null);
    const id = idOf(await seed());
    await trigger(id, `${folder}/${id}/source/a.step`);
    expect(await cadState(kind, id)).toMatchObject({ status: "failed", error: "Failed to enqueue conversion job" });
  });

  it("marks the part failed when the queue is down", async () => {
    sendCadConversionJob.mockRejectedValue(new Error("queue database is down"));
    const id = idOf(await seed());
    await trigger(id, `${folder}/${id}/source/a.step`).catch(() => undefined);
    expect((await cadState(kind, id)).status).toBe("failed");
  });
});

const revising = [
  ["part", "parts", remakePartMesh, deletePartMesh],
  ["quote_part", "quote-parts", remakeQuotePartMesh, deleteQuotePartMesh],
] as const;

describe.each(revising)("replacing CAD: %s", (kind, folder, remakeMesh, removeMesh) => {
  const user = STAFF;

  async function withFiles() {
    const base = `${folder}/${randomUUID()}`;
    const files = {
      partFileUrl: await putObject(`${base}/source/v1/a.step`),
      partMeshUrl: await putObject(`${base}/mesh/a.glb`),
      thumbnailUrl: await putObject(`${base}/thumbnails/a.png`),
    };
    const seeded = await seed(files, kind);
    return { files, base, id: kind === "part" ? seeded.partId : seeded.quotePartId };
  }

  it("drops the old mesh and thumbnail, keeps the old CAD, and queues a new mesh", async () => {
    const { files, base, id } = await withFiles();
    const neighbour = await putObject(`${base}/mesh/a.glb.bak`);
    const newCad = await putObject(`${base}/source/v2/a.step`);

    await reviseCad(kind, id, newCad);

    expect(await cadState(kind, id)).toMatchObject({
      cad: newCad,
      mesh: null,
      thumbnail: null,
      status: "queued",
      error: null,
      jobId: null,
    });
    expect(await objectExists(files.partMeshUrl)).toBe(false);
    expect(await objectExists(files.thumbnailUrl)).toBe(false);
    for (const kept of [files.partFileUrl, neighbour, newCad]) expect(await objectExists(kept)).toBe(true);
    expect(await eventTypesFor(id)).toEqual(["cad_mesh_deleted"]);
  });

  it("keeps the newest CAD when an earlier revision finishes late", async () => {
    const { base, id } = await withFiles();
    const [second, third] = [`${base}/source/v2/a.step`, `${base}/source/v3/a.step`];
    await makeCurrent(kind, id, second);
    await reviseCad(kind, id, third);
    await remakeMesh(id, second, ...user, "revision");
    expect((await cadState(kind, id)).cad).toBe(third);
  });

  it("finds the mesh object when a full storage URL was saved", async () => {
    const { files, id } = await withFiles();
    const url = `${process.env.S3_ENDPOINT}/${process.env.S3_BUCKET}/${files.partMeshUrl}`;
    if (kind === "part") await db.update(parts).set({ partMeshUrl: url }).where(eq(parts.id, id));
    else await db.update(quoteParts).set({ partMeshUrl: url }).where(eq(quoteParts.id, id));
    await removeMesh(id, ...user, "admin");
    expect(await objectExists(files.partMeshUrl)).toBe(false);
    expect((await cadState(kind, id)).cad).toBe(files.partFileUrl);
  });

  it("removes a thumbnail uploaded on the customer page, which lives under orders/", async () => {
    const thumbnailUrl = await putObject(`orders/${randomUUID()}/1700-part-thumbnail-a.png`);
    const seeded = await seed({ thumbnailUrl }, kind);
    const id = kind === "part" ? seeded.partId : seeded.quotePartId;
    await removeMesh(id, ...user, "admin");
    expect(await objectExists(thumbnailUrl)).toBe(false);
    expect((await cadState(kind, id)).thumbnail).toBeNull();
  });

  it("still switches to the new CAD when the old mesh cannot be deleted", async () => {
    const { id } = await withFiles();
    const send = vi.spyOn(S3Client.prototype, "send").mockRejectedValue(new Error("S3 is down") as never);
    await reviseCad(kind, id, `${folder}/${id}/source/v2/a.step`);
    send.mockRestore();
    expect(await cadState(kind, id)).toMatchObject({
      cad: `${folder}/${id}/source/v2/a.step`,
      mesh: null,
      status: "queued",
    });
  });

  it("does nothing for a part without a mesh or thumbnail", async () => {
    const seeded = await seed({ partFileUrl: `${folder}/x/source/a.step` });
    const id = kind === "part" ? seeded.partId : seeded.quotePartId;
    await removeMesh(id, ...user, "admin");
    expect(await eventTypesFor(id)).toEqual([]);
  });
});

describe("files shared between a quote and its order", () => {
  // convertQuoteToOrder keeps the quote's own key on the part when the S3 copy fails.
  it("revising an order part keeps the mesh its quote still shows", async () => {
    const shared = await putObject(`quote-parts/${randomUUID()}/mesh/a.glb`);
    const { partId, quotePartId } = await seed({ partMeshUrl: shared });
    await deletePartMesh(partId, null as unknown as string, "staff@staff.example", "revision");
    expect((await cadState("quote_part", quotePartId)).mesh).toBe(shared);
    expect(await objectExists(shared)).toBe(true);
  });
});

describe("links to view and download", () => {
  const body = async (result: { url: string } | { error: string }) => {
    if ("error" in result) throw new Error(result.error);
    return (await fetch(result.url)).text();
  };

  it("opens the right CAD and mesh for an order part", async () => {
    const { partId } = await seed({
      partFileUrl: await putObject(`parts/${randomUUID()}/source/a.step`, "part cad"),
      partMeshUrl: await putObject(`parts/${randomUUID()}/mesh/a.glb`, "part mesh"),
    });
    expect(await body(await getPartCadUrl(partId))).toBe("part cad");
    expect(await body(await getPartMeshUrl(partId))).toBe("part mesh");
  });

  it("opens the right CAD and mesh for a quote part once conversion is done", async () => {
    const { quotePartId } = await seed({
      partFileUrl: await putObject(`quote-parts/${randomUUID()}/source/a.step`, "quote cad"),
      partMeshUrl: await putObject(`quote-parts/${randomUUID()}/mesh/a.glb`, "quote mesh"),
    });
    expect(await body(await getQuotePartCadUrl(quotePartId))).toBe("quote cad");
    expect(await getQuotePartMeshUrl(quotePartId, NO_PLACEHOLDER)).toEqual({ error: "Quote part has no mesh file" });
    await db.update(quoteParts).set({ conversionStatus: "completed" }).where(eq(quoteParts.id, quotePartId));
    expect(await body(await getQuotePartMeshUrl(quotePartId, NO_PLACEHOLDER))).toBe("quote mesh");
  });

  it("shows the shared placeholder for a drawing-only part, never a stale mesh of its own", async () => {
    const placeholder = await putObject(`services-test/${randomUUID()}/placeholder.glb`, "placeholder");
    const { quotePartId } = await seed({ partMeshUrl: "quote-parts/x/mesh/stale.glb" });
    await db
      .update(quoteParts)
      .set({ specifications: { usesPlaceholderCad: true }, conversionStatus: "completed" })
      .where(eq(quoteParts.id, quotePartId));
    const ready = { cadUrl: "services-test/placeholder.step", meshUrl: placeholder, conversionStatus: "completed" };
    expect(await body(await getQuotePartMeshUrl(quotePartId, ready))).toBe("placeholder");
    expect(await getQuotePartMeshUrl(quotePartId, { ...ready, conversionStatus: "queued" })).toHaveProperty("error");
  });

  it("explains what is missing", async () => {
    const { partId, quotePartId } = await seed();
    const nobody = randomUUID();
    expect(await getPartMeshUrl(partId)).toEqual({ error: "Part has no mesh file" });
    expect(await getPartCadUrl(partId)).toEqual({ error: "Part has no CAD file" });
    expect(await getPartMeshUrl(nobody)).toEqual({ error: "Part not found" });
    expect(await getPartCadUrl(nobody)).toEqual({ error: "Part not found" });
    expect(await getQuotePartCadUrl(quotePartId)).toEqual({ error: "Quote part has no CAD file" });
    expect(await getQuotePartCadUrl(nobody)).toEqual({ error: "Quote part not found" });
    expect(await getQuotePartMeshUrl(nobody)).toEqual({ error: "Quote part not found" });
    expect(await getQuotePartConversionStatus(nobody)).toBeNull();
  });

  it("opens the CAD of a part uploaded on the customer page", async () => {
    const key = await putObject(`orders/${randomUUID()}/1700-part-bracket.step`, "customer cad");
    const { partId } = await seed({ partFileUrl: `/attachments/s3/${key}` });
    expect(await body(await getPartCadUrl(partId))).toBe("customer cad");
  });

  it("converts the CAD of a part uploaded on the customer page", async () => {
    const key = await putObject(`orders/${randomUUID()}/1700-part-bracket.step`, "customer cad");
    const { partId } = await seed({ partFileUrl: `/attachments/s3/${key}` });
    expect(await convertPartInProcess(partId, `/attachments/s3/${key}`)).toMatchObject({ success: true });
  });
});

describe("converting again by hand", () => {
  it("adds the live status only while a job is running", async () => {
    const { partId } = await seed({ partFileUrl: "parts/x/source/a.step" });
    await db
      .update(parts)
      .set({ meshConversionStatus: "in_progress", meshConversionJobId: "job-7" })
      .where(eq(parts.id, partId));
    expect(await getPartConversionStatusWithLive(partId)).toMatchObject({
      part: { hasModelFile: true, hasMeshFile: false },
      conversion: { status: "in_progress", liveStatus: { job_id: "job-7", status: "completed" } },
    });
    await db.update(parts).set({ meshConversionStatus: "failed" }).where(eq(parts.id, partId));
    expect((await getPartConversionStatusWithLive(partId))?.conversion.liveStatus).toBeNull();
    expect(await getPartConversionStatusWithLive(randomUUID())).toBeNull();
  });

  it("does not convert a finished part twice, unless asked to retry", async () => {
    const { partId } = await seed({ partFileUrl: "parts/x/source/a.step", partMeshUrl: "parts/x/mesh/a.glb" });
    await db.update(parts).set({ meshConversionStatus: "completed" }).where(eq(parts.id, partId));

    expect(await triggerPartConversion(partId, "convert")).toMatchObject({ success: true, meshUrl: "parts/x/mesh/a.glb" });
    expect(sendCadConversionJob).not.toHaveBeenCalled();
    expect(await triggerPartConversion(partId, "retry")).toMatchObject({ success: true, message: "Conversion queued" });
    expect(sendCadConversionJob).toHaveBeenCalledTimes(1);
    expect((await cadState("part", partId)).status).toBe("queued");
  });

  it.each([
    ["trigger", (id: string) => triggerPartConversion(id, "convert")],
    ["retry", retryPartConversion],
  ])("%s refuses unknown parts and parts without CAD, and reports a refused job", async (_name, run) => {
    expect(await run(randomUUID())).toEqual({ success: false, error: "Part not found" });
    const bare = await seed();
    expect(await run(bare.partId)).toMatchObject({ success: false });
    expect(sendCadConversionJob).not.toHaveBeenCalled();

    sendCadConversionJob.mockResolvedValue(null);
    const { partId } = await seed({ partFileUrl: "parts/x/source/a.step" });
    expect(await run(partId)).toEqual({ success: false, error: "Failed to enqueue conversion job" });
    expect(await cadState("part", partId)).toMatchObject({ status: "failed" });
  });

  it("reports each selected part on its own", async () => {
    const good = await seed({ partFileUrl: "parts/x/source/a.step" });
    const bare = await seed();
    const result = await handleBatchConversion("convert-selected", [good.partId, bare.partId]);
    expect(result).toMatchObject({
      success: true,
      results: {
        [good.partId]: { success: true },
        [bare.partId]: { success: false, error: "Part not found or has no BREP file" },
      },
    });
    expect((await cadState("part", good.partId)).status).toBe("queued");
    expect((await cadState("part", bare.partId)).status).toBe("pending");
  });

  it.each([
    ["convert-selected", undefined],
    ["convert-selected", []],
    ["delete-all", ["x"]],
  ])("refuses %s with %j", async (action, ids) => {
    expect(await handleBatchConversion(action, ids)).toMatchObject({ success: false });
  });

  it("marks a part the queue refused in a batch failed", async () => {
    sendCadConversionJob.mockResolvedValue(null);
    const { partId } = await seed({ partFileUrl: "parts/x/source/a.step" });
    await handleBatchConversion("convert-selected", [partId]);
    expect((await cadState("part", partId)).status).toBe("failed");
  });
});
