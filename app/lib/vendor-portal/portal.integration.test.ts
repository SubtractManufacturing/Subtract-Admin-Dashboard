import "~/test/unlocked-stage";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  createTestCustomer,
  createTestVendor,
  deleteTestOrganizations,
} from "~/test/seed-organizations";
import { db } from "~/lib/db";
import { unzipSync, strFromU8 } from "fflate";
import sharp from "sharp";
import { generatePdf } from "~/lib/pdf-generator.server";
vi.mock("~/lib/pdf-generator.server", () => ({ generatePdf: vi.fn() }));
import { jobPacket } from "./packet.server";
// Exercise audit persistence separately, without leaving access history fixtures.
vi.mock("./access-audit.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./access-audit.server")>()),
  logPortalAccess: vi.fn(),
}));
import { updateOrder } from "~/lib/orders";
import { getOrderAttachments } from "~/lib/attachments";
import {
  getActionItemCounts,
  getActionItemsForUser,
  markActionItemRead,
} from "~/lib/action-items.server";
import { getDashboardStats } from "~/lib/dashboard";
import { notifyNewActionItem } from "~/lib/action-item-discord.server";
vi.mock("~/lib/action-item-discord.server", () => ({
  notifyNewActionItem: vi.fn(),
}));
import {
  orderReservation,
  reserveJob,
  releaseReservation,
  ReservationConflict,
} from "~/lib/job-board/reservations.server";
import {
  action as dibs,
  loader as jobPage,
} from "~/routes/v.$accountId.jobs.$orderNumber";
import { requireVendorPortal } from "./gate.server";
import { loadJobs } from "./jobs.server";
import { loadJobDetails } from "./details.server";
import {
  listUpdates,
  markRead,
  replyToReport,
  unreadCount,
} from "./updates.server";
import { PurchaseOrderFailure } from "./purchase-order.server";
import {
  action as markNotice,
  loader as inbox,
} from "~/routes/v.$accountId.notifications";
import { loader } from "~/routes/v.$accountId.jobs.$orderNumber_.files.$fileId";
import { downloadFromS3, uploadFile, deleteFile } from "~/lib/s3.server";
import { and, eq, inArray } from "drizzle-orm";
import {
  accounts,
  users,
  eventLogs,
  orderAttachments,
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
      actor: { kind: "staff", userId: staffId, role },
      userDetails: {
        name: "Alex",
        email: "alex@example.org",
        role,
        id: "test",
      },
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
const staffId = crypto.randomUUID();
let a: string, b: string, customer: string, archived: string;
beforeAll(async () => {
  await db
    .insert(users)
    .values({ id: staffId, email: staffId + "@example.org", role: "Dev" });
  async function account(displayName: string, create = createTestVendor) {
    const record = await create({ displayName });
    orgs.push(record.organizationId);
    return record.id;
  }
  a = await account("Shop A");
  b = await account("Shop B");
  const recipient = await createTestCustomer({
    displayName: "Receiving Works",
    contactName: "Alex Smith",
    email: "private@example.org",
    shippingAddressLine1: "PRIVATE newer default",
  });
  customer = recipient.id;
  orgs.push(recipient.organizationId);
  archived = await account("Archived shop");
  await db
    .update(accounts)
    .set({ isArchived: true })
    .where(eq(accounts.id, archived));
});
afterAll(async () => {
  const files = await db
    .delete(orderAttachments)
    .where(inArray(orderAttachments.orderId, orderIds))
    .returning({ id: orderAttachments.attachmentId });
  if (files.length)
    await db.delete(attachments).where(
      inArray(
        attachments.id,
        files.map((file) => file.id),
      ),
    );
  await db
    .delete(eventLogs)
    .where(
      and(
        eq(eventLogs.entityType, "order"),
        inArray(eventLogs.entityId, orderIds.map(String)),
      ),
    );
  await db
    .delete(orderLineItems)
    .where(inArray(orderLineItems.orderId, orderIds));
  await db.delete(orders).where(inArray(orders.id, orderIds));
  await db.delete(parts).where(inArray(parts.id, partIds));
  if (legacyId) await db.delete(vendors).where(eq(vendors.id, legacyId));
  await deleteTestOrganizations(orgs);
  await db.delete(users).where(eq(users.id, staffId));
});
it("scopes a Dev to an active vendor and keeps refresh headers", async () => {
  const gate = await requireVendorPortal(request(), a);
  expect(gate.profile).toEqual({ name: "Alex", email: "alex@example.org" });
  expect(gate.vendor).toEqual({ id: a, name: "Shop A" });
  expect(gate.actor).toEqual({
    kind: "vendor",
    source: "staff",
    vendorAccountId: a,
    userId: staffId,
    email: "alex@example.org",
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
  source: "staff" as const,
  userId: staffId,
  email: "alex@example.org",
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
        addressSnapshotAt: new Date(),
        shippingSnapshot: {
          line1: "24 Shop Street",
          line2: null,
          city: "Salem",
          state: "OR",
          postalCode: "97301",
          country: "US",
        },
      },
      { orderNumber: number("other"), vendorAccountId: b },
      {
        orderNumber: number("own"),
        vendorAccountId: a,
        customerAccountId: customer,
        poNumber: "PRIVATE customer PO",
        notes: "PRIVATE order notes",
        addressSnapshotAt: new Date(),
        shippingSnapshot: {
          line1: "12 Factory Road",
          line2: "Dock 4",
          city: "Salem",
          state: "OR",
          postalCode: "97301",
          country: "US",
        },
        billingSnapshot: {
          line1: "PRIVATE billing",
          line2: null,
          city: "Portland",
          state: "OR",
          postalCode: "97201",
          country: "US",
        },
      },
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
  expect(scoped[0].parts[0].mesh).toEqual({
    id: "mesh-" + partIds[0],
    format: "glb",
    previewKey: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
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
    /PRIVATE|Receiving Works|Factory Road|88776\.54|999987\.65|hidden|Removed|customerAccountId|unitPrice|totalPrice|poNumber|notes|s3Key/i,
  );
  expect(await loadJobs(actor(a), { orderNumber: number("other") })).toEqual(
    [],
  );
  expect(await loadJobs(actor(b), { orderNumber: number("own") })).toEqual([]);
});

vi.mock("~/lib/s3.server", () => ({
  downloadFromS3: vi.fn(),
  uploadFile: vi.fn(),
  deleteFile: vi.fn(),
}));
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
      thumbnailS3Key: "private/first-page.png",
      fileName: "drawing.pdf",
      contentType: "application/pdf",
    })
    .returning();
  try {
    await db
      .insert(partDrawings)
      .values({ partId: partIds[0], attachmentId: drawing.id });
    await db.insert(cadFileVersions).values({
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
      ["own", "drawing-thumbnail-" + drawing.id],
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
    const pdf = await file("open", "drawing-" + drawing.id);
    expect(pdf.headers.get("Content-Type")).toBe("application/pdf");
    expect(downloadFromS3).toHaveBeenCalledWith("private/key");
    const [job] = await loadJobs(actor(a), { orderNumber: number("open") });
    const print = job.parts[0].files.find((f) => f.kind === "drawing");
    expect(print?.thumbnailId).toBe("drawing-thumbnail-" + drawing.id);
    expect(JSON.stringify(job)).not.toContain("private/");
    // A second current CAD row must not repeat the line, and the newest counts.
    const before = job.parts[0].mesh?.previewKey;
    await db.insert(cadFileVersions).values({
      entityId: partIds[0],
      entityType: "part",
      isCurrentVersion: true,
      version: 2,
      fileName: "bracket.step",
      s3Key: "private/cad-2",
    });
    const [revised] = await loadJobs(actor(a), { orderNumber: number("open") });
    expect(revised.parts).toHaveLength(job.parts.length);
    expect(revised.parts[0].mesh?.previewKey).not.toBe(before);
    expect(revised.parts[0].files).toEqual(job.parts[0].files);
    await db
      .delete(cadFileVersions)
      .where(
        and(
          eq(cadFileVersions.entityId, partIds[0]),
          eq(cadFileVersions.version, 2),
        ),
      );
    const thumbnail = await file("open", print!.thumbnailId!);
    expect(thumbnail.headers.get("Content-Type")).toBe("image/png");
    expect(thumbnail.headers.get("Content-Disposition")).toMatch(/^inline/);
    expect(downloadFromS3).toHaveBeenLastCalledWith("private/first-page.png");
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

const packet = (shop: string) =>
  jobPacket(
    { actor: actor(shop), headers: new Headers() },
    number("open"),
    new AbortController().signal,
  );

it("packages every live line and only released extras, without internal fields", async () => {
  const [print, released, hidden] = await db
    .insert(attachments)
    .values(
      ["drawing", "posted", "private"].map((label) => ({
        s3Bucket: "bucket",
        s3Key: "secret/" + label,
        fileName: "same.pdf",
        contentType: "application/pdf",
      })),
    )
    .returning();
  const orderId = orderIds[0];
  try {
    await db
      .insert(partDrawings)
      .values({ partId: partIds[0], attachmentId: print.id });
    await db
      .insert(orderAttachments)
      .values([released, hidden].map((f) => ({ orderId, attachmentId: f.id })));
    await db.insert(eventLogs).values({
      entityType: "order",
      entityId: String(orderId),
      eventType: "posted_to_job_board",
      eventCategory: "communication",
      title: "Posted",
      metadata: { publishedAttachmentIds: [released.id] },
    });
    vi.mocked(downloadFromS3).mockImplementation(async (key) =>
      Buffer.from(key),
    );
    const response = await packet(a);
    const zip = unzipSync(new Uint8Array(await response.arrayBuffer()));
    const root = "Job-" + number("open") + "/";
    const raw = strFromU8(zip[root + "job.json"]);
    expect(raw).not.toMatch(
      /PRIVATE|secret|hidden|s3Key|customerAccountId|vendorAccountId/,
    );
    const manifest = JSON.parse(raw);
    expect(
      manifest.parts.map((part: { quantity: number }) => part.quantity),
    ).toEqual([2, 3, 2]);
    for (const folder of ["01-Bracket", "02-Bracket"]) {
      for (const name of [
        "cad.step",
        "drawing-1.pdf",
        "mesh.glb",
        "thumbnail.png",
      ])
        expect(zip[root + folder + "/" + name]).toBeDefined();
    }
    expect(strFromU8(zip[root + "attachment-1.pdf"])).toBe("secret/posted");
    expect(manifest.attachments).toHaveLength(1);
    expect(zip[root + "README.md"]).toBeDefined();
    vi.mocked(downloadFromS3).mockRejectedValueOnce(new Error("down"));
    await expect(packet(a)).rejects.toMatchObject({ status: 502 });
  } finally {
    await db
      .delete(orderAttachments)
      .where(eq(orderAttachments.orderId, orderId));
    await db
      .delete(partDrawings)
      .where(eq(partDrawings.attachmentId, print.id));
    await db
      .delete(attachments)
      .where(inArray(attachments.id, [print.id, released.id, hidden.id]));
  }
});

it("binds tagged batches to the assigned shop and rolls back failed uploads", async () => {
  const orderNumber = number("upload");
  const [order] = await db
    .insert(orders)
    .values({ orderNumber, vendorAccountId: a, status: "In_Production" })
    .returning();
  orderIds.push(order.id);
  const submit = (
    accountId: string,
    content = "%PDF-1.7",
    tag = "Inspection report",
  ) => {
    const data = new FormData();
    data.set("intent", "upload-documents");
    data.append("files", new File([content], "report.pdf"));
    data.append("tags", JSON.stringify([tag, "Material cert"]));
    data.append(
      "files",
      new File([new Uint8Array([255, 216, 255, 224])], "part.jpg"),
    );
    data.append("tags", JSON.stringify(["Photo"]));
    return dibs({
      request: new Request("https://example.org/jobs", {
        method: "POST",
        headers: { role: "Dev", Origin: "https://example.org" },
        body: data,
      }),
      params: { accountId, orderNumber },
      context: {},
    });
  };
  const store = async ({
    key,
    buffer,
    contentType,
    fileName,
  }: Parameters<typeof uploadFile>[0]) => ({
    bucket: "fixture",
    key,
    fileName,
    contentType,
    size: buffer.length,
  });
  const list = async (vendor = a) =>
    (await loadJobDetails(actor(vendor), orderNumber, new Headers())).documents;
  try {
    await expect(submit(b)).rejects.toMatchObject({ status: 404 });
    expect((await submit(a, "invalid")).status).toBe(400);
    expect((await submit(a, "%PDF-1.7", "not a tag")).status).toBe(400);
    expect(uploadFile).not.toHaveBeenCalled();
    vi.mocked(uploadFile)
      .mockImplementation(store)
      .mockImplementationOnce(store)
      .mockRejectedValueOnce(new Error("storage unavailable"));
    expect((await submit(a)).status).toBe(502);
    expect(deleteFile).toHaveBeenCalledTimes(1);
    expect(await list()).toEqual([]);
    vi.mocked(uploadFile).mockImplementationOnce(async (input) => {
      await db
        .update(orders)
        .set({ vendorAccountId: b })
        .where(eq(orders.id, order.id));
      return store(input);
    });
    await expect(submit(a)).rejects.toMatchObject({ status: 404 });
    expect(deleteFile).toHaveBeenCalledTimes(3);
    expect(await list(b)).toEqual([]);
    await db
      .update(orders)
      .set({ vendorAccountId: a })
      .where(eq(orders.id, order.id));
    const result = await submit(a);
    expect(await result.json()).toEqual({ uploaded: 2 });
    const docs = await list();
    expect(docs).toHaveLength(2);
    expect(docs).toContainEqual(
      expect.objectContaining({
        name: "report.pdf",
        tags: ["Inspection report", "Material cert"],
        previewable: true,
      }),
    );
    expect(docs).toContainEqual(
      expect.objectContaining({ name: "part.jpg", tags: ["Photo"] }),
    );
    expect(JSON.stringify(docs)).not.toContain("vendor-uploads/");
    vi.mocked(downloadFromS3).mockResolvedValue(Buffer.from("file"));
    expect((await file("upload", "document-" + docs[0].id)).status).toBe(200);
    await db
      .update(orders)
      .set({ status: "Shipped" })
      .where(eq(orders.id, order.id));
    await expect(submit(a)).rejects.toMatchObject({ status: 404 });
    expect(await list()).toEqual(docs);
    await db
      .update(orders)
      .set({ vendorAccountId: b })
      .where(eq(orders.id, order.id));
    expect(await list(b)).toEqual([]);
    await expect(
      file("upload", "document-" + docs[0].id),
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    const links = await db
      .delete(orderAttachments)
      .where(eq(orderAttachments.orderId, order.id))
      .returning();
    if (links.length)
      await db.delete(attachments).where(
        inArray(
          attachments.id,
          links.map((link) => link.attachmentId),
        ),
      );
  }
});

it("only shares the recipient's PO and explicit published extras on assigned jobs", async () => {
  const orderId = orderIds[2],
    orderNumber = number("own");
  const docs = await db
    .insert(attachments)
    .values(
      ["own", "other", "legacy", "customer", "published", "private"].map(
        (label) => ({
          s3Bucket: "bucket",
          s3Key: "secret/" + label,
          fileName: label + ".pdf",
          contentType: "application/pdf",
          source: "generated" as const,
          documentKind:
            label === "customer"
              ? ("customer_purchase_order" as const)
              : ["published", "private"].includes(label)
                ? null
                : ("purchase_order" as const),
        }),
      ),
    )
    .returning();
  const [po, other, legacy, customerPO, extra, hidden] = docs;
  try {
    await db
      .insert(orderAttachments)
      .values(docs.map((doc) => ({ orderId, attachmentId: doc.id })));
    const event = {
      entityType: "order",
      entityId: String(orderId),
      eventCategory: "document" as const,
      title: "Test PDF",
    };
    await db.insert(eventLogs).values([
      ...docs.map((doc) => ({
        ...event,
        eventType: "pdf_generated",
        metadata: {
          attachmentId: doc.id,
          vendorAccountId: doc === legacy ? undefined : doc === other ? b : a,
        },
      })),
      {
        ...event,
        eventType: "posted_to_job_board",
        metadata: { publishedAttachmentIds: [extra.id, customerPO.id] },
      },
    ]);
    const details = () => loadJobDetails(actor(a), orderNumber, new Headers());
    expect((await details()).documents.map((doc) => doc.id)).toEqual([
      po.id,
      extra.id,
    ]);
    expect(JSON.stringify(await details())).not.toContain("secret/");
    await expect(
      loadJobDetails(actor(b), orderNumber, new Headers()),
    ).rejects.toMatchObject({ status: 404 });
    for (const doc of [other, legacy, customerPO, hidden])
      await expect(file("own", "document-" + doc.id)).rejects.toMatchObject({
        status: 404,
      });
    vi.mocked(downloadFromS3).mockResolvedValue(Buffer.from("PDF"));
    const response = await file("own", "document-" + po.id);
    expect(response.headers.get("Content-Disposition")).toContain(
      "attachment;",
    );
    const inline = await loader({
      request: new Request("https://example.org/?view=1", {
        headers: { role: "Dev" },
      }),
      params: { accountId: a, orderNumber, fileId: "document-" + po.id },
      context: {},
    });
    expect(inline.headers.get("Content-Disposition")).toContain("inline;");
    expect(inline.headers.get("Content-Type")).toBe("application/pdf");
    await db
      .update(orders)
      .set({ vendorAccountId: b })
      .where(eq(orders.id, orderId));
    await expect(file("own", "document-" + po.id)).rejects.toMatchObject({
      status: 404,
    });
    expect(
      (
        await loadJobDetails(actor(b), orderNumber, new Headers())
      ).documents.map((doc) => doc.id),
    ).toEqual([other.id, extra.id]);
  } finally {
    await db
      .update(orders)
      .set({ vendorAccountId: a })
      .where(eq(orders.id, orderId));
    await db
      .delete(orderAttachments)
      .where(eq(orderAttachments.orderId, orderId));
    await db.delete(attachments).where(
      inArray(
        attachments.id,
        docs.map((doc) => doc.id),
      ),
    );
  }
});

it("requires shop evidence, a packing slip and tracking before shipping", async ({
  onTestFinished,
}) => {
  const orderNumber = number("own");
  onTestFinished(async () => {
    const links = await db
      .delete(orderAttachments)
      .where(eq(orderAttachments.orderId, orderIds[2]))
      .returning();
    if (links.length)
      await db.delete(attachments).where(
        inArray(
          attachments.id,
          links.map((l) => l.attachmentId),
        ),
      );
  });
  vi.mocked(uploadFile).mockImplementation(
    async ({ key, buffer, fileName, contentType }) => ({
      key,
      bucket: "fixture",
      fileName,
      contentType,
      size: buffer.length,
    }),
  );
  const photo = await sharp({
    create: { width: 16, height: 16, channels: 3, background: "blue" },
  })
    .jpeg()
    .toBuffer();
  const upload = async (tag: string, pdf = false) => {
    const data = new FormData();
    data.set("intent", "upload-documents");
    data.set(
      "files",
      pdf
        ? new File(["%PDF-1.7"], "document.pdf")
        : new File([new Uint8Array(photo)], "part.jpg"),
    );
    data.set("tags", JSON.stringify([tag]));
    return dibs({
      request: new Request("https://example.org/jobs", {
        method: "POST",
        headers: { role: "Dev", Origin: "https://example.org" },
        body: data,
      }),
      params: { accountId: a, orderNumber },
      context: {},
    });
  };
  const advance = (
    accountId: string,
    next: string,
    numbers: string[] = [],
    target = orderNumber,
  ) => {
    const body = new URLSearchParams({ intent: "advance", next });
    for (const tracking of numbers) {
      body.append("carrier", "UPS");
      body.append("trackingNumber", tracking);
    }
    return dibs({
      request: new Request("https://example.org/jobs", {
        method: "POST",
        headers: { role: "Dev", Origin: "https://example.org" },
        body,
      }),
      params: { accountId, orderNumber: target },
      context: {},
    });
  };
  await expect(advance(b, "In_Production")).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    advance(a, "In_Production", [], number("open")),
  ).rejects.toMatchObject({ status: 404 });
  expect((await advance(a, "Shipped", ["X"])).status).toBe(409);
  expect((await advance(a, "In_Production")).status).toBe(400);
  expect((await upload("Setup photo", true)).status).toBe(400);
  expect((await upload("Setup photo")).status).toBe(200);
  const [setup] = await getOrderAttachments(orderIds[2]);
  expect(setup.vendorTags).toEqual(["Setup photo"]);
  expect(setup.fileName).toMatch(
    new RegExp("^" + orderNumber + "-setup-photo-[a-f0-9]{8}\\.jpg$"),
  );
  // A previous upload's camera filename should still show its purpose in admin.
  await db
    .update(attachments)
    .set({ fileName: "image.jpg" })
    .where(eq(attachments.id, setup.id));
  expect((await getOrderAttachments(orderIds[2]))[0]).toMatchObject({
    fileName: "image.jpg",
    vendorTags: ["Setup photo"],
  });
  const attempts = await Promise.all([
    advance(a, "In_Production"),
    advance(a, "In_Production"),
  ]);
  expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await advance(a, "In_Inspection")).status).toBe(400);
  expect((await upload("Completed parts")).status).toBe(200);
  expect((await advance(a, "In_Inspection")).status).toBe(200);
  expect((await advance(a, "Shipped", ["X"])).status).toBe(409);
  expect((await advance(a, "Ready_for_shipping")).status).toBe(409);
  expect((await upload("Certificate of conformance", true)).status).toBe(200);
  expect((await upload("Inspection report", true)).status).toBe(200);
  expect((await advance(a, "Ready_for_shipping")).status).toBe(409);
  expect(generatePdf).not.toHaveBeenCalled();
  expect((await upload("Final part photo")).status).toBe(200);
  expect(await getOrderAttachments(orderIds[2])).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        fileName: expect.stringContaining("-completed-parts-"),
        vendorTags: ["Completed parts"],
      }),
      expect.objectContaining({
        fileName: expect.stringContaining("-final-part-photo-"),
        vendorTags: ["Final part photo"],
      }),
      expect.objectContaining({
        fileName: "document.pdf",
        vendorTags: ["Inspection report"],
      }),
    ]),
  );
  await db.insert(orderLineItems).values([
    { orderId: orderIds[2], quantity: 1, name: "Service fee", unitPrice: "1" },
    {
      orderId: orderIds[2],
      quantity: 1,
      name: "Additional services",
      partId: partIds[0],
      unitPrice: "1",
    },
  ]);
  const thumbnail = await sharp(photo).png().toBuffer();
  vi.mocked(downloadFromS3)
    .mockResolvedValueOnce(thumbnail)
    .mockRejectedValueOnce(new Error("thumbnail unavailable"))
    .mockResolvedValue(Buffer.from("PDF"));
  vi.mocked(generatePdf)
    .mockRejectedValueOnce(new Error("renderer down"))
    .mockResolvedValue(Buffer.from("%PDF-1.7"));
  expect((await advance(a, "Ready_for_shipping")).status).toBe(502);
  expect((await advance(a, "Shipped", ["X"])).status).toBe(409);
  expect((await advance(a, "Ready_for_shipping")).status).toBe(200);
  const html = vi.mocked(generatePdf).mock.calls[0][0].html;
  expect(html).toContain("Own");
  expect(html).toContain(orderNumber);
  expect(html).toContain('class="packing-slip-pdf-container"');
  expect(html).not.toContain("&quot;Segoe UI&quot;");
  expect(html).toContain("Package contents");
  expect(html).toContain("Verified by:");
  const image = "data:image/png;base64," + thumbnail.toString("base64");
  expect(html).toContain(image);
  expect(html).not.toMatch(/Service fee|Additional services|Bracket/);
  const retry = vi.mocked(generatePdf).mock.calls[1][0].html;
  expect(retry).toContain("Own");
  expect(retry).not.toContain(image);
  expect(retry).toContain("data:image/png;base64,iVBOR");
  for (const value of [
    "Ship To:",
    "Receiving Works",
    "Alex Smith",
    "12 Factory Road",
    "Dock 4",
    "Salem, OR 97301",
  ])
    expect(html).toContain(value);
  expect(html).not.toMatch(/private|88776|Bill To:|Customer Name|hidden\//i);
  const readyDetails = await loadJobDetails(
    actor(a),
    orderNumber,
    new Headers(),
  );
  expect(readyDetails.shipTo).toEqual({
    recipient: "Receiving Works - Alex Smith",
    address: {
      line1: "12 Factory Road",
      line2: "Dock 4",
      city: "Salem",
      state: "OR",
      postalCode: "97301",
      country: "US",
    },
  });
  await expect(
    loadJobDetails(actor(b), orderNumber, new Headers()),
  ).rejects.toMatchObject({ status: 404 });
  const ready = (await loadJobs(actor(a), { orderNumber }))[0];
  expect(ready).toMatchObject({
    status: "Ready for shipping",
    view: "current",
  });
  expect(
    (await loadJobs(actor(a), { view: "current" })).find(
      (job) => job.orderNumber === orderNumber,
    )?.status,
  ).toBe("Ready for shipping");
  expect((await file("own", "document-" + ready.packingSlipId)).status).toBe(
    200,
  );
  expect((await advance(a, "Ready_for_shipping")).status).toBe(409);
  const proofId = ready.evidence!.final![0];
  await db
    .update(attachments)
    .set({ isProtected: true })
    .where(eq(attachments.id, proofId));
  await expect(
    file("own", "document-" + ready.packingSlipId),
  ).rejects.toMatchObject({ status: 404 });
  expect((await advance(a, "Shipped", ["1Zblocked"])).status).toBe(409);
  await db
    .update(attachments)
    .set({ isProtected: false })
    .where(eq(attachments.id, proofId));
  for (const invalid of [[], [" "], ["X", "x"]])
    expect((await advance(a, "Shipped", invalid)).status).toBe(400);
  expect(
    (await loadJobDetails(actor(a), orderNumber, new Headers())).tracking,
  ).toEqual([]);
  expect((await advance(a, "Shipped", ["1Z42", "1Z43"])).status).toBe(200);
  expect((await file("own", "document-" + ready.packingSlipId)).status).toBe(
    200,
  );
  expect((await loadJobs(actor(a), { orderNumber }))[0]).toMatchObject({
    status: "Shipped",
    view: "past",
  });
  expect(
    (await loadJobDetails(actor(a), orderNumber, new Headers())).tracking.map(
      (t) => t.number,
    ),
  ).toEqual(["1Z42", "1Z43"]);
  await expect(advance(a, "Delivered")).rejects.toMatchObject({ status: 404 });
  const events = await db
    .select()
    .from(eventLogs)
    .where(
      and(
        eq(eventLogs.entityId, String(orderIds[2])),
        eq(eventLogs.eventType, "status_change"),
      ),
    );
  expect(events).toHaveLength(3);
  expect(events[0]).toMatchObject({
    userId: staffId,
    portalUserId: null,
    userEmail: "alex@example.org",
    metadata: { vendorAccountId: a, source: "staff" },
  });
});

it("serializes Dibs and keeps holds exclusive until staff release or approve", async () => {
  const orderId = orderIds[0],
    orderNumber = number("open");
  const claim = (accountId: string, origin = "https://example.org") =>
    dibs({
      request: new Request("https://example.org/dibs", {
        method: "POST",
        headers: { role: "Dev", Origin: origin },
        body: new URLSearchParams({ intent: "dibs" }),
      }),
      params: { accountId, orderNumber },
      context: {},
    });
  await expect(claim(a, "https://other.test")).rejects.toMatchObject({
    status: 404,
  });
  expect(await reserveJob(actor(a), number("other"))).toBe(false);
  const results = await Promise.all([claim(a), claim(b)]);
  expect(results.map((r) => r.status).sort()).toEqual([303, 409]);
  const [winner, loser] = results[0].status === 303 ? [a, b] : [b, a];
  const repeat = await claim(winner);
  expect(repeat.status).toBe(303);
  expect(repeat.headers.get("Location")).toBe(
    `/v/${winner}/jobs/${orderNumber}`,
  );
  const listed = async (vendor: string, view: "board" | "current") =>
    (await loadJobs(actor(vendor), { view })).filter(
      (job) => job.orderNumber === orderNumber,
    );
  for (const shop of [winner, loser])
    expect(await listed(shop, "board")).toEqual([]);
  expect(await listed(loser, "current")).toEqual([]);
  const pending = {
    view: "current",
    status: "Pending approval",
    reserved: true,
  };
  expect(await listed(winner, "current")).toMatchObject([pending]);
  expect(await loadJobs(actor(loser), { orderNumber })).toEqual([]);
  const params = { accountId: winner, orderNumber };
  const page = await jobPage({ request: request(), params, context: {} });
  expect(await page.json()).toMatchObject({ job: pending, details: null });
  await expect(
    loadJobDetails(actor(winner), orderNumber, new Headers()),
  ).rejects.toMatchObject({ status: 404 });
  const upload = new FormData();
  upload.set("intent", "upload-documents");
  for (const body of [
    upload,
    new URLSearchParams({
      intent: "report",
      kind: "delay",
      message: "Pending",
    }),
    new URLSearchParams({ intent: "advance", next: "In_Production" }),
  ]) {
    await expect(
      dibs({
        request: new Request("https://example.org/job", {
          method: "POST",
          headers: { role: "Dev", Origin: "https://example.org" },
          body,
        }),
        params,
        context: {},
      }),
    ).rejects.toMatchObject({ status: 404 });
  }
  vi.mocked(downloadFromS3).mockResolvedValue(Buffer.from("cad"));
  expect(
    (
      await loader({
        request: request(),
        params: { ...params, fileId: "cad-" + partIds[0] },
        context: {},
      })
    ).status,
  ).toBe(200);
  await expect(packet(loser)).rejects.toMatchObject({ status: 404 });
  await expect(
    loader({
      request: request(),
      params: { accountId: loser, orderNumber, fileId: "cad-" + partIds[0] },
      context: {},
    }),
  ).rejects.toMatchObject({ status: 404 });
  const hold = await orderReservation(orderId);
  expect(notifyNewActionItem).toHaveBeenCalledExactlyOnceWith(hold!.id);
  const reviews = async (userId = staffId) =>
    (await getActionItemsForUser(userId)).filter(
      (item) => item.type === "dibs_review" && item.entityId === orderNumber,
    );
  expect(await reviews()).toMatchObject([
    {
      id: hold!.id,
      title: expect.stringContaining(orderNumber),
      description: expect.stringContaining(winner === a ? "Shop A" : "Shop B"),
      isUnread: true,
    },
  ]);
  expect((await getActionItemCounts(staffId)).unreadActive).toBeGreaterThan(0);
  expect((await getDashboardStats()).actionItems).toBeGreaterThan(0);
  await markActionItemRead(hold!.id, { userId: staffId, role: "User" });
  expect(await reviews()).toMatchObject([{ isUnread: false }]);
  expect(await reviews(crypto.randomUUID())).toMatchObject([
    { isUnread: true },
  ]);
  const approve = (vendorAccountId: string, reservationId: string | null) =>
    updateOrder(
      orderId,
      { vendorAccountId, status: "Pending" },
      { userId: staffId },
      { reservationId },
    );
  await expect(approve(loser, hold!.id)).rejects.toBeInstanceOf(
    ReservationConflict,
  );
  await expect(approve(winner, null)).rejects.toBeInstanceOf(
    ReservationConflict,
  );
  expect(await releaseReservation(orderId, hold!.id, { userId: staffId })).toBe(
    true,
  );
  const denied = await listUpdates(actor(winner));
  expect(denied).toMatchObject([{ kind: "denied", unread: true, orderNumber }]);
  expect(await markRead(actor(loser), denied[0].id)).toBe(false);
  expect(await unreadCount(actor(winner))).toBe(1);
  expect(await markRead(actor(winner), denied[0].id)).toBe(true);
  expect(await unreadCount(actor(winner))).toBe(0);
  expect(await reviews()).toEqual([]);
  for (const shop of [winner, loser]) {
    expect(await listed(shop, "board")).toMatchObject([
      { status: "Open", reserved: false },
    ]);
    expect(await listed(shop, "current")).toEqual([]);
  }
  await expect(approve(winner, hold!.id)).rejects.toBeInstanceOf(
    ReservationConflict,
  );
  expect((await claim(loser)).status).toBe(303);
  const next = await orderReservation(orderId);
  expect(notifyNewActionItem).toHaveBeenCalledTimes(2);
  expect(notifyNewActionItem).toHaveBeenLastCalledWith(next!.id);
  expect(await reviews()).toMatchObject([{ id: next!.id, isUnread: true }]);
  vi.mocked(generatePdf)
    .mockRejectedValueOnce(new Error("PDF offline"))
    .mockResolvedValue(Buffer.from("%PDF-1.7"));
  vi.mocked(uploadFile).mockImplementation(
    async ({ key, buffer, fileName, contentType }) => ({
      key,
      bucket: "fixture",
      fileName,
      contentType,
      size: buffer.length,
    }),
  );
  await expect(approve(loser, next!.id)).rejects.toBeInstanceOf(
    PurchaseOrderFailure,
  );
  expect(await orderReservation(orderId)).toMatchObject({ id: next!.id });
  expect(await listUpdates(actor(loser))).toEqual([]);
  // Simulate a staff edit between rendering and publishing the purchase order.
  vi.mocked(deleteFile).mockResolvedValueOnce(undefined);
  vi.mocked(uploadFile).mockImplementationOnce(
    async ({ key, fileName, contentType, buffer }) => {
      await db
        .update(orders)
        .set({ vendorPay: "360.00" })
        .where(eq(orders.id, orderId));
      return {
        key,
        bucket: "fixture",
        fileName,
        contentType,
        size: buffer.length,
      };
    },
  );
  await expect(approve(loser, next!.id)).rejects.toBeInstanceOf(
    ReservationConflict,
  );
  expect(deleteFile).toHaveBeenCalledWith(
    vi.mocked(uploadFile).mock.calls.at(-1)![0].key,
  );
  expect(await orderReservation(orderId)).toMatchObject({ id: next!.id });
  expect(await listUpdates(actor(loser))).toEqual([]);
  await approve(loser, next!.id);
  const html = vi.mocked(generatePdf).mock.calls.at(-1)![0].html;
  expect(html).toContain("Bracket");
  expect(html).toContain("24 Shop Street");
  expect(html).toContain("360.00");
  expect(html).not.toMatch(/PRIVATE|88776|999987|private@example|Removed/);
  const details = await loadJobDetails(
    actor(loser),
    orderNumber,
    new Headers(),
  );
  expect(details.documents).toMatchObject([{ isPO: true, previewable: true }]);
  await expect(
    loadJobDetails(actor(winner), orderNumber, new Headers()),
  ).rejects.toMatchObject({ status: 404 });
  expect(await listUpdates(actor(loser))).toMatchObject([
    { kind: "approved", assigned: true, unread: true },
  ]);
  expect(notifyNewActionItem).toHaveBeenCalledTimes(2);
  expect(await reviews()).toEqual([]);
  expect(await orderReservation(orderId)).toBeNull();
  expect(await listed(loser, "current")).toMatchObject([
    { status: "Assigned", reserved: false },
  ]);
  expect(await listed(winner, "current")).toEqual([]);
  for (const shop of [winner, loser])
    expect(await listed(shop, "board")).toEqual([]);
  expect((await loadJobs(actor(loser), { orderNumber }))[0]).toMatchObject({
    view: "current",
    status: "Assigned",
  });
  await expect(approve(loser, next!.id)).rejects.toBeInstanceOf(
    ReservationConflict,
  );

  const send = (
    accountId: string,
    kind: string,
    message = "Can we ship Friday?",
  ) =>
    dibs({
      request: new Request("https://example.org/job", {
        method: "POST",
        headers: { role: "Dev", Origin: "https://example.org" },
        body: new URLSearchParams({ intent: "report", kind, message }),
      }),
      params: { accountId, orderNumber },
      context: {},
    });
  await expect(send(winner, "delay")).rejects.toMatchObject({ status: 404 });
  expect((await send(loser, "approved")).status).toBe(400);
  expect((await send(loser, "delay", "  ")).status).toBe(400);
  expect((await send(loser, "delay")).status).toBe(200);
  const reports = async () =>
    (await getActionItemsForUser(staffId)).filter(
      (item) => item.type === "vendor_report" && item.entityId === orderNumber,
    );
  const [report] = await reports();
  expect(report).toMatchObject({
    isUnread: true,
    description: expect.stringContaining("Can we ship Friday?"),
  });
  expect(notifyNewActionItem).toHaveBeenLastCalledWith(report.id);
  await markActionItemRead(report.id, { userId: staffId, role: "User" });
  expect(await reports()).toMatchObject([{ isUnread: false }]);
  expect(await unreadCount(actor(loser))).toBe(1);
  expect(await replyToReport(report.id, "Yes, thank you", staffId)).toBe(true);
  expect(await replyToReport(report.id, "Duplicate", staffId)).toBe(false);
  expect(await reports()).toEqual([]);
  expect(await unreadCount(actor(loser))).toBe(2);
  expect(await listUpdates(actor(loser))).toContainEqual(
    expect.objectContaining({
      kind: "delay",
      reply: "Yes, thank you",
      unread: true,
    }),
  );
  expect(await listUpdates(actor(winner))).toMatchObject([
    { kind: "denied", unread: false },
  ]);
  const notice = (origin: string) =>
    markNotice({
      request: new Request("https://example.org/notifications", {
        method: "POST",
        headers: { role: "Dev", Origin: origin },
        body: new URLSearchParams({ markRead: report.id }),
      }),
      params: { accountId: loser },
      context: {},
    });
  await expect(notice("https://other.example")).rejects.toMatchObject({
    status: 404,
  });
  expect((await notice("https://example.org")).status).toBe(200);
  expect(await unreadCount(actor(loser))).toBe(1);
  const notifications = await inbox({
    request: request(),
    params: { accountId: loser },
    context: {},
  });
  expect(await notifications.json()).toMatchObject({
    updates: [
      { kind: "delay", unread: false, reply: "Yes, thank you" },
      { kind: "approved", unread: true },
    ],
  });
});
