import "~/test/unlocked-stage";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { unzipSync } from "fflate";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { db } from "~/lib/db";
import {
  accounts,
  attachments,
  cadFileVersions,
  eventLogs,
  jobReservations,
  orderAttachments,
  orderLineItems,
  orders,
  orderTrackingNumbers,
  organizations,
  partDrawings,
  parts,
  portalAccessLogs,
  portalMemberships,
  users,
  vendorJobFeedback,
  vendorJobUpdates,
} from "~/lib/db/schema";
import { clearEnvCache } from "~/lib/env.server";
import { hasLocalDatabase } from "~/test/portal-database";
import {
  createTestCustomer,
  createTestVendor,
  deleteTestOrganizations,
} from "~/test/seed-organizations";

// The real routes, services, membership check and database role. Only the
// Supabase session, storage, PDF rendering and Discord are replaced.
const outside = vi.hoisted(() => ({
  download: vi.fn(),
  upload: vi.fn(),
  remove: vi.fn(),
  notify: vi.fn(),
  staff: vi.fn(),
}));
vi.mock("~/lib/s3.server", () => ({
  downloadFromS3: outside.download,
  uploadFile: outside.upload,
  deleteFile: outside.remove,
}));
vi.mock("~/lib/pdf-generator.server", () => ({
  generatePdf: vi.fn(async () => Buffer.from("%PDF-")),
}));
vi.mock("~/lib/action-item-discord.server", () => ({
  notifyNewActionItem: outside.notify,
}));
vi.mock("~/lib/auth.server", () => ({ requireStaff: outside.staff }));
vi.mock("~/lib/portal/auth.server", () => ({
  requirePortalIdentity: async (request: Request) => {
    const userId = request.headers.get("session");
    if (!userId) throw new Response(null, { status: 302 });
    return {
      userId,
      email: userId === lee ? "lee@example.org" : "sam@example.org",
      name: "",
      headers: new Headers({ "Set-Cookie": "refreshed=1" }),
      memberships: [],
    };
  },
}));

const lee = crypto.randomUUID();
const sam = crypto.randomUUID();
const dev = crypto.randomUUID();

type Call = {
  user?: string;
  host?: string;
  origin?: string;
  signal?: AbortSignal;
};

// Needs a migrated database with the restricted role and its grants.
describe.skipIf(!hasLocalDatabase())("external vendor requests", () => {
  let prefix: string;
  const organizationIds: string[] = [];
  const partIds: string[] = [];
  const orderIds: number[] = [];
  let north: string, south: string, buyer: string;
  const jobs: Record<string, { id: number; partId: string }> = {};

  async function job(
    orderNumber: string,
    values: Partial<typeof orders.$inferInsert> = {},
  ) {
    const [order] = await db
      .insert(orders)
      .values({
        orderNumber: prefix + orderNumber,
        customerAccountId: buyer,
        totalPrice: "912.34",
        notes: "PRIVATE staff note",
        addressSnapshotAt: new Date(),
        shippingSnapshot: {
          line1: "12 Factory Road",
          line2: null,
          city: "Salem",
          state: "OR",
          postalCode: "97301",
          country: "US",
        },
        ...values,
      })
      .returning();
    const [part] = await db
      .insert(parts)
      .values({ partName: "Plate " + orderNumber, partFileUrl: "original" })
      .returning();
    await db.insert(orderLineItems).values({
      orderId: order.id,
      partId: part.id,
      name: "line",
      quantity: 2,
      unitPrice: "78.90",
    });
    await db.insert(cadFileVersions).values({
      entityType: "part",
      entityId: part.id,
      version: 3,
      isCurrentVersion: true,
      s3Key: "secret/" + orderNumber,
      fileName: "plate.step",
    });
    orderIds.push(order.id);
    partIds.push(part.id);
    jobs[orderNumber] = { id: order.id, partId: part.id };
  }

  function request(
    path: string,
    { user, host = "portal.test", origin, signal }: Call,
    body?: BodyInit,
  ) {
    const headers = new Headers({ host });
    if (user) headers.set("session", user);
    if (body) headers.set("origin", origin ?? "https://" + host);
    return new Request("https://" + host + path, {
      method: body ? "POST" : "GET",
      headers,
      body,
      signal,
    });
  }
  /** Runs a route as Remix does, where a thrown Response is the response. */
  async function answer(work: Promise<Response>) {
    try {
      return await work;
    } catch (error) {
      if (error instanceof Response) return error;
      throw error;
    }
  }
  const routes = {
    view: () => import("~/routes/v.$accountId.$view"),
    job: () => import("~/routes/v.$accountId.jobs.$orderNumber"),
    file: () =>
      import("~/routes/v.$accountId.jobs.$orderNumber_.files.$fileId"),
    packet: () => import("~/routes/v.$accountId.jobs.$orderNumber_.packet"),
    feedback: () => import("~/routes/v.$accountId.jobs.$orderNumber_.feedback"),
    notifications: () => import("~/routes/v.$accountId.notifications"),
  };
  async function list(shop: string, view: string, call: Call) {
    const { loader } = await routes.view();
    const path = `/v/${shop}/${view}`;
    return answer(
      loader({
        request: request(path, call),
        params: { accountId: shop, view },
        context: {},
      }),
    );
  }
  async function open(shop: string, orderNumber: string, call: Call) {
    const { loader } = await routes.job();
    return answer(
      loader({
        request: request(`/v/${shop}/jobs/${orderNumber}`, call),
        params: { accountId: shop, orderNumber: prefix + orderNumber },
        context: {},
      }),
    );
  }
  async function post(
    shop: string,
    orderNumber: string,
    fields: Record<string, string> | FormData,
    call: Call,
  ) {
    const { action } = await routes.job();
    const body =
      fields instanceof FormData ? fields : new URLSearchParams(fields);
    return answer(
      action({
        request: request(`/v/${shop}/jobs/${orderNumber}`, call, body),
        params: { accountId: shop, orderNumber: prefix + orderNumber },
        context: {},
      }),
    );
  }
  async function file(
    shop: string,
    orderNumber: string,
    fileId: string,
    call: Call,
  ) {
    const { loader } = await routes.file();
    return answer(
      loader({
        request: request(
          `/v/${shop}/jobs/${orderNumber}/files/${fileId}`,
          call,
        ),
        params: { accountId: shop, orderNumber: prefix + orderNumber, fileId },
        context: {},
      }),
    );
  }
  async function packet(shop: string, orderNumber: string, call: Call) {
    const { loader } = await routes.packet();
    return answer(
      loader({
        request: request(`/v/${shop}/jobs/${orderNumber}/packet`, call),
        params: { accountId: shop, orderNumber: prefix + orderNumber },
        context: {},
      }),
    );
  }
  function documents(...tags: string[]) {
    const form = new FormData();
    form.set("intent", "upload-documents");
    for (const tag of tags) {
      form.append("files", new File(["%PDF-1.7"], tag + ".pdf"));
      form.append("tags", JSON.stringify([tag]));
    }
    return form;
  }
  /** What an administrator's revocation does, from another connection. */
  async function revoke(userId: string, accountId: string) {
    await db
      .update(portalMemberships)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(portalMemberships.userId, userId),
          eq(portalMemberships.accountId, accountId),
        ),
      );
  }
  async function events(orderNumber: string) {
    return db
      .select()
      .from(eventLogs)
      .where(eq(eventLogs.entityId, String(jobs[orderNumber].id)))
      .orderBy(desc(eventLogs.createdAt));
  }

  beforeAll(async () => {
    vi.stubEnv("PORTAL_ORIGIN", "https://portal.test");
    vi.stubEnv("PUBLIC_APP_URL", "https://staff.test");
    clearEnvCache();
    await db
      .insert(users)
      .values({ id: dev, email: dev + "@example.org", role: "Dev" });
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    outside.download.mockResolvedValue(Buffer.from("bytes"));
    outside.upload.mockImplementation(
      async ({ key, fileName, contentType }) => ({
        bucket: "b",
        key,
        fileName,
        contentType,
        size: 5,
      }),
    );
    outside.remove.mockResolvedValue(undefined);
    outside.staff.mockImplementation(async () => ({
      actor: { kind: "staff", userId: dev, role: "Dev", email: "", name: null },
      userDetails: { name: "Alex", email: "dev@example.org" },
      headers: new Headers(),
    }));
    // New shops and jobs each time. Other test files share this database.
    prefix = crypto.randomUUID().slice(0, 8) + "-";
    const shops = [
      await createTestVendor({ displayName: "North Mill" }),
      await createTestVendor({ displayName: "South Mill" }),
      await createTestCustomer({ displayName: "Buyer" }),
    ];
    organizationIds.push(...shops.map((shop) => shop.organizationId));
    [north, south, buyer] = shops.map((shop) => shop.id);
    await db.insert(portalMemberships).values([
      { userId: lee, accountId: north, email: "lee@example.org" },
      { userId: lee, accountId: buyer, email: "lee@example.org" },
      { userId: sam, accountId: north, email: "sam@example.org" },
      { userId: sam, accountId: south, email: "sam@example.org" },
    ]);
    await job("OPEN", { status: "Waiting_For_Shop_Selection" });
    await job("NORTH", { status: "Pending", vendorAccountId: north });
    await job("SOUTH", { status: "Pending", vendorAccountId: south });
  });

  afterAll(async () => {
    await db.delete(partDrawings).where(inArray(partDrawings.partId, partIds));
    const files = await db
      .delete(orderAttachments)
      .where(inArray(orderAttachments.orderId, orderIds))
      .returning({ id: orderAttachments.attachmentId });
    await db.delete(attachments).where(
      inArray(
        attachments.id,
        files.map((row) => row.id),
      ),
    );
    await db
      .delete(eventLogs)
      .where(inArray(eventLogs.entityId, orderIds.map(String)));
    for (const table of [
      vendorJobFeedback,
      vendorJobUpdates,
      jobReservations,
      orderTrackingNumbers,
      orderLineItems,
    ])
      await db.delete(table).where(inArray(table.orderId, orderIds));
    await db.delete(orders).where(inArray(orders.id, orderIds));
    await db
      .delete(cadFileVersions)
      .where(inArray(cadFileVersions.entityId, partIds));
    await db.delete(parts).where(inArray(parts.id, partIds));
    const people = [lee, sam, dev];
    await db
      .delete(portalAccessLogs)
      .where(inArray(portalAccessLogs.userId, people));
    await db
      .delete(portalMemberships)
      .where(inArray(portalMemberships.userId, people));
    await deleteTestOrganizations(organizationIds);
    await db.delete(users).where(eq(users.id, dev));
    vi.unstubAllEnvs();
    clearEnvCache();
  });

  it("shows a member their shop and nothing private", async () => {
    const response = await list(north, "current", { user: lee });
    const body = await response.json();
    expect(body).toMatchObject({
      source: "portal",
      vendor: { id: north, name: "North Mill" },
      jobs: [{ orderNumber: prefix + "NORTH" }],
    });
    expect(JSON.stringify(body)).not.toMatch(
      /912|78\.90|PRIVATE|secret|Buyer|SOUTH/,
    );
    expect(response.headers.get("Set-Cookie")).toBe("refreshed=1");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(outside.staff).not.toHaveBeenCalled();
  });

  it("requires a session and a membership in the account from the URL", async () => {
    expect((await list(north, "board", {})).status).toBe(302);
    const accountIds = [south, buyer, crypto.randomUUID(), "not-an-id"];
    const refusals = await Promise.all(
      accountIds.map((id) => list(id, "board", { user: lee })),
    );
    for (const refusal of refusals) {
      expect(refusal.status).toBe(403);
      expect(await refusal.text()).toBe("Access unavailable");
      expect(refusal.headers.get("Set-Cookie")).toBe("refreshed=1");
      expect(refusal.headers.get("Clear-Site-Data")).toBe('"cache"');
    }
  });

  it("does not accept a portal session on the staff host", async () => {
    outside.staff.mockRejectedValue(new Response(null, { status: 302 }));
    const response = await list(north, "board", {
      user: lee,
      host: "staff.test",
    });
    expect(response.status).toBe(302);
    expect(outside.staff).toHaveBeenCalledOnce();
  });

  it("hides another shop's job, files, ZIP and actions", async () => {
    const cad = "cad-" + jobs.SOUTH.partId;
    const call = { user: lee };
    const attempts = [
      await open(north, "SOUTH", call),
      await file(north, "SOUTH", cad, call),
      // The file id of another shop's part on a job this shop does have.
      await file(north, "NORTH", cad, call),
      await packet(north, "SOUTH", call),
      await post(
        north,
        "SOUTH",
        { intent: "advance", next: "In_Production" },
        call,
      ),
      await post(
        north,
        "SOUTH",
        { intent: "report", kind: "delay", message: "x" },
        call,
      ),
      await post(north, "SOUTH", documents("Setup photo"), call),
    ];
    expect(attempts.map((response) => response.status)).toEqual(
      attempts.map(() => 404),
    );
    expect(await events("SOUTH")).toEqual([]);
    expect(
      await db.$count(
        portalAccessLogs,
        inArray(portalAccessLogs.accountId, [north, south]),
      ),
    ).toBe(0);
    expect(outside.download).not.toHaveBeenCalled();
    expect(outside.upload).not.toHaveBeenCalled();
  });

  it("stops every request once access is revoked, for that person only", async () => {
    const fileId = "cad-" + jobs.NORTH.partId;
    expect((await open(north, "NORTH", { user: lee })).status).toBe(200);
    await revoke(lee, north);
    const { action: feedback } = await routes.feedback();
    const { loader: inbox, action: read } = await routes.notifications();
    const params = { accountId: north, orderNumber: prefix + "OPEN" };
    const call = { user: lee };
    const attempts = [
      await list(north, "board", call),
      await open(north, "NORTH", call),
      await file(north, "NORTH", fileId, call),
      await packet(north, "NORTH", call),
      await post(north, "OPEN", { intent: "dibs" }, call),
      await post(
        north,
        "NORTH",
        { intent: "advance", next: "In_Production" },
        call,
      ),
      await post(north, "NORTH", documents("Setup photo"), call),
      await answer(
        feedback({
          request: request("/", call, new URLSearchParams({ comment: "x" })),
          params,
          context: {},
        }),
      ),
      await answer(inbox({ request: request("/", call), params, context: {} })),
      await answer(
        read({
          request: request("/", call, new URLSearchParams({ markRead: "x" })),
          params,
          context: {},
        }),
      ),
    ];
    expect(attempts.map((response) => response.status)).toEqual(
      attempts.map(() => 403),
    );
    expect((await file(north, "NORTH", fileId, { user: sam })).status).toBe(
      200,
    );
  });

  it("stops everyone in a suspended account and keeps the work", async () => {
    await db
      .update(accounts)
      .set({ portalSuspendedAt: new Date() })
      .where(eq(accounts.id, north));
    for (const user of [lee, sam])
      expect((await list(north, "current", { user })).status).toBe(403);
    expect((await list(south, "current", { user: sam })).status).toBe(200);
    const preview = await list(north, "current", { host: "staff.test" });
    expect((await preview.json()).jobs).toHaveLength(1);
  });

  it("discards an upload when access ends while files are being stored", async () => {
    outside.upload.mockImplementation(async ({ key, fileName }) => {
      await revoke(lee, north);
      return {
        bucket: "b",
        key,
        fileName,
        contentType: "application/pdf",
        size: 5,
      };
    });
    const response = await post(north, "NORTH", documents("Other"), {
      user: lee,
    });
    expectEnded(response);
    expect(outside.remove).toHaveBeenCalledWith(
      outside.upload.mock.calls[0][0].key,
    );
    expect(
      await db.$count(
        orderAttachments,
        eq(orderAttachments.orderId, jobs.NORTH.id),
      ),
    ).toBe(0);
    expect(await events("NORTH")).toEqual([]);
  });

  /** Refused, but still signed in, and with nothing about the file. */
  function expectEnded(response: Response) {
    expect(response.status).toBe(403);
    expect(response.headers.get("Set-Cookie")).toBe("refreshed=1");
    expect(response.headers.get("Clear-Site-Data")).toBe('"cache"');
    expect(response.headers.get("Content-Disposition")).toBeNull();
  }

  it("does not release a file once the job or file is withdrawn", async () => {
    const call = { user: lee };
    const order = jobs.NORTH;
    await db
      .update(parts)
      .set({
        thumbnailUrl: "secret/thumb.png",
        partMeshUrl: "secret/model.glb",
      })
      .where(eq(parts.id, order.partId));
    expect((await post(north, "NORTH", documents("Other"), call)).status).toBe(
      200,
    );
    const [link] = await db
      .select()
      .from(orderAttachments)
      .where(eq(orderAttachments.orderId, order.id));
    // The shop's own upload doubles as the part's drawing.
    await db
      .update(attachments)
      .set({ thumbnailS3Key: "secret/drawing.png" })
      .where(eq(attachments.id, link.attachmentId));
    await db
      .insert(partDrawings)
      .values({ partId: order.partId, attachmentId: link.attachmentId });
    const files = [
      ...["cad", "mesh", "thumbnail"].map((kind) => kind + "-" + order.partId),
      ...["drawing", "drawing-thumbnail", "document"].map(
        (kind) => kind + "-" + link.attachmentId,
      ),
    ];
    const assign = (vendorAccountId: string) =>
      db.update(orders).set({ vendorAccountId }).where(eq(orders.id, order.id));
    const logged = () =>
      db.$count(portalAccessLogs, eq(portalAccessLogs.accountId, north));

    for (const id of files)
      expect((await file(north, "NORTH", id, call)).status, id).toBe(200);
    const zip = await packet(north, "NORTH", call);
    expect(zip.status).toBe(200);
    await zip.arrayBuffer();
    const before = await logged();

    // Reassigned to another shop while storage is being read. Lee stays a member.
    outside.download.mockImplementation(async () => {
      await assign(south);
      return Buffer.from("bytes");
    });
    for (const id of files) {
      await assign(north);
      const refused = await file(north, "NORTH", id, call);
      expect(refused.status, id).toBe(404);
      expect(refused.headers.get("Set-Cookie")).toBe("refreshed=1");
      expect(refused.headers.get("Content-Disposition")).toBeNull();
      expect(await refused.text()).toBe("Not found");
    }
    await assign(north);
    expect((await packet(north, "NORTH", call)).status).toBe(404);
    await assign(north);

    // Revised under the same file id while the ZIP is being built.
    let revision = 3;
    outside.download.mockImplementation(async () => {
      await db
        .update(cadFileVersions)
        .set({ version: ++revision, s3Key: "secret/revision-" + revision })
        .where(eq(cadFileVersions.entityId, order.partId));
      return Buffer.from("bytes");
    });
    expect((await packet(north, "NORTH", call)).status).toBe(404);

    // Still the shop's job, but the file itself is taken off it.
    outside.download.mockImplementation(async () => {
      await db
        .delete(orderAttachments)
        .where(eq(orderAttachments.orderId, order.id));
      await db
        .delete(partDrawings)
        .where(eq(partDrawings.partId, order.partId));
      return Buffer.from("bytes");
    });
    for (const id of files.slice(3)) {
      await db.insert(orderAttachments).values(link).onConflictDoNothing();
      await db
        .insert(partDrawings)
        .values({ partId: order.partId, attachmentId: link.attachmentId })
        .onConflictDoNothing();
      expect((await file(north, "NORTH", id, call)).status, id).toBe(404);
    }
    expect(await logged()).toBe(before);
    // Kept so cleanup finds the attachment.
    await db.insert(orderAttachments).values(link).onConflictDoNothing();
  });

  it("does not serve a thumbnail when access ends while it is being read", async () => {
    await db
      .update(parts)
      .set({ thumbnailUrl: "secret/thumb.png" })
      .where(eq(parts.id, jobs.NORTH.partId));
    const thumbnail = () =>
      file(north, "NORTH", "thumbnail-" + jobs.NORTH.partId, { user: lee });
    const served = await thumbnail();
    expect(served.status).toBe(200);
    expect(served.headers.get("Content-Type")).toBe("image/png");
    outside.download.mockImplementation(async () => {
      await revoke(lee, north);
      return Buffer.from("bytes");
    });
    const refused = await thumbnail();
    expectEnded(refused);
    expect(await refused.text()).toBe("Access unavailable");
    expect(outside.download).toHaveBeenCalledTimes(2);
  });

  it("does not serve a file or ZIP when access ends while it is being read", async () => {
    outside.download.mockImplementation(async () => {
      await revoke(lee, north);
      return Buffer.from("bytes");
    });
    const call = { user: lee };
    const fileId = "cad-" + jobs.NORTH.partId;
    expectEnded(await file(north, "NORTH", fileId, call));
    await db
      .update(portalMemberships)
      .set({ revokedAt: null })
      .where(
        and(
          eq(portalMemberships.userId, lee),
          eq(portalMemberships.accountId, north),
        ),
      );
    expectEnded(await packet(north, "NORTH", call));
    expect(
      await db.$count(
        portalAccessLogs,
        inArray(portalAccessLogs.accountId, [north, south]),
      ),
    ).toBe(0);
  });

  it("rejects writes from another site", async () => {
    for (const origin of ["https://staff.test", "https://portal.test:8443"]) {
      const response = await post(
        north,
        "OPEN",
        { intent: "dibs" },
        { user: lee, origin },
      );
      expect(response.status).toBe(404);
    }
    expect(
      await db.$count(
        jobReservations,
        eq(jobReservations.orderId, jobs.OPEN.id),
      ),
    ).toBe(0);
  });

  it("serves files and a ZIP, and records the member who asked", async () => {
    const call = { user: lee };
    const cad = "cad-" + jobs.NORTH.partId;
    expect(await (await file(north, "NORTH", cad, call)).text()).toBe("bytes");
    const zip = unzipSync(
      new Uint8Array(await (await packet(north, "NORTH", call)).arrayBuffer()),
    );
    expect(Object.keys(zip)).toHaveLength(3);
    const logs = await db
      .select()
      .from(portalAccessLogs)
      .where(eq(portalAccessLogs.accountId, north))
      .orderBy(portalAccessLogs.createdAt);
    expect(logs).toMatchObject([
      { action: "download", source: "portal", userId: lee, accountId: north },
      { action: "packet", source: "portal", userId: lee, accountId: north },
    ]);
    expect(JSON.stringify(logs)).not.toContain("secret");
  });

  it("attributes Dibs, feedback, reports and reads to the member, never to staff", async () => {
    const call = { user: lee };
    const { action: feedback } = await routes.feedback();
    const params = { accountId: north, orderNumber: prefix + "OPEN" };
    const saved = await answer(
      feedback({
        request: request(
          "/",
          call,
          new URLSearchParams({ comment: "More time", source: "staff" }),
        ),
        params,
        context: {},
      }),
    );
    expect(await saved.json()).toMatchObject({ ok: true });
    expect(
      await db
        .select()
        .from(vendorJobFeedback)
        .where(eq(vendorJobFeedback.orderId, jobs.OPEN.id)),
    ).toMatchObject([{ submittedBy: lee, source: "vendor" }]);

    expect((await post(north, "OPEN", { intent: "dibs" }, call)).status).toBe(
      303,
    );
    expect(
      await db
        .select()
        .from(jobReservations)
        .where(eq(jobReservations.orderId, jobs.OPEN.id)),
    ).toMatchObject([
      { vendorAccountId: north, userId: null, portalUserId: lee },
    ]);
    expect(await events("OPEN")).toMatchObject([
      {
        eventType: "job_reserved",
        userId: null,
        portalUserId: lee,
        userEmail: "lee@example.org",
        metadata: { vendorAccountId: north, source: "portal" },
      },
    ]);
    // The other shop can no longer see or take it.
    expect((await open(south, "OPEN", { user: sam })).status).toBe(404);
    expect(
      (await post(south, "OPEN", { intent: "dibs" }, { user: sam })).status,
    ).toBe(409);

    const report = { intent: "report", kind: "delay", message: "Late" };
    expect((await post(north, "NORTH", report, call)).status).toBe(200);
    const [sent] = await db
      .select()
      .from(vendorJobUpdates)
      .where(eq(vendorJobUpdates.orderId, jobs.NORTH.id));
    expect(sent).toMatchObject({ userId: null, portalUserId: lee });
    expect(outside.notify).toHaveBeenCalledTimes(2);

    await db
      .update(vendorJobUpdates)
      .set({ reply: "OK", repliedAt: new Date(), repliedBy: dev })
      .where(eq(vendorJobUpdates.id, sent.id));
    const { action: read } = await routes.notifications();
    await answer(
      read({
        request: request(
          "/",
          { user: sam },
          new URLSearchParams({ markRead: sent.id }),
        ),
        params,
        context: {},
      }),
    );
    expect(
      await db
        .select()
        .from(vendorJobUpdates)
        .where(eq(vendorJobUpdates.orderId, jobs.NORTH.id)),
    ).toMatchObject([{ vendorReadBy: null, vendorReadByPortalUser: sam }]);
  });

  // A merge locks organizations, then moves their orders.
  it.each(["portal", "preview"])(
    "waits for a merge without holding the order when Dibs comes from the %s",
    async (from) => {
      const call = from === "portal" ? { user: lee } : { host: "staff.test" };
      let claim: Promise<Response> | undefined;
      await db.transaction(async (tx) => {
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(
            eq(
              organizations.id,
              tx
                .select({ id: accounts.organizationId })
                .from(accounts)
                .where(eq(accounts.id, north)),
            ),
          )
          .for("update");
        const [{ pid }] = await tx.execute<{ pid: number }>(
          sql`select pg_backend_pid() as pid`,
        );
        claim = post(north, "OPEN", { intent: "dibs" }, call);
        await vi.waitFor(
          async () =>
            expect(
              await db.execute(
                sql`select pid from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`,
              ),
            ).not.toHaveLength(0),
          { timeout: 5000 },
        );
        // Fails at once if the waiting request already holds the order.
        await tx
          .select({ id: orders.id })
          .from(orders)
          .where(eq(orders.id, jobs.OPEN.id))
          .for("update", { noWait: true });
      });
      expect((await claim)?.status).toBe(303);
    },
  );

  it("labels the same actions from the Dev preview as staff", async () => {
    const call = { host: "staff.test" };
    expect((await post(north, "OPEN", { intent: "dibs" }, call)).status).toBe(
      303,
    );
    expect(
      await db
        .select()
        .from(jobReservations)
        .where(eq(jobReservations.orderId, jobs.OPEN.id)),
    ).toMatchObject([{ userId: dev, portalUserId: null }]);
    expect(await events("OPEN")).toMatchObject([
      { userId: dev, portalUserId: null, metadata: { source: "staff" } },
    ]);
    const { activeActionItems } = await import("~/lib/action-item-feed.server");
    const description = async () => {
      const feed = activeActionItems();
      const [row] = await db
        .select()
        .from(feed)
        .where(eq(feed.entityId, prefix + "OPEN"));
      return row.description;
    };
    expect(await description()).toBe(
      "North Mill (Dev preview) is waiting for approval.",
    );
    await db
      .delete(jobReservations)
      .where(eq(jobReservations.orderId, jobs.OPEN.id));
    await post(north, "OPEN", { intent: "dibs" }, { user: lee });
    expect(await description()).toBe("North Mill is waiting for approval.");
  });

  it("takes a job from inspection to shipped as a member", async () => {
    await db
      .update(orders)
      .set({ status: "In_Inspection" })
      .where(eq(orders.id, jobs.NORTH.id));
    const call = { user: lee };
    const photo = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const proof = documents("Certificate of conformance", "Inspection report");
    proof.append("files", new File([photo], "final.png"));
    proof.append("tags", JSON.stringify(["Final part photo"]));
    const uploaded = await post(north, "NORTH", proof, call);
    expect(await uploaded.json()).toEqual({ uploaded: 3 });

    const slip = { intent: "advance", next: "Ready_for_shipping" };
    const ready = await post(north, "NORTH", slip, call);
    expect(await ready.json()).toEqual({ success: true });
    const page = await (await open(north, "NORTH", call)).json();
    expect(page.job.status).toBe("Ready for shipping");
    expect(page.details.shipTo).toMatchObject({
      recipient: "Buyer",
      address: { line1: "12 Factory Road" },
    });
    const { generatePdf } = await import("~/lib/pdf-generator.server");
    const { html } = vi.mocked(generatePdf).mock.calls[0][0];
    expect(html).toContain("12 Factory Road");
    expect(html).toContain("Buyer");
    expect(JSON.stringify(page)).not.toMatch(
      /912|78\.90|PRIVATE|customerAccountId/,
    );

    const shipped = {
      intent: "advance",
      next: "Shipped",
      carrier: "UPS",
      trackingNumber: "1Z999",
    };
    expect(await (await post(north, "NORTH", shipped, call)).json()).toEqual({
      success: true,
    });
    const files = (
      await db
        .select({ file: attachments })
        .from(orderAttachments)
        .innerJoin(
          attachments,
          eq(attachments.id, orderAttachments.attachmentId),
        )
        .where(eq(orderAttachments.orderId, jobs.NORTH.id))
    ).map((row) => row.file);
    expect(files).toHaveLength(4);
    for (const row of files)
      expect(row).toMatchObject({
        uploadedBy: null,
        uploadedByPortalUser: lee,
      });
    for (const row of await events("NORTH"))
      expect(row).toMatchObject({ userId: null, portalUserId: lee });
    expect(
      (await db.select().from(orders).where(eq(orders.id, jobs.NORTH.id)))[0]
        .status,
    ).toBe("Shipped");
  });

  it("does not count proof from before the latest assignment", async () => {
    await db
      .update(orders)
      .set({ status: "In_Inspection" })
      .where(eq(orders.id, jobs.NORTH.id));
    const portal = { user: lee };
    const preview = { host: "staff.test" };
    async function upload() {
      const form = documents("Certificate of conformance", "Inspection report");
      expect((await post(north, "NORTH", form, portal)).status).toBe(200);
    }
    /** What each view shows, once it is known to be the right job. */
    async function expectJob(evidence: string[] | undefined, files: number) {
      for (const [source, call] of [
        ["portal", portal],
        ["staff", preview],
      ] as const) {
        const response = await open(north, "NORTH", call);
        expect(response.status, source).toBe(200);
        const { job, details, ...page } = await response.json();
        expect(page, source).toMatchObject({ source, vendor: { id: north } });
        expect(job, source).toMatchObject({
          orderNumber: prefix + "NORTH",
          status: "In inspection",
          view: "current",
        });
        // Still listed, so missing proof means outdated, not out of reach.
        expect(details.documents, source).toHaveLength(files);
        // A job without any proof that counts has no evidence at all.
        expect(
          job.evidence && Object.keys(job.evidence).sort(),
          source,
        ).toEqual(evidence);
      }
    }
    const complete = ["coc", "report"];
    await upload();
    await expectJob(complete, 2);
    await db.insert(eventLogs).values({
      entityType: "order",
      entityId: String(jobs.NORTH.id),
      eventType: "vendor_assigned",
      eventCategory: "manufacturing",
      title: "Vendor assigned",
      userId: dev,
    });
    await expectJob(undefined, 2);
    await upload();
    await expectJob(complete, 4);
  });

  it("shares the delivery address only with the assigned shop, at shipping", async () => {
    const { inShop } = await import("./access.server");
    const { loadShipTo } = await import("./shipping.server");
    const member = (userId: string, vendorAccountId: string) =>
      ({
        kind: "vendor",
        source: "portal",
        userId,
        email: "",
        vendorAccountId,
      }) as const;
    const own = member(lee, north);
    // The restricted role can't read it from the order, whatever the code asks.
    for (const column of [
      orders.shippingSnapshot,
      orders.customerAccountId,
      orders.addressSnapshotAt,
    ])
      await expect(
        inShop(own, async () => await db.select({ column }).from(orders)),
      ).rejects.toMatchObject({ cause: { code: "42501" } });

    for (const orderNumber of ["OPEN", "NORTH", "SOUTH"])
      expect(await loadShipTo(own, prefix + orderNumber)).toBeNull();
    await db
      .update(orders)
      .set({ status: "In_Inspection" })
      .where(inArray(orders.id, [jobs.NORTH.id, jobs.SOUTH.id]));
    expect(await loadShipTo(own, prefix + "NORTH")).toMatchObject({
      destination: {
        recipient: "Buyer",
        address: { line1: "12 Factory Road" },
      },
    });
    expect(await loadShipTo(own, prefix + "SOUTH")).toBeNull();
    expect(await loadShipTo(member(sam, south), prefix + "NORTH")).toBeNull();
  });

  it("refuses a portal query made outside the restricted scope", async () => {
    const { loadJobs } = await import("./jobs.server");
    const actor = {
      kind: "vendor",
      source: "portal",
      userId: lee,
      email: "lee@example.org",
      vendorAccountId: north,
    } as const;
    await expect(loadJobs(actor, { view: "board" })).rejects.toThrow("inShop");
  });
});
