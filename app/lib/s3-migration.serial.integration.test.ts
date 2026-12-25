/** Owns every quote part under the old `quotes/` folder, and a bucket of its own. */
import "~/test/unlocked-stage";
import { randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { cadState, cleanupParts, seedParts, type SeededParts } from "~/test/services-parts";
import { ensureTestBucket, objectExists, putObject } from "~/test/services-s3";

import { db } from "./db";
import { quoteParts } from "./db/schema";
import {
  cleanupDeprecatedQuotesFolder,
  consolidateQuoteFiles,
  getMigrationStatus,
  listDeprecatedQuoteFiles,
} from "./s3-migration.server";
import { deleteFile, downloadFile } from "./s3.server";

vi.hoisted(() => {
  process.env.S3_BUCKET = "services-migration";
});

let seeds: SeededParts[] = [];
const partAt = async (partFileUrl: string) => {
  const seeded = await seedParts({ partFileUrl });
  seeds.push(seeded);
  return seeded.quotePartId;
};

beforeAll(ensureTestBucket);
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupParts(seeds);
  seeds = [];
  for (const { key } of (await listDeprecatedQuoteFiles()).files) await deleteFile(key);
});
afterAll(() => cleanupParts(seeds));

describe("moving quote files out of the old folder", () => {
  it("moves each file under its part and removes the old copy", async () => {
    const old = await putObject(`quotes/${randomUUID()}.step`, "cad");
    const untouched = await putObject(`quote-parts/${randomUUID()}/source/a.step`);
    const id = await partAt(old);

    const result = await consolidateQuoteFiles();
    expect(result).toMatchObject({ success: true, filesMoved: 1 });
    const { cad } = await cadState("quote_part", id);
    expect(cad).toMatch(new RegExp(`^quote-parts/${id}/source/\\d+-[0-9a-f-]+\\.step$`));
    expect((await downloadFile(cad!)).toString()).toBe("cad");
    expect(await objectExists(old)).toBe(false);
    expect(await objectExists(untouched)).toBe(true);
  });

  it("leaves the part alone when its file is missing, and says so", async () => {
    const id = await partAt("quotes/gone.step");
    const result = await consolidateQuoteFiles();
    expect(result.errors).toContain("File not found in S3: quotes/gone.step");
    expect((await cadState("quote_part", id)).cad).toBe("quotes/gone.step");
  });

  it("keeps the old file and the old reference when the copy fails", async () => {
    const old = await putObject(`quotes/${randomUUID()}.step`);
    const id = await partAt(old);
    const send = S3Client.prototype.send;
    vi.spyOn(S3Client.prototype, "send").mockImplementation(function (this: S3Client, ...args: unknown[]) {
      if (args[0]?.constructor.name === "CopyObjectCommand") return Promise.reject(new Error("SlowDown"));
      return (send as (...rest: unknown[]) => unknown).apply(this, args) as never;
    } as never);
    expect(await consolidateQuoteFiles()).toMatchObject({ success: false, filesMoved: 0 });
    expect(await objectExists(old)).toBe(true);
    expect((await cadState("quote_part", id)).cad).toBe(old);
  });

  it.fails("BUG: when two quote parts share an old file, the second one loses it", async () => {
    const old = await putObject(`quotes/${randomUUID()}.step`, "cad");
    const ids = [await partAt(old), await partAt(old)];
    await consolidateQuoteFiles();
    for (const id of ids) expect(await objectExists((await cadState("quote_part", id)).cad!)).toBe(true);
  });
});

describe("emptying the old folder", () => {
  it("refuses while a quote part still points into it", async () => {
    const old = await putObject(`quotes/${randomUUID()}.step`);
    await partAt(old);
    expect(await cleanupDeprecatedQuotesFolder()).toMatchObject({ success: false, filesMoved: 0 });
    expect(await objectExists(old)).toBe(true);
    expect(await getMigrationStatus()).toMatchObject({ deprecatedFilesCount: 1, quotesPartsWithOldPaths: 1 });
  });

  it("deletes only the old folder", async () => {
    const orphan = await putObject(`quotes/${randomUUID()}.step`);
    const similar = await putObject(`quotes-archive/${randomUUID()}.step`);
    expect(await cleanupDeprecatedQuotesFolder()).toMatchObject({ success: true, filesMoved: 1 });
    expect(await objectExists(orphan)).toBe(false);
    expect(await objectExists(similar)).toBe(true);
  });

  it.fails("BUG: it deletes files that order parts, or full-URL quote parts, still use", async () => {
    const orderCad = await putObject(`quotes/${randomUUID()}.step`);
    const quoteCad = await putObject(`quotes/${randomUUID()}.step`);
    const seeded = await seedParts({ partFileUrl: orderCad });
    seeds.push(seeded);
    await db
      .update(quoteParts)
      .set({ partFileUrl: `https://s3.example/services-migration/${quoteCad}` })
      .where(eq(quoteParts.id, seeded.quotePartId));
    await cleanupDeprecatedQuotesFolder();
    expect([await objectExists(orderCad), await objectExists(quoteCad)]).toEqual([true, true]);
  });
});
