/** Serial: the right to upload CAD revisions comes from shared feature flags. */
import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { eventLogs, featureFlags, orderLineItems, orders, parts, quoteLineItems, quoteParts, quotes } from "~/lib/db/schema";
import { FEATURE_FLAGS } from "~/lib/featureFlags";
import * as partRestore from "~/routes/_protected.parts.$partId.restore";
import * as partRevise from "~/routes/_protected.parts.$partId.revise";
import * as partVersions from "~/routes/_protected.parts.$partId.versions";
import * as quoteDetail from "~/routes/_protected.quotes.$quoteId";
import * as quoteRestore from "~/routes/_protected.quote-parts.$quotePartId.restore";
import * as quoteRevise from "~/routes/_protected.quote-parts.$quotePartId.revise";
import * as quoteVersions from "~/routes/_protected.quote-parts.$quotePartId.versions";
import { mockServices } from "~/test/mocks/server";
import { backendPid, waitUntilBlocking } from "~/test/quotes-fixtures";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";
import { fetchSigned, routeRecords, storedText, storeText } from "~/test/route-records";

const { sendCadConversionJob } = vi.hoisted(() => {
  process.env.CONVERSION_API_URL = "http://conversion.test";
  return { sendCadConversionJob: vi.fn(async () => "job-1") };
});
vi.mock("~/lib/queue/producer.server", () => ({ sendCadConversionJob }));

mockServices();
const records = routeRecords();
type Role = "admin" | "dev" | "user";

const { CAD_REVISIONS_ALL: ALL, CAD_REVISIONS_ADMIN: ADMIN, CAD_REVISIONS_DEV: DEV } = FEATURE_FLAGS;
const KEYS = [ALL, ADMIN, DEV];
let saved: Array<typeof featureFlags.$inferSelect> = [];

async function allow(...enabled: string[]) {
  await db.delete(featureFlags).where(inArray(featureFlags.key, KEYS));
  await db.insert(featureFlags).values(KEYS.map((key) => ({ key, name: key, enabled: enabled.includes(key) })));
}

beforeAll(async () => {
  await seedStaff();
  saved = await db.select().from(featureFlags).where(inArray(featureFlags.key, KEYS));
});
beforeEach(async () => {
  sendCadConversionJob.mockClear();
  await allow(ALL);
});
afterAll(async () => {
  await db.delete(featureFlags).where(inArray(featureFlags.key, KEYS));
  if (saved.length) await db.insert(featureFlags).values(saved);
  await records.cleanup();
});

const file = (text: string, name: string) => new File([text], name, { type: "application/octet-stream" });

const kinds = {
  "order part": {
    entityType: "part", folder: "parts", param: "partId",
    revise: partRevise.action, restore: partRestore.action, versions: partVersions.loader,
    async create(values: { partFileUrl?: string; partMeshUrl?: string }) {
      return (await records.part((await records.customer()).id, values)).id;
    },
    read: async (id: string) => {
      const [row] = await db.select().from(parts).where(eq(parts.id, id));
      return { cad: row.partFileUrl, mesh: row.partMeshUrl, status: row.meshConversionStatus, page: { type: "customer", id: row.customerAccountId! } };
    },
  },
  "quote part": {
    entityType: "quote_part", folder: "quote-parts", param: "quotePartId",
    revise: quoteRevise.action, restore: quoteRestore.action, versions: quoteVersions.loader,
    async create(values: { partFileUrl?: string; partMeshUrl?: string }) {
      const quote = await records.quote((await records.customer()).id);
      return (await records.quotePart(quote.id, values)).id;
    },
    read: async (id: string) => {
      const [row] = await db.select().from(quoteParts).where(eq(quoteParts.id, id));
      return { cad: row.partFileUrl, mesh: row.partMeshUrl, status: row.conversionStatus, page: { type: "quote", id: String(row.quoteId) } };
    },
  },
} as const;
type Kind = (typeof kinds)[keyof typeof kinds];
type VersionRow = { id: string; version: number; isCurrentVersion: boolean; fileName: string; downloadUrl: string; uploadedByEmail: string | null; notes: string | null };

function using(kind: Kind) {
  const call = (action: Kind["revise"] | Kind["restore"], id: string, form: Record<string, string | Blob>, as: Role) =>
    callAction(action, `/${kind.folder}/${id}`, { as, params: { [kind.param]: id }, form });
  return {
    revise: (id: string, cad: File | null, as: Role = "user", notes = "") =>
      call(kind.revise, id, cad ? { file: cad, notes } : { notes: new Blob(["x"]) }, as),
    restore: (id: string, versionId: string, as: Role = "user") => call(kind.restore, id, { versionId }, as),
    async versions(id: string): Promise<VersionRow[]> {
      const response = await callLoader(kind.versions, `/${kind.folder}/${id}/versions`, { as: "user", params: { [kind.param]: id } });
      return (await response.json()).versions;
    },
    /** A part whose original CAD is stored under a plain key, as the quote page saves it. */
    async withCad(text = "rev A", name = "bracket.step") {
      const key = await storeText(`${kind.folder}/${randomUUID()}/source/${name}`, text);
      const mesh = await storeText(`${kind.folder}/${randomUUID()}/mesh/bracket.glb`, "mesh A");
      return { id: await kind.create({ partFileUrl: key, partMeshUrl: mesh }), key, mesh };
    },
  };
}

it("an accepted quote's CAD can be neither revised nor rolled back", async () => {
  const kind = kinds["quote part"];
  const routes = using(kind);
  const { id } = await routes.withCad();
  await routes.revise(id, file("rev B", "bracket.step"));
  const before = await kind.read(id);
  const [original] = (await routes.versions(id)).filter((version) => version.version === 1);
  await db.update(quotes).set({ status: "Accepted" }).where(eq(quotes.id, Number(before.page.id)));

  for (const response of [await routes.revise(id, file("rev C", "bracket.step")), await routes.restore(id, original.id)]) {
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/accepted/);
  }
  expect(await kind.read(id)).toEqual(before);
  expect(await routes.versions(id)).toHaveLength(2);
});

it("a CAD upload that is still running when the quote is accepted changes nothing", async () => {
  const kind = kinds["quote part"];
  const routes = using(kind);
  const { id } = await routes.withCad();
  const before = await kind.read(id);
  let revising!: ReturnType<typeof routes.revise>;
  await db.transaction(async (tx) => {
    await tx.update(quotes).set({ status: "Accepted" }).where(eq(quotes.id, Number(before.page.id)));
    revising = routes.revise(id, file("rev B", "bracket.step"));
    await waitUntilBlocking(await backendPid(tx));
  });
  expect((await revising).status).toBe(400);
  expect(await kind.read(id)).toEqual(before);
});

describe.each(Object.entries(kinds))("CAD revisions of an %s", (_name, kind) => {
  const routes = using(kind);

  it("keeps the original as v1, makes the upload current and converts it", async () => {
    const { id, key, mesh } = await routes.withCad();
    const response = await routes.revise(id, file("rev B", "bracket rev B.step"), "user", "Longer slot");
    expect(await response.json()).toMatchObject({ success: true, version: 2 });

    const state = await kind.read(id);
    expect(await storedText(state.cad)).toBe("rev B");
    expect(state).toMatchObject({ mesh: null, status: "queued" });
    expect(await storedText(mesh)).toBeNull();
    expect(sendCadConversionJob).toHaveBeenCalledWith(expect.objectContaining({ entityType: kind.entityType, entityId: id }));

    const versions = (await routes.versions(id)).sort((a, b) => a.version - b.version);
    expect(versions).toMatchObject([
      { version: 1, isCurrentVersion: false, fileName: "bracket.step" },
      { version: 2, isCurrentVersion: true, fileName: "bracket rev B.step", uploadedByEmail: "user@staff.example", notes: "Longer slot" },
    ]);
    expect(await Promise.all(versions.map((version) => fetchSigned(version.downloadUrl)))).toEqual(["rev A", "rev B"]);
    expect(await storedText(key)).toBe("rev A");
  });

  it("keeps every revision when the file name never changes", async () => {
    const { id } = await routes.withCad();
    await routes.revise(id, file("rev B", "bracket.step"));
    await routes.revise(id, file("rev C", "bracket.step"));
    const versions = (await routes.versions(id)).sort((a, b) => a.version - b.version);
    expect(await Promise.all(versions.map((version) => fetchSigned(version.downloadUrl)))).toEqual(["rev A", "rev B", "rev C"]);
  });

  it("keeps every upload when several people revise at once under one name", async () => {
    const { id } = await routes.withCad();
    const texts = ["rev B", "rev C", "rev D"];
    await Promise.all(texts.map((text) => routes.revise(id, file(text, "bracket.step"))));
    const versions = await routes.versions(id);
    const contents = await Promise.all(versions.map((version) => fetchSigned(version.downloadUrl)));
    expect([...contents].sort()).toEqual(["rev A", ...texts]);
    const current = versions.findIndex((version) => version.isCurrentVersion);
    expect(await storedText((await kind.read(id)).cad)).toBe(contents[current]);
  });

  it("restores an older revision and can go forward again", async () => {
    const { id } = await routes.withCad();
    await routes.revise(id, file("rev B", "b.step"));
    const [first] = (await routes.versions(id)).filter((version) => version.version === 1);
    expect(await (await routes.restore(id, first.id)).json()).toEqual({ success: true, restoredVersion: 1 });
    expect(await storedText((await kind.read(id)).cad)).toBe("rev A");
    const now = await routes.versions(id);
    expect(now.filter((version) => version.isCurrentVersion).map((version) => version.version)).toEqual([1]);
    const second = now.find((version) => version.version === 2)!;
    await routes.restore(id, second.id);
    expect(await storedText((await kind.read(id)).cad)).toBe("rev B");
    const [event] = await db.select().from(eventLogs)
      .where(and(eq(eventLogs.entityType, kind.entityType), eq(eventLogs.entityId, id), eq(eventLogs.eventType, "cad_version_restored")))
      .orderBy(desc(eventLogs.createdAt)).limit(1);
    expect(event).toMatchObject({ metadata: { fromVersion: 1, toVersion: 2 }, userEmail: "user@staff.example" });

    const { page } = await kind.read(id);
    const timeline = await db.select().from(eventLogs)
      .where(and(eq(eventLogs.entityType, page.type), eq(eventLogs.entityId, page.id))).orderBy(asc(eventLogs.createdAt));
    expect(timeline.filter((entry) => entry.eventType.startsWith("cad_"))).toMatchObject([
      { eventType: "cad_revision_uploaded", metadata: { version: 2, fileName: "b.step" } },
      { eventType: "cad_version_restored", metadata: { fromVersion: 2, toVersion: 1 } },
      { eventType: "cad_version_restored", metadata: { fromVersion: 1, toVersion: 2 } },
    ]);
  });

  it("refuses to restore the current revision, another part's revision, or none", async () => {
    const [mine, other] = [await routes.withCad(), await routes.withCad("other")];
    const [current] = await routes.versions(mine.id);
    const [theirs] = await routes.versions(other.id);
    for (const [partId, versionId, status, reason] of [
      [mine.id, current.id, 400, /already the current/],
      [mine.id, theirs.id, 403, /does not belong/],
      [mine.id, randomUUID(), 404, /version not found/i],
      [mine.id, "", 400, /required/],
      [randomUUID(), theirs.id, 404, /part not found/i],
    ] as const) {
      const response = await routes.restore(partId, versionId);
      expect(response.status).toBe(status);
      expect((await response.json()).error).toMatch(reason);
    }
    expect((await kind.read(mine.id)).cad).toBe(mine.key);
  });

  it.each([["bracket.stl"], ["bracket.pdf"], ["bracket.step.exe"], ["bracket"]])("refuses %s and keeps the current CAD", async (name) => {
    const { id, key } = await routes.withCad();
    expect((await routes.revise(id, file("x", name))).status).toBe(400);
    expect((await kind.read(id)).cad).toBe(key);
  });

  it("refuses an empty upload, a missing file and a part that does not exist", async () => {
    const { id, key } = await routes.withCad();
    expect((await routes.revise(id, file("", "a.step"))).status).toBe(400);
    expect((await routes.revise(id, null)).status).toBe(400);
    expect((await routes.revise(randomUUID(), file("x", "a.step"))).status).toBe(404);
    expect((await routes.restore(randomUUID(), randomUUID())).status).toBe(404);
    expect(await kind.read(id)).toMatchObject({ cad: key });
  });

  it.each([
    [[], []],
    [[DEV], ["dev"]],
    [[ADMIN], ["dev", "admin"]],
    [[ALL], ["dev", "admin", "user"]],
  ] as Array<[string[], Role[]]>)("with %j switched on, only %j may revise or restore", async (enabled, allowed) => {
    await allow(...enabled);
    const { id } = await routes.withCad();
    const [version] = await routes.versions(id);
    for (const role of ["dev", "admin", "user"] as const) {
      const may = allowed.includes(role);
      expect([role, (await routes.revise(id, file("x", "wrong.txt"), role)).status]).toEqual([role, may ? 400 : 403]);
      expect([role, (await routes.restore(id, version.id, role)).status]).toEqual([role, may ? 400 : 403]);
    }
  });
});

describe("revisions and the order", () => {
  it("a revision uploaded under the same file name is the CAD the order gets", async () => {
    const customer = await records.customer();
    const quote = await records.quote(customer.id);
    const onQuote = (form: Record<string, string | Blob>) =>
      callAction(quoteDetail.action, `/quotes/${quote.id}`, { as: "user", params: { quoteId: String(quote.id) }, form });
    await onQuote({ intent: "addLineItem", name: "Bracket", quantity: "1", unitPrice: "100", file: file("rev A", "bracket.step") });
    const [line] = await db.select().from(quoteLineItems).where(eq(quoteLineItems.quoteId, quote.id));
    const revised = await using(kinds["quote part"]).revise(line.quotePartId!, file("rev B", "bracket.step"));
    expect(revised.status).toBe(200);
    await db.update(quoteParts).set({ conversionStatus: "completed" }).where(eq(quoteParts.id, line.quotePartId!));
    await db.update(quotes).set({ status: "Sent" }).where(eq(quotes.id, quote.id));

    await onQuote({ intent: "updateStatus", status: "Accepted" });
    const [order] = await db.select().from(orders).where(eq(orders.customerAccountId, customer.id));
    const [ordered] = await db.select().from(orderLineItems).where(eq(orderLineItems.orderId, order.id));
    expect(await storedText((await kinds["order part"].read(ordered.partId!)).cad)).toBe("rev B");
  });

  it("revising a part uploaded on the customer page keeps its original CAD downloadable", async () => {
    const routes = using(kinds["order part"]);
    const key = await storeText(`orders/${randomUUID()}/part.step`, "original");
    const id = await kinds["order part"].create({ partFileUrl: `/attachments/s3/${key}` });
    await routes.revise(id, file("rev B", "b.step"));
    const original = (await routes.versions(id)).find((version) => version.version === 1)!;
    expect(await fetchSigned(original.downloadUrl)).toBe("original");
  });

  it("the version list of a drawing-only part does not count the placeholder model as its CAD", async () => {
    const placeholder = await storeText(`placeholder/${randomUUID()}.step`, "placeholder");
    const id = await kinds["quote part"].create({ partFileUrl: placeholder });
    await db.update(quoteParts).set({ specifications: { usesPlaceholderCad: true, primarySource: "drawing_only" } }).where(eq(quoteParts.id, id));
    expect(await using(kinds["quote part"]).versions(id)).toEqual([]);
  });

  it("the first real CAD on a drawing-only part replaces the placeholder", async () => {
    const placeholder = await storeText(`placeholder/${randomUUID()}.step`, "placeholder");
    const id = await kinds["quote part"].create({ partFileUrl: placeholder });
    await db.update(quoteParts).set({ specifications: { usesPlaceholderCad: true, primarySource: "drawing_only", notes: "keep" } }).where(eq(quoteParts.id, id));
    await using(kinds["quote part"]).revise(id, file("real", "real.step"));
    const [row] = await db.select().from(quoteParts).where(eq(quoteParts.id, id));
    expect(await storedText(row.partFileUrl)).toBe("real");
    expect(row.specifications).toMatchObject({ usesPlaceholderCad: false, primarySource: "cad", notes: "keep" });
    expect(await storedText(placeholder)).toBe("placeholder");
    expect((await using(kinds["quote part"]).versions(id)).map((version) => version.version)).toEqual([1]);
  });
});
