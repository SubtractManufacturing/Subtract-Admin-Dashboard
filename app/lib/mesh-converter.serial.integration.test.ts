/** "Convert pending" works on every pending part, whoever created it. */
import "~/test/unlocked-stage";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { db } from "./db";
import { parts } from "./db/schema";
import { findPartsNeedingConversion, getConversionStats, handleBatchConversion } from "./mesh-converter.server";

const { sendCadConversionJob } = vi.hoisted(() => ({ sendCadConversionJob: vi.fn() }));
vi.mock("./queue/producer.server", () => ({ sendCadConversionJob }));

const marker = `batch-${randomUUID()}`;
let parked: string[] = [];

beforeAll(async () => {
  // Hide parts other tests left pending, and put them back afterwards.
  parked = (
    await db.update(parts).set({ meshConversionStatus: "parked" }).where(eq(parts.meshConversionStatus, "pending")).returning()
  ).map((part) => part.id);
});
beforeEach(async () => {
  sendCadConversionJob.mockReset().mockImplementation(async () => randomUUID());
  await db.delete(parts).where(eq(parts.notes, marker));
});
afterAll(async () => {
  await db.delete(parts).where(eq(parts.notes, marker));
  if (parked.length) await db.update(parts).set({ meshConversionStatus: "pending" }).where(inArray(parts.id, parked));
});

const addParts = async (count: number, partFileUrl: string | null) => {
  for (let i = 0; i < count; i++) await db.insert(parts).values({ partName: `P${i}`, notes: marker, partFileUrl });
};
const withStatus = async (status: string) =>
  (await db.select().from(parts).where(and(eq(parts.notes, marker), eq(parts.meshConversionStatus, status)))).length;

it("queues pending parts ten at a time until none are left", async () => {
  await addParts(12, "parts/x/source/a.step");
  expect(await handleBatchConversion("convert-pending")).toMatchObject({
    success: true,
    message: "Started conversion for 10 pending parts",
  });
  expect([await withStatus("queued"), await withStatus("pending")]).toEqual([10, 2]);
  expect((await getConversionStats()).pending).toBe(2);
  await handleBatchConversion("convert-pending");
  expect(await handleBatchConversion("convert-pending")).toMatchObject({ message: "No parts pending conversion" });
  expect(new Set(sendCadConversionJob.mock.calls.map(([job]) => job.entityId)).size).toBe(12);
});

it.fails("BUG: ten pending parts without a CAD file block 'convert pending' for every other part", async () => {
  await addParts(10, null);
  await addParts(1, "parts/x/source/a.step");
  for (let i = 0; i < 3; i++) await handleBatchConversion("convert-pending");
  expect((await findPartsNeedingConversion()).filter((part) => part.partFileUrl)).toEqual([]);
  expect(sendCadConversionJob).toHaveBeenCalledTimes(1);
});
