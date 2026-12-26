import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { attachments, parts, quoteParts } from "~/lib/db/schema";
import * as batch from "~/routes/_protected.mesh-conversion.batch";
import * as conversion from "~/routes/_protected.mesh-conversion.$partId";
import * as partThumbnail from "~/routes/_protected.parts.$partId.thumbnail";
import * as partVersions from "~/routes/_protected.parts.$partId.versions";
import * as quoteThumbnail from "~/routes/_protected.quote-parts.$quotePartId.thumbnail";
import * as quoteVersions from "~/routes/_protected.quote-parts.$quotePartId.versions";
import { mockServices } from "~/test/mocks/server";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";
import { fetchSigned, routeRecords, storedText, storeText } from "~/test/route-records";

const service = vi.hoisted(() => {
  process.env.CONVERSION_API_URL = "http://conversion.test";
  return { enabled: true, sendCadConversionJob: vi.fn(async (): Promise<string | null> => "job-1") };
});
vi.mock("~/lib/queue/producer.server", () => ({ sendCadConversionJob: service.sendCadConversionJob }));
vi.mock("~/lib/conversion-service.server", async (original) => {
  const actual = await original<typeof import("~/lib/conversion-service.server")>();
  return { ...actual, isConversionEnabled: () => service.enabled && actual.isConversionEnabled() };
});

mockServices();
const records = routeRecords();
beforeAll(seedStaff);
afterAll(records.cleanup);
beforeEach(() => {
  service.enabled = true;
  service.sendCadConversionJob.mockReset().mockResolvedValue("job-1");
});

const png = (text: string) => new File([text], "t.png", { type: "image/png" });
const newPart = async (values: Partial<typeof parts.$inferInsert> = {}) => records.part((await records.customer()).id, values);
const partRow = async (id: string) => (await db.select().from(parts).where(eq(parts.id, id)))[0];

describe("part thumbnails", () => {
  const save = (id: string, form: Record<string, string | Blob>) =>
    callAction(partThumbnail.action, `/parts/${id}/thumbnail`, { as: "user", params: { partId: id }, form });

  it("saves the picture and replaces the previous one, in storage and in the records", async () => {
    const part = await newPart();
    await save(part.id, { file: png("first") });
    const first = (await partRow(part.id)).thumbnailUrl!;
    expect(await storedText(first)).toBe("first");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5000 });
    const response = await save(part.id, { file: png("second") });
    vi.useRealTimers();
    const second = (await partRow(part.id)).thumbnailUrl!;
    expect(await response.json()).toEqual({ success: true, thumbnailUrl: second });
    expect(await storedText(second)).toBe("second");
    expect(await storedText(first)).toBeNull();
    expect(await db.select().from(attachments).where(eq(attachments.s3Key, first))).toEqual([]);
    await db.delete(attachments).where(eq(attachments.s3Key, second));
  });

  it("refuses a form without a picture and keeps the old one", async () => {
    const part = await newPart({ thumbnailUrl: "part-thumbnails/old.png" });
    expect((await save(part.id, { other: "x" })).status).toBe(400);
    expect((await partRow(part.id)).thumbnailUrl).toBe("part-thumbnails/old.png");
  });

  it("saves a quote part's picture", async () => {
    const quote = await records.quote((await records.customer()).id);
    const part = await records.quotePart(quote.id);
    const save = (form: Record<string, string | Blob>) =>
      callAction(quoteThumbnail.action, `/quote-parts/${part.id}/thumbnail`, { as: "user", params: { quotePartId: part.id }, form });
    const { thumbnailUrl } = await (await save({ file: png("quote thumb") })).json();
    const [row] = await db.select().from(quoteParts).where(eq(quoteParts.id, part.id));
    expect(row.thumbnailUrl).toBe(thumbnailUrl);
    expect(await storedText(thumbnailUrl)).toBe("quote thumb");
    expect((await save({ other: "x" })).status).toBe(400);
  });
});

describe("version lists", () => {
  const load = (loader: typeof partVersions.loader, param: string, id: string) =>
    callLoader(loader, `/versions/${id}`, { as: "user", params: { [param]: id } });

  it("shows a file from before version history as v1, once, and it downloads", async () => {
    const key = await storeText(`orders/${randomUUID()}/housing.step`, "cad");
    const part = await newPart({ partFileUrl: `/attachments/s3/${key}` });
    await load(partVersions.loader, "partId", part.id);
    const { versions } = await (await load(partVersions.loader, "partId", part.id)).json();
    expect(versions).toMatchObject([{ version: 1, isCurrentVersion: true, fileName: "housing.step" }]);
    expect(await fetchSigned(versions[0].downloadUrl)).toBe("cad");
  });

  it("is empty for a part without CAD and 404 for no part at all", async () => {
    expect(await (await load(partVersions.loader, "partId", (await newPart()).id)).json()).toEqual({ versions: [] });
    expect((await load(partVersions.loader, "partId", randomUUID())).status).toBe(404);
    expect((await load(quoteVersions.loader, "quotePartId", randomUUID())).status).toBe(404);
  });
});

describe("mesh conversion", () => {
  const status = (id: string) => callLoader(conversion.loader, `/mesh-conversion/${id}`, { as: "user", params: { partId: id } });
  const run = (id: string, action: string) =>
    callAction(conversion.action, `/mesh-conversion/${id}`, { as: "user", params: { partId: id }, form: { action } });
  const runBatch = (form: Record<string, string>) => callAction(batch.action, "/mesh-conversion/batch", { as: "user", form });

  it("answers 503 on every route while the service is not configured, and queues nothing", async () => {
    service.enabled = false;
    const part = await newPart({ partFileUrl: "parts/x/a.step" });
    const responses = [
      await status(part.id), await run(part.id, "convert"),
      await callLoader(batch.loader, "/mesh-conversion/batch", { as: "user" }),
      await runBatch({ action: "convert-selected", partIds: JSON.stringify([part.id]) }),
    ];
    expect(responses.map((response) => response.status)).toEqual([503, 503, 503, 503]);
    expect(service.sendCadConversionJob).not.toHaveBeenCalled();
    expect((await partRow(part.id)).meshConversionStatus).toBe("pending");
  });

  it("queues a part and shows it as queued", async () => {
    const part = await newPart({ partFileUrl: "parts/x/a.step" });
    expect(await (await run(part.id, "convert")).json()).toMatchObject({ success: true, jobId: "job-1" });
    expect(service.sendCadConversionJob).toHaveBeenCalledWith({ entityType: "part", entityId: part.id });
    expect(await (await status(part.id)).json()).toMatchObject({
      serviceAvailable: true, part: { id: part.id, hasModelFile: true, hasMeshFile: false }, conversion: { status: "queued" },
    });
  });

  it("does not convert a finished part again unless asked to retry", async () => {
    const part = await newPart({ partFileUrl: "a.step", partMeshUrl: "a.glb", meshConversionStatus: "completed" });
    expect(await (await run(part.id, "convert")).json()).toMatchObject({ success: true, meshUrl: "a.glb" });
    expect(service.sendCadConversionJob).not.toHaveBeenCalled();
    await run(part.id, "retry");
    expect(service.sendCadConversionJob).toHaveBeenCalledTimes(1);
  });

  it("marks the part failed and says so when the queue refuses the job", async () => {
    service.sendCadConversionJob.mockResolvedValue(null);
    const part = await newPart({ partFileUrl: "a.step" });
    expect((await run(part.id, "convert")).status).toBe(400);
    expect((await partRow(part.id)).meshConversionStatus).toBe("failed");
  });

  it.each([
    ["an unknown action", async () => run((await newPart()).id, "destroy"), 400],
    ["a part without CAD", async () => run((await newPart()).id, "convert"), 400],
    ["the status of a part that does not exist", async () => status(randomUUID()), 404],
    ["a batch without an action", async () => runBatch({}), 400],
    ["a batch with an unknown action", async () => runBatch({ action: "all" }), 400],
    ["a batch without parts", async () => runBatch({ action: "convert-selected" }), 400],
    ["a batch with broken ids", async () => runBatch({ action: "convert-selected", partIds: "[" }), 400],
    ["a batch whose ids are not a list", async () => runBatch({ action: "convert-selected", partIds: '"x"' }), 400],
  ])("refuses %s", async (_what, send, expected) => {
    expect((await send()).status).toBe(expected);
    expect(service.sendCadConversionJob).not.toHaveBeenCalled();
  });

  it("queues each selected part", async () => {
    const chosen = [await newPart({ partFileUrl: "a.step" }), await newPart({ partFileUrl: "b.step" })];
    const body = await (await runBatch({ action: "convert-selected", partIds: JSON.stringify(chosen.map((part) => part.id)) })).json();
    expect(Object.keys(body.results).sort()).toEqual(chosen.map((part) => part.id).sort());
    expect(service.sendCadConversionJob).toHaveBeenCalledTimes(2);
    const { stats } = await (await callLoader(batch.loader, "/mesh-conversion/batch", { as: "user" })).json();
    expect(stats.queued).toBeGreaterThanOrEqual(2);
  });
});
