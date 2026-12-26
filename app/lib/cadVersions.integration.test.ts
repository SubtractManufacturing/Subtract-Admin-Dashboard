import { afterAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

import {
  backfillExistingCadFile,
  createCadVersion,
  deleteCadVersion,
  getCadVersionById,
  getCadVersionCount,
  getCadVersions,
  getCurrentCadVersion,
  getLatestVersionNumber,
  restoreVersion,
} from "./cadVersions";
import { getFileInfo, uploadFile } from "./s3.server";
import { createOrdersFixture } from "~/test/orders-fixture";

const fixture = createOrdersFixture("cad");
afterAll(() => fixture.cleanup());

const file = (name: string) => ({
  s3Key: `parts/${fixture.tag}/${randomUUID()}/${name}`,
  fileName: name,
  fileSize: 10,
  contentType: "application/step",
});
async function seed(count: number) {
  const user = await fixture.user();
  const part = await fixture.part();
  const versions = [];
  for (let i = 1; i <= count; i += 1) {
    versions.push(await createCadVersion("part", part.id, file(`v${i}.step`), user.id, user.email));
  }
  return { user, part, versions };
}
const currents = async (id: string) =>
  (await getCadVersions("part", id)).filter((v) => v.isCurrentVersion).map((v) => v.version);

describe("CAD versions", () => {
  it("numbers uploads and makes only the newest current", async () => {
    const { part, user } = await seed(3);
    expect((await getCadVersions("part", part.id)).map((v) => v.version)).toEqual([3, 2, 1]);
    expect(await currents(part.id)).toEqual([3]);
    expect(await getCurrentCadVersion("part", part.id)).toMatchObject({
      fileName: "v3.step",
      uploadedBy: user.id,
      uploadedByEmail: user.email,
    });
    expect(await getLatestVersionNumber("part", part.id)).toBe(3);
  });

  it("keeps parts and quote parts with the same id apart", async () => {
    const { part } = await seed(2);
    expect(await getCadVersionCount("quote_part", part.id)).toBe(0);
    expect(await getCurrentCadVersion("quote_part", part.id)).toBeUndefined();
    expect(await getLatestVersionNumber("quote_part", part.id)).toBe(0);
  });

  it("makes a restored version the only current one, and the next upload still gets a new number", async () => {
    const { part, user, versions } = await seed(2);
    expect((await restoreVersion(versions[0].id)).isCurrentVersion).toBe(true);
    expect(await currents(part.id)).toEqual([1]);
    const next = await createCadVersion("part", part.id, file("v3.step"), user.id, user.email);
    expect(next.version).toBe(3);
    expect(await currents(part.id)).toEqual([3]);
    await expect(restoreVersion(randomUUID())).rejects.toThrow("Version not found");
    expect(await currents(part.id)).toEqual([3]);
  });

  it("removes an old version with its stored file and logs it", async () => {
    const { part, user, versions } = await seed(2);
    const old = versions[0];
    await uploadFile({ key: old.s3Key, buffer: Buffer.from("step"), contentType: "application/step", fileName: "v1.step" });
    expect(await deleteCadVersion(old.id, user.id, user.email)).toEqual({ ok: true });
    expect(await getCadVersionById(old.id)).toBeUndefined();
    await expect(getFileInfo(old.s3Key)).rejects.toThrow();
    expect(await fixture.events("part", part.id)).toEqual([
      expect.objectContaining({
        eventType: "cad_version_deleted",
        title: "CAD version v1 deleted",
        userId: user.id,
        metadata: expect.objectContaining({ version: 1, fileName: "v1.step" }),
      }),
    ]);
  });

  it("never deletes the current version", async () => {
    const { user, versions } = await seed(1);
    expect(await deleteCadVersion(versions[0].id, user.id, user.email)).toMatchObject({ ok: false, status: 400 });
    expect(await getCadVersionById(versions[0].id)).toBeDefined();
    expect(await deleteCadVersion(randomUUID(), user.id, user.email)).toMatchObject({ ok: false, status: 404 });
  });

  it("records a pre-history file as version 1 once, so the first revision becomes version 2", async () => {
    const user = await fixture.user();
    const part = await fixture.part();
    expect(await backfillExistingCadFile("part", part.id, null)).toBeNull();
    const existing = { s3Key: "parts/legacy/old.step", fileName: "old.step" };
    expect(await backfillExistingCadFile("part", part.id, existing)).toMatchObject({
      version: 1,
      isCurrentVersion: true,
      uploadedBy: null,
      contentType: "application/octet-stream",
    });
    expect(await backfillExistingCadFile("part", part.id, existing)).toBeNull();
    expect((await createCadVersion("part", part.id, file("new.step"), user.id, user.email)).version).toBe(2);
    expect(await currents(part.id)).toEqual([2]);
  });

  it("numbers the uploads of people who revise a part at once, and keeps one current", async () => {
    const { part, user } = await seed(1);
    await Promise.all(
      ["a.step", "b.step", "c.step"].map((name) => createCadVersion("part", part.id, file(name), user.id, user.email)),
    );
    expect((await getCadVersions("part", part.id)).map((v) => v.version)).toEqual([4, 3, 2, 1]);
    expect(await currents(part.id)).toHaveLength(1);
  });
});

it("still removes the version row when the stored file cannot be deleted", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { user, part, versions } = await seed(2);
  const { S3Client } = await import("@aws-sdk/client-s3");
  const send = vi.spyOn(S3Client.prototype, "send").mockRejectedValue(new Error("s3 down") as never);
  expect(await deleteCadVersion(versions[0].id, user.id, user.email)).toEqual({ ok: true });
  expect(await getCadVersionCount("part", part.id)).toBe(1);
  send.mockRestore();
  log.mockRestore();
});
