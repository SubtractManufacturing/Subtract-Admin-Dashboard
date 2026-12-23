import "~/test/unlocked-stage";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  createTestCustomer,
  createTestVendor,
  deleteTestOrganizations,
} from "~/test/seed-organizations";
import { db } from "~/lib/db";
import { requireVendorPortal } from "./gate.server";
import { loadJobs } from "./jobs.server";
import { loader } from "~/routes/v.$accountId.jobs.$orderNumber_.files.$fileId";
import { downloadFromS3 } from "~/lib/s3.server";
import { eq, inArray } from "drizzle-orm";
import {
  accounts,
  orders,
  orderLineItems,
  parts,
  vendors,
  attachments,
  partDrawings,
  cadFileVersions,
} from "~/lib/db/schema";

vi.mock("~/lib/auth.server", () => ({
  requireStaff: async (request: Request) => {
    const role = request.headers.get("role");
    if (!role) throw new Response(null, { status: 302 });
    return {
      actor: { kind: "staff", userId: "test", role },
      // remix-serve uses a Headers polyfill without getSetCookie.
      headers: Object.defineProperty(
        new Headers({ "Set-Cookie": "refresh=1" }),
        "getSetCookie",
        { value: undefined },
      ),
    };
  },
}));
const request = (role = "Dev") =>
  new Request("https://example.org/", { headers: { role } });
const orgs: string[] = [];
let a: string, b: string, customer: string, archived: string;
beforeAll(async () => {
  async function account(displayName: string, create = createTestVendor) {
    const record = await create({ displayName });
    orgs.push(record.organizationId);
    return record.id;
  }
  a = await account("Shop A");
  b = await account("Shop B");
  customer = await account("PRIVATE customer", createTestCustomer);
  archived = await account("Archived shop");
  await db
    .update(accounts)
    .set({ isArchived: true })
    .where(eq(accounts.id, archived));
});
afterAll(async () => {
  await db
    .delete(orderLineItems)
    .where(inArray(orderLineItems.orderId, orderIds));
  await db.delete(orders).where(inArray(orders.id, orderIds));
  await db.delete(parts).where(inArray(parts.id, partIds));
  if (legacyId) await db.delete(vendors).where(eq(vendors.id, legacyId));
  await deleteTestOrganizations(orgs);
});
it("scopes a Dev to an active vendor and keeps refresh headers", async () => {
  const gate = await requireVendorPortal(request(), a);
  expect(gate.actor).toEqual({
    kind: "vendor",
    vendorAccountId: a,
    userId: "test",
  });
  expect(gate.headers.get("Set-Cookie")).toBe("refresh=1");
  for (const id of [archived, customer, undefined, "bad", crypto.randomUUID()])
    await expect(requireVendorPortal(request(), id)).rejects.toMatchObject({
      status: 404,
    });
  for (const role of ["Admin", "User"])
    await expect(requireVendorPortal(request(role), a)).rejects.toMatchObject({
      status: 404,
    });
  await expect(requireVendorPortal(request(""), b)).rejects.toMatchObject({
    status: 302,
  });
});

const prefix = crypto.randomUUID();
const number = (name: string) => prefix + name;
const actor = (vendorAccountId: string) => ({
  kind: "vendor" as const,
  userId: "dev",
  vendorAccountId,
});
const orderIds: number[] = [];
const partIds: string[] = [];
let legacyId: number;
const current = [
  "Pending",
  "Waiting_For_Shop_Selection",
  "In_Production",
  "In_Inspection",
] as const;
const past = ["Shipped", "Delivered", "Completed", "Cancelled"] as const;

beforeAll(async () => {
  const [legacy] = await db
    .insert(vendors)
    .values({ displayName: "Legacy" })
    .returning();
  legacyId = legacy.id;
  const [open, other, own, ...rest] = await db
    .insert(orders)
    .values([
      {
        orderNumber: number("open"),
        status: "Waiting_For_Shop_Selection",
        customerAccountId: customer,
        totalPrice: "999987.65",
        notes: "PRIVATE notes",
        poNumber: "PRIVATE PO",
        leadTime: 4,
        vendorPay: "340.00",
      },
      { orderNumber: number("other"), vendorAccountId: b },
      { orderNumber: number("own"), vendorAccountId: a },
      {
        orderNumber: number("legacy"),
        status: "Waiting_For_Shop_Selection",
        vendorId: legacy.id,
      },
      ...[...current, ...past, "Archived" as const].map((status) => ({
        orderNumber: number(status),
        vendorAccountId: a,
        status,
      })),
    ])
    .returning();
  orderIds.push(...[open, other, own, ...rest].map((o) => o.id));
  const models = await db
    .insert(parts)
    .values(
      ["Bracket", "Other", "Own", "Removed"].map((partName) => ({
        partName,
        notes: "PRIVATE part",
        partFileUrl: "hidden/" + partName + ".step",
        partMeshUrl: "hidden/info.glb",
        meshConversionStatus: "completed",
        thumbnailUrl: "hidden/info.png",
      })),
    )
    .returning();
  partIds.push(...models.map((p) => p.id));
  const line = {
    orderId: open.id,
    quantity: 2,
    unitPrice: "88776.54",
    notes: "PRIVATE line",
    description: "PRIVATE description",
  };
  await db.insert(orderLineItems).values([
    { ...line, partId: partIds[0] },
    { ...line, partId: partIds[0], quantity: 3 },
    { ...line, name: "Loose" },
    { ...line, isArchived: true, partId: partIds[3] },
    { ...line, orderId: other.id, partId: partIds[1] },
    { ...line, orderId: own.id, partId: partIds[2] },
  ]);
});
it("keeps assignments isolated, excludes archives, and projects only shop data", async () => {
  const jobs = await loadJobs(actor(a), { view: "board" });
  const scoped = jobs.filter((j) => j.orderNumber.startsWith(prefix));
  expect(scoped).toHaveLength(1);
  expect(scoped[0].parts[0].mesh?.format).toBe("glb");
  expect(scoped[0]).toMatchObject({
    orderNumber: number("open"),
    leadTime: 4,
    vendorPay: "340.00",
    quantity: 7,
    parts: [
      { name: "Bracket", quantity: 2 },
      { name: "Bracket", quantity: 3 },
      { name: "Loose", quantity: 2 },
    ],
  });
  const active = await loadJobs(actor(a), { view: "current" });
  const history = await loadJobs(actor(a), { view: "past" });
  expect(active.map((j) => j.orderNumber).sort()).toEqual(
    [...current, "own"].map(number).sort(),
  );
  expect(active.filter((j) => j.status === "Assigned")).toHaveLength(3);
  expect(history.map((j) => j.orderNumber).sort()).toEqual(
    past.map(number).sort(),
  );
  expect(history[0].parts).toEqual([]);
  expect(JSON.stringify([scoped, active, history])).not.toContain(customer);
  expect(JSON.stringify([scoped, active, history])).not.toMatch(
    /PRIVATE|88776\.54|999987\.65|hidden|Removed|customerAccountId|unitPrice|totalPrice|poNumber|notes|s3Key/i,
  );
  expect(await loadJobs(actor(a), { orderNumber: number("other") })).toEqual(
    [],
  );
  expect(await loadJobs(actor(b), { orderNumber: number("own") })).toEqual([]);
});

vi.mock("~/lib/s3.server", () => ({ downloadFromS3: vi.fn() }));
const file = (job: string, fileId: string) =>
  loader({
    request: request(),
    params: { accountId: a, orderNumber: number(job), fileId },
    context: {},
  });
it("checks the order and live lines before storage, including drawing links", async () => {
  const [drawing] = await db
    .insert(attachments)
    .values({
      s3Bucket: "bucket",
      s3Key: "private/key",
      fileName: "drawing.pdf",
      contentType: "application/pdf",
    })
    .returning();
  try {
    await db
      .insert(partDrawings)
      .values({ partId: partIds[0], attachmentId: drawing.id });
    await db
      .insert(cadFileVersions)
      .values({
        entityId: partIds[0],
        entityType: "part",
        isCurrentVersion: true,
        version: 1,
        fileName: "bracket.step",
        s3Key: "private/cad",
      });
    for (const [job, id] of [
      ["other", "cad-" + partIds[1]],
      ["open", "mesh-" + partIds[1]],
      ["open", "thumbnail-" + partIds[2]],
      ["open", "cad-" + partIds[3]],
      ["own", "drawing-" + drawing.id],
    ]) {
      await expect(file(job, id)).rejects.toMatchObject({ status: 404 });
    }
    expect(downloadFromS3).not.toHaveBeenCalled();
    vi.mocked(downloadFromS3).mockResolvedValue(Buffer.from("bytes"));
    const response = await file("open", "cad-" + partIds[0]);
    expect(downloadFromS3).toHaveBeenCalledWith("private/cad");
    expect(await response.text()).toBe("bytes");
    expect(response.headers.get("Set-Cookie")).toBe("refresh=1");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    await file("open", "drawing-" + drawing.id);
    expect(downloadFromS3).toHaveBeenCalledWith("private/key");
    vi.mocked(downloadFromS3).mockRejectedValueOnce(
      Object.assign(new Error("secret"), { name: "NoSuchKey" }),
    );
    await expect(file("own", "cad-" + partIds[2])).rejects.toMatchObject({
      status: 404,
    });
    expect(downloadFromS3).toHaveBeenCalledWith("hidden/Own.step");
  } finally {
    await db
      .delete(cadFileVersions)
      .where(eq(cadFileVersions.entityId, partIds[0]));
    await db
      .delete(partDrawings)
      .where(eq(partDrawings.attachmentId, drawing.id));
    await db.delete(attachments).where(eq(attachments.id, drawing.id));
  }
});
it("removes a posting as soon as a shop takes it", async () => {
  try {
    await db
      .update(orders)
      .set({ vendorAccountId: b })
      .where(eq(orders.id, orderIds[0]));
    expect(
      (await loadJobs(actor(a), { view: "board" })).some(
        (j) => j.orderNumber === number("open"),
      ),
    ).toBe(false);
    expect(
      (await loadJobs(actor(b), { view: "current" })).some(
        (j) => j.orderNumber === number("open"),
      ),
    ).toBe(true);
    await expect(file("open", "cad-" + partIds[0])).rejects.toMatchObject({
      status: 404,
    });
  } finally {
    await db
      .update(orders)
      .set({ vendorAccountId: null })
      .where(eq(orders.id, orderIds[0]));
  }
});
