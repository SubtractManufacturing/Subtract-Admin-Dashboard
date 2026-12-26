import "~/test/unlocked-stage";
import { randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TEST_USERS } from "~/test/mocks/users";
import { seedStaff } from "~/test/route-harness";
import { cadState, cleanupParts, eventTypesFor, seedParts, type SeededParts } from "~/test/services-parts";
import { ensureTestBucket, objectExists, putObject } from "~/test/services-s3";

import { createCadVersion } from "./cadVersions";
import { db } from "./db";
import { attachments, cadFileVersions, partDrawings, quotePartDrawings, quoteParts } from "./db/schema";
import { tryPartAssetAdminAction, type PartAssetAdminRoute } from "./part-asset-admin.server";
import { deleteQuotePartDrawing } from "./technical-drawings.server";

const { sendCadConversionJob } = vi.hoisted(() => {
  process.env.CONVERSION_API_URL = "http://conversion.test";
  return { sendCadConversionJob: vi.fn() };
});
vi.mock("./queue/producer.server", () => ({ sendCadConversionJob }));

const seeds: SeededParts[] = [];
const looseAttachments: string[] = [];
let mine: SeededParts;
let other: SeededParts;

beforeAll(async () => {
  await ensureTestBucket();
  await seedStaff();
});
beforeEach(async () => {
  sendCadConversionJob.mockReset().mockResolvedValue("job-1");
  const files = async (folder: string) => ({
    partFileUrl: await putObject(`${folder}/source/a.step`),
    partMeshUrl: await putObject(`${folder}/mesh/a.glb`),
  });
  mine = await seedParts(await files(`parts/${randomUUID()}`));
  other = await seedParts(await files(`parts/${randomUUID()}`));
  seeds.push(mine, other);
});
afterAll(async () => {
  await cleanupParts(seeds);
  for (const id of looseAttachments) await db.delete(attachments).where(eq(attachments.id, id));
});

const quoteRoute = (): PartAssetAdminRoute => ({ type: "quote", quoteId: mine.quoteId });
const orderRoute = (): PartAssetAdminRoute => ({ type: "order", orderId: 987_654, customerId: mine.customerId });
const customerRoute = (): PartAssetAdminRoute => ({ type: "customer", customerId: mine.customerId });

async function submit(
  route: PartAssetAdminRoute,
  fields: Record<string, string>,
  as: keyof typeof TEST_USERS = "admin",
) {
  const formData = new FormData();
  for (const [key, value] of Object.entries({ intent: "partAssetAdmin", ...fields })) formData.set(key, value);
  const { id, email, name, role } = TEST_USERS[as];
  const response = await tryPartAssetAdminAction(formData, route, {
    user: { id },
    userDetails: { id, email, name, role },
    headers: new Headers({ "Set-Cookie": "sb-session=refreshed" }),
  });
  if (!response) return null;
  expect(response.headers.get("Set-Cookie")).toBe("sb-session=refreshed");
  return { status: response.status, body: (await response.json()) as { success?: boolean; error?: string } };
}

async function addDrawing(target: "quote" | "order", owner: SeededParts, extra: { isProtected?: boolean } = {}) {
  const key = await putObject(`services-test/${randomUUID()}/drawing.pdf`);
  const thumbnail = await putObject(`${key}.thumb.png`);
  const [attachment] = await db
    .insert(attachments)
    .values({ s3Bucket: "rfq-contract", s3Key: key, thumbnailS3Key: thumbnail, fileName: "drawing.pdf", contentType: "application/pdf", ...extra })
    .returning();
  if (target === "quote") {
    await db.insert(quotePartDrawings).values({ quotePartId: owner.quotePartId, attachmentId: attachment.id });
  } else {
    await db.insert(partDrawings).values({ partId: owner.partId, attachmentId: attachment.id });
  }
  return { id: attachment.id, key, thumbnail };
}
const attachmentExists = async (id: string) =>
  (await db.select().from(attachments).where(eq(attachments.id, id))).length === 1;

describe("who may use the part asset tools", () => {
  it("leaves other form intents to the page", async () => {
    expect(await submit(quoteRoute(), { intent: "updateQuote" })).toBeNull();
  });

  it("refuses ordinary staff and changes nothing", async () => {
    const answer = await submit(quoteRoute(), { operation: "clearMeshAndThumbnail", quotePartId: mine.quotePartId }, "user");
    expect(answer).toMatchObject({ status: 403 });
    expect((await cadState("quote_part", mine.quotePartId)).mesh).not.toBeNull();
  });

  it("allows Dev as well as Admin", async () => {
    const answer = await submit(quoteRoute(), { operation: "clearMeshAndThumbnail", quotePartId: mine.quotePartId }, "dev");
    expect(answer).toEqual({ status: 200, body: { success: true } });
  });
});

describe("a part that belongs to someone else", () => {
  it.each([
    ["regenerateMesh", "quote"],
    ["clearMeshAndThumbnail", "quote"],
    ["regenerateMesh", "order"],
    ["clearMeshAndThumbnail", "order"],
    ["regenerateMesh", "customer"],
    ["clearMeshAndThumbnail", "customer"],
  ] as const)("%s from this %s page answers 404 and leaves its files", async (operation, page) => {
    const route = { quote: quoteRoute, order: orderRoute, customer: customerRoute }[page]();
    const answer = await submit(route, { operation, quotePartId: other.quotePartId, partId: other.partId });
    expect(answer?.status).toBe(404);
    const state = await cadState(page === "quote" ? "quote_part" : "part", page === "quote" ? other.quotePartId : other.partId);
    expect(state.status).toBe("pending");
    expect(await objectExists(state.mesh!)).toBe(true);
    expect(sendCadConversionJob).not.toHaveBeenCalled();
  });
});

describe("regenerate and clear", () => {
  it.each([
    ["quote", "quote_part"],
    ["order", "part"],
    ["customer", "part"],
  ] as const)("regenerates the mesh from the %s page", async (page, kind) => {
    const route = { quote: quoteRoute, order: orderRoute, customer: customerRoute }[page]();
    const id = kind === "part" ? mine.partId : mine.quotePartId;
    expect(await submit(route, { operation: "regenerateMesh", quotePartId: mine.quotePartId, partId: mine.partId })).toEqual({
      status: 200,
      body: { success: true },
    });
    await vi.waitFor(async () => expect((await cadState(kind, id)).status).toBe("queued"));
    await vi.waitFor(() => expect(sendCadConversionJob).toHaveBeenCalledWith({ entityType: kind, entityId: id }));
  });

  it("clears the mesh from storage and keeps the CAD", async () => {
    const before = await cadState("part", mine.partId);
    // The seeded quote part has the same files, and files in use are kept.
    await db.update(quoteParts).set({ partMeshUrl: null, partFileUrl: null }).where(eq(quoteParts.id, mine.quotePartId));
    await submit(orderRoute(), { operation: "clearMeshAndThumbnail", partId: mine.partId });
    expect(await cadState("part", mine.partId)).toMatchObject({ mesh: null, cad: before.cad, status: "pending" });
    expect(await objectExists(before.mesh!)).toBe(false);
    expect(await objectExists(before.cad!)).toBe(true);
  });

  it("refuses to regenerate a drawing-only part or a part without CAD", async () => {
    await db.update(quoteParts).set({ specifications: { usesPlaceholderCad: true } }).where(eq(quoteParts.id, mine.quotePartId));
    expect(await submit(quoteRoute(), { operation: "regenerateMesh", quotePartId: mine.quotePartId })).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining("managed in Settings") },
    });
    await db.update(quoteParts).set({ specifications: null, partFileUrl: null }).where(eq(quoteParts.id, mine.quotePartId));
    expect(await submit(quoteRoute(), { operation: "regenerateMesh", quotePartId: mine.quotePartId })).toMatchObject({
      status: 400,
      body: { error: "No source file available for conversion" },
    });
  });
});

describe("incomplete requests", () => {
  const noCustomer: PartAssetAdminRoute = { type: "order", orderId: 1, customerId: null };
  it.each([
    [quoteRoute, { operation: "regenerateMesh" }, "quotePartId is required"],
    [quoteRoute, { operation: "clearMeshAndThumbnail" }, "quotePartId is required"],
    [orderRoute, { operation: "regenerateMesh" }, "partId is required"],
    [orderRoute, { operation: "clearMeshAndThumbnail" }, "partId is required"],
    [() => noCustomer, { operation: "regenerateMesh", partId: "x" }, "Order has no customer"],
    [() => noCustomer, { operation: "clearMeshAndThumbnail", partId: "x" }, "Order has no customer"],
    [quoteRoute, { operation: "deleteCadVersion" }, "versionId is required"],
    [quoteRoute, { operation: "deleteTechnicalDrawing" }, "drawingId is required"],
    [quoteRoute, { operation: "deleteTechnicalDrawing", drawingId: "x" }, "quotePartId is required"],
    [orderRoute, { operation: "deleteTechnicalDrawing", drawingId: "x" }, "partId required"],
    [customerRoute, { operation: "deleteTechnicalDrawing", drawingId: "x" }, "Drawing delete from customer page is not supported here"],
    [quoteRoute, { operation: "dropEverything" }, "Unknown part asset admin operation"],
  ] as Array<[() => PartAssetAdminRoute, Record<string, string>, string]>)("answers 400: %#", async (route, fields, error) => {
    expect(await submit(route(), fields)).toEqual({ status: 400, body: { error } });
  });

  it("answers 500, not a crash, when the database rejects the id", async () => {
    expect(await submit(quoteRoute(), { operation: "regenerateMesh", quotePartId: "not-a-uuid" })).toEqual({
      status: 500,
      body: { error: "Failed to process request" },
    });
  });
});

describe("deleting an old CAD version", () => {
  async function versions(entityType: "part" | "quote_part", owner: SeededParts) {
    const entityId = entityType === "part" ? owner.partId : owner.quotePartId;
    const add = async (name: string) =>
      createCadVersion(
        entityType,
        entityId,
        { s3Key: await putObject(`services-test/${randomUUID()}/${name}`), fileName: name, fileSize: 1, contentType: "model/step" },
        TEST_USERS.admin.id,
        TEST_USERS.admin.email,
      );
    return { old: await add("v1.step"), current: await add("v2.step") };
  }
  const versionExists = async (id: string) =>
    (await db.select().from(cadFileVersions).where(eq(cadFileVersions.id, id))).length === 1;

  it.each([
    ["quote", "quote_part"],
    ["order", "part"],
  ] as const)("removes only that version from the %s page", async (page, entityType) => {
    const { old, current } = await versions(entityType, mine);
    const route = page === "quote" ? quoteRoute() : orderRoute();
    expect(await submit(route, { operation: "deleteCadVersion", versionId: old.id })).toMatchObject({ status: 200 });
    expect(await versionExists(old.id)).toBe(false);
    expect(await objectExists(old.s3Key)).toBe(false);
    expect(await versionExists(current.id)).toBe(true);
    expect(await objectExists(current.s3Key)).toBe(true);
  });

  it("never deletes the version in use", async () => {
    const { current } = await versions("quote_part", mine);
    expect(await submit(quoteRoute(), { operation: "deleteCadVersion", versionId: current.id })).toMatchObject({ status: 400 });
    expect(await objectExists(current.s3Key)).toBe(true);
  });

  it("refuses versions of another quote, another customer, or the wrong page", async () => {
    const foreignQuote = await versions("quote_part", other);
    const foreignPart = await versions("part", other);
    const ownPart = await versions("part", mine);
    const ownQuotePart = await versions("quote_part", mine);
    const attempt = async (route: PartAssetAdminRoute, versionId: string) =>
      (await submit(route, { operation: "deleteCadVersion", versionId }))?.status;

    expect(await attempt(quoteRoute(), foreignQuote.old.id)).toBe(403);
    expect(await attempt(orderRoute(), foreignPart.old.id)).toBe(404);
    expect(await attempt(customerRoute(), foreignPart.old.id)).toBe(404);
    expect(await attempt(quoteRoute(), ownPart.old.id)).toBe(400);
    expect(await attempt(orderRoute(), ownQuotePart.old.id)).toBe(400);
    expect(await attempt({ type: "order", orderId: 1, customerId: null }, ownPart.old.id)).toBe(400);
    expect(await attempt(quoteRoute(), randomUUID())).toBe(404);
    for (const { old } of [foreignQuote, foreignPart, ownPart, ownQuotePart]) {
      expect(await objectExists(old.s3Key)).toBe(true);
    }
  });
});

describe("deleting a technical drawing", () => {
  it.each(["quote", "order"] as const)("removes the drawing and its thumbnail from the %s, not its neighbour", async (page) => {
    const drawing = await addDrawing(page, mine);
    const neighbour = await addDrawing(page, mine);
    const answer = await submit(page === "quote" ? quoteRoute() : orderRoute(), {
      operation: "deleteTechnicalDrawing",
      drawingId: drawing.id,
      quotePartId: mine.quotePartId,
      partId: mine.partId,
    });
    expect(answer).toEqual({ status: 200, body: { success: true } });
    expect(await attachmentExists(drawing.id)).toBe(false);
    expect(await objectExists(drawing.key)).toBe(false);
    expect(await objectExists(drawing.thumbnail)).toBe(false);
    expect(await attachmentExists(neighbour.id)).toBe(true);
    expect(await objectExists(neighbour.key)).toBe(true);
    if (page === "quote") expect(await eventTypesFor(String(mine.quoteId))).toContain("part_drawing_deleted");
  });

  it.each(["quote", "order"] as const)("refuses a drawing of another part, or another owner's part (%s)", async (page) => {
    const foreign = await addDrawing(page, other);
    const route = page === "quote" ? quoteRoute() : orderRoute();
    for (const owner of [mine, other]) {
      const answer = await submit(route, {
        operation: "deleteTechnicalDrawing",
        drawingId: foreign.id,
        quotePartId: owner.quotePartId,
        partId: owner.partId,
      });
      expect(answer?.status).toBe(404);
    }
    expect(await attachmentExists(foreign.id)).toBe(true);
    expect(await objectExists(foreign.key)).toBe(true);
  });

  it("a second click on delete answers 404 instead of failing", async () => {
    const drawing = await addDrawing("quote", mine);
    const once = () =>
      deleteQuotePartDrawing(drawing.id, mine.quotePartId, mine.quoteId, {}, { quoteId: mine.quoteId });
    expect(await once()).toEqual({ ok: true });
    expect(await once()).toMatchObject({ ok: false, status: 404 });
  });

  it("takes the drawing off the part even when storage is down", async () => {
    const drawing = await addDrawing("quote", mine);
    const send = vi.spyOn(S3Client.prototype, "send").mockRejectedValue(new Error("S3 is down") as never);
    const answer = await submit(quoteRoute(), {
      operation: "deleteTechnicalDrawing",
      drawingId: drawing.id,
      quotePartId: mine.quotePartId,
    });
    send.mockRestore();
    expect(answer?.status).toBe(200);
    expect(await attachmentExists(drawing.id)).toBe(false);
  });

  it("refuses to delete a protected drawing and keeps its file", async () => {
    const drawing = await addDrawing("quote", mine, { isProtected: true });
    looseAttachments.push(drawing.id);
    const answer = await submit(quoteRoute(), {
      operation: "deleteTechnicalDrawing",
      drawingId: drawing.id,
      quotePartId: mine.quotePartId,
    });
    expect(answer?.status).not.toBe(200);
    expect(await objectExists(drawing.key)).toBe(true);
  });
});
