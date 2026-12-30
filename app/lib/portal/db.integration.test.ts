import { AsyncLocalStorage } from "node:async_hooks";
import { and, count, eq, getTableName, inArray, is, sql } from "drizzle-orm";
import { getViewConfig, PgPolicy, type PgTable } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// Few enough connections that every test reuses them.
vi.hoisted(() => {
  process.env.DATABASE_POOL_MAX = "2";
});
import { db } from "~/lib/db";
import {
  accounts,
  attachments,
  cadFileVersions,
  contacts,
  customers,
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
  portalNewUploads,
  portalOrderChanges,
  portalRole,
  portalShipments,
  users,
  vendorJobFeedback,
  vendorJobUpdates,
} from "~/lib/db/schema";
import * as schema from "~/lib/db/schema";
import { reserveJob } from "~/lib/job-board/reservations.server";
import { inShop, recordShopEvent } from "~/lib/vendor-portal/access.server";
import { loadJobDetails } from "~/lib/vendor-portal/details.server";
import { submitFeedback } from "~/lib/vendor-portal/feedback.server";
import { jobEvidence } from "~/lib/vendor-portal/evidence.server";
import { jobFile } from "~/lib/vendor-portal/files.server";
import type { VendorActor } from "~/lib/vendor-portal/gate.server";
import { loadJobs } from "~/lib/vendor-portal/jobs.server";
import {
  listUpdates,
  markRead,
  reportJob,
  unreadCount,
} from "~/lib/vendor-portal/updates.server";
import { hasLocalDatabase } from "~/test/portal-database";
import { deleteTestOrganizations } from "~/test/seed-organizations";
import { withPortalDatabase } from "./db.server";
import { portalGrants, portalViews } from "./grants";

vi.mock("~/lib/s3.server", () => ({
  downloadFromS3: vi.fn(async () => Buffer.from("bytes")),
  uploadFile: vi.fn(),
  deleteFile: vi.fn(),
}));
vi.mock("~/lib/action-item-discord.server", () => ({
  notifyNewActionItem: vi.fn(),
}));

const lee = crypto.randomUUID();
const sam = crypto.randomUUID();
const kim = crypto.randomUUID();
const staff = crypto.randomUUID();
// Other suites share this database. Look only at this run's rows.
const run = "RLS-" + crypto.randomUUID().slice(0, 8) + "-";
const number = (name: string) => run + name;

describe.skipIf(!hasLocalDatabase())("restricted portal database", () => {
  let north: string, south: string, buyer: string;
  type Job = { id: number; partId: string; drawingId: string };
  const jobs: Record<string, Job> = {};
  const orgs: string[] = [];
  const files: string[] = [];

  async function account(name: string, type: "vendor" | "customer") {
    const [org] = await db.insert(organizations).values({ name, kind: "business" }).returning();
    orgs.push(org.id);
    const [row] = await db.insert(accounts).values({ organizationId: org.id, type }).returning();
    return row.id;
  }
  async function file(values: Partial<typeof attachments.$inferInsert> = {}) {
    const [row] = await db.insert(attachments).values({
      s3Bucket: "b", s3Key: crypto.randomUUID(), fileName: "file.pdf",
      contentType: "application/pdf", ...values,
    }).returning();
    files.push(row.id);
    return row.id;
  }
  async function job(name: string, values: Partial<typeof orders.$inferInsert> = {}) {
    const [order] = await db.insert(orders).values({
      orderNumber: number(name), status: "Waiting_For_Shop_Selection", customerAccountId: buyer,
      totalPrice: "900.00", vendorPay: "300.00", notes: "staff only", addressSnapshotAt: new Date(), ...values,
    }).returning();
    const [part] = await db.insert(parts).values({ partName: name, partFileUrl: "cad" }).returning();
    await db.insert(orderLineItems).values({ orderId: order.id, partId: part.id, name: "line", quantity: 2, unitPrice: "9.00" });
    await db.insert(cadFileVersions).values([1, 2].map((version) => ({
      entityType: "part", entityId: part.id, version, isCurrentVersion: version === 2,
      s3Key: "cad-" + version, fileName: "part.step",
    })));
    const drawingId = await file();
    await db.insert(partDrawings).values({ partId: part.id, attachmentId: drawingId });
    jobs[name] = { id: order.id, partId: part.id, drawingId };
  }
  async function linked(orderId: number, eventType: string, metadata: object, values: Partial<typeof attachments.$inferInsert>) {
    const id = await file(values);
    await db.insert(orderAttachments).values({ orderId, attachmentId: id });
    await db.insert(eventLogs).values({
      entityType: "order", entityId: String(orderId), eventType, eventCategory: "document", title: "t",
      metadata: { attachmentId: id, publishedAttachmentIds: [id], ...metadata },
    });
    return id;
  }
  /** An event with the staff-only details that must not reach a shop. */
  async function staffEvent(name: string, eventType: string, createdAt?: Date) {
    const [row] = await db.insert(eventLogs).values({
      entityType: "order", entityId: String(jobs[name].id), eventType, eventCategory: "status", title: "t", createdAt,
      metadata: { oldVendorAccountId: south, vendorAccountId: north, evidence: ["private"] },
    }).returning({ id: eventLogs.id });
    return row.id;
  }
  const visible = (userId: string, accountId: string) =>
    withPortalDatabase(userId, accountId, async () =>
      (await db.select({ n: orders.orderNumber }).from(orders).orderBy(orders.id))
        .filter((order) => order.n.startsWith(run))
        .map((order) => order.n.slice(run.length)));
  const actor = (userId: string, vendorAccountId: string): VendorActor => ({
    kind: "vendor", source: "portal", userId, vendorAccountId, email: "member@example.org",
  });
  const newFile = (values: Partial<typeof attachments.$inferInsert> = {}): typeof attachments.$inferInsert => {
    const id = crypto.randomUUID();
    files.push(id);
    return {
      id, s3Bucket: "b", s3Key: "vendor-uploads/" + id, fileName: "file.pdf", contentType: "application/pdf",
      source: "user_upload", uploadedByPortalUser: sam, ...values,
    };
  };
  const slip = { source: "generated", documentKind: "packing_slip" } as const;
  // Drizzle puts the Postgres error in `cause`.
  const code = (work: Promise<unknown>) =>
    work.then(() => "allowed", (error) => error?.cause?.code ?? error?.code ?? error);

  beforeAll(async () => {
    await db.insert(users).values({ id: staff, email: staff + "@example.org" });
    north = await account("North Mill", "vendor");
    south = await account("South Mill", "vendor");
    buyer = await account("Buyer", "customer");
    await db.insert(portalMemberships).values([
      { userId: lee, accountId: north, email: "lee@example.org" },
      { userId: lee, accountId: south, email: "lee@example.org" },
      { userId: sam, accountId: north, email: "sam@example.org" },
      { userId: kim, accountId: buyer, email: "kim@example.org" },
    ]);
    await job("OPEN");
    await job("HELD");
    await db.insert(jobReservations).values({ orderId: jobs.HELD.id, vendorAccountId: south, userId: staff });
    await job("NORTH", { status: "Pending", vendorAccountId: north });
    await job("SOUTH", { status: "In_Production", vendorAccountId: south });
    await job("NORTH-ARCHIVED", { status: "Archived", vendorAccountId: north });
    await job("NORTH-INSPECTION", { status: "In_Inspection", vendorAccountId: north });
    await job("SOUTH-INSPECTION", { status: "In_Inspection", vendorAccountId: south });
    await job("UNPUBLISHED", { status: "Pending" });
    await db.insert(vendorJobUpdates).values({ orderId: jobs.SOUTH.id, vendorAccountId: north, kind: "denied" });
    await staffEvent("NORTH", "status_change");
  }, 60_000);

  afterAll(async () => {
    const orderIds = Object.values(jobs).map((row) => row.id);
    const partIds = Object.values(jobs).map((row) => row.partId);
    for (const table of [vendorJobFeedback, vendorJobUpdates, jobReservations, orderTrackingNumbers, orderAttachments, orderLineItems])
      await db.delete(table).where(inArray(table.orderId, orderIds));
    await db.delete(eventLogs).where(and(eq(eventLogs.entityType, "order"), inArray(eventLogs.entityId, orderIds.map(String))));
    await db.delete(partDrawings).where(inArray(partDrawings.partId, partIds));
    await db.delete(cadFileVersions).where(inArray(cadFileVersions.entityId, partIds));
    await db.delete(orders).where(inArray(orders.id, orderIds));
    await db.delete(parts).where(inArray(parts.id, partIds));
    await db.delete(attachments).where(inArray(attachments.id, files));
    await db.delete(portalAccessLogs).where(inArray(portalAccessLogs.accountId, [north, south]));
    await db.delete(portalMemberships).where(inArray(portalMemberships.accountId, [north, south, buyer]));
    await deleteTestOrganizations(orgs);
    await db.delete(users).where(eq(users.id, staff));
  }, 60_000);

  describe("role", () => {
    it("is an ordinary role that cannot sign in or act as another", async () => {
      const [role] = await db.execute(sql`select rolsuper, rolbypassrls, rolcanlogin, rolcreaterole, rolcreatedb, rolinherit,
        exists (select 1 from pg_auth_members where member = r.oid) as member,
        exists (select 1 from pg_class where relowner = r.oid) as owner
        from pg_roles r where rolname = ${portalRole.name}`);
      expect(role).toEqual({
        rolsuper: false, rolbypassrls: false, rolcanlogin: false, rolcreaterole: false,
        rolcreatedb: false, rolinherit: false, member: false, owner: false,
      });
    });

    it("holds exactly the declared grants, including any from PUBLIC", async () => {
      const held = await db.execute<{ name: string }>(sql`
        select relname || '.' || attname || ' ' || lower(privilege) as name
        from pg_class c join pg_attribute a on a.attrelid = c.oid and attnum > 0 and not attisdropped,
          unnest(array['SELECT', 'UPDATE']) privilege
        where relnamespace = 'public'::regnamespace and relkind in ('r', 'v', 'm', 'p')
          and has_column_privilege(${portalRole.name}, c.oid, attnum, privilege)
        union all
        select relname || ' ' || lower(privilege) from pg_class c, unnest(array['INSERT', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) privilege
        where relnamespace = 'public'::regnamespace and relkind in ('r', 'v', 'm', 'p')
          and has_table_privilege(${portalRole.name}, c.oid, privilege)`);
      const declared = [
        ...portalGrants.flatMap(({ table, select = [], insert, update = [] }) => [
          ...select.map((column) => `${getTableName(table)}.${column.name} select`),
          ...update.map((column) => `${getTableName(table)}.${column.name} update`),
          ...(insert ? [getTableName(table) + " insert"] : []),
        ]),
        ...portalViews.flatMap((view) => {
          const { name, selectedFields } = getViewConfig(view);
          return Object.values(selectedFields).map((field) => `${name}.${(field as { name: string }).name} select`);
        }),
      ];
      expect(held.map((row) => row.name).sort()).toEqual(declared.sort());
    });

    // drizzle-kit push creates policies without their rules. PostgreSQL then
    // denies every row without an error, so the board is empty.
    it("has every declared policy with its rules", async () => {
      const held = await db.execute(sql`
        select tablename as table, policyname as name, lower(cmd) as command,
          qual is not null as using, with_check is not null as check
        from pg_policies where schemaname = 'public' and ${portalRole.name} = any(roles)
        order by policyname collate "C"`);
      const declared = Object.values(schema)
        .filter((value): value is PgPolicy & { _linkedTable: PgTable } => is(value, PgPolicy))
        .map((policy) => ({
          table: getTableName(policy._linkedTable),
          name: policy.name,
          command: policy.for,
          using: Boolean(policy.using),
          check: Boolean(policy.withCheck),
        }));
      expect([...held]).toEqual(declared.sort((a, b) => (a.name < b.name ? -1 : 1)));
    });
  });

  describe("identity", () => {
    it("limits each shop to the board and its own work", async () => {
      expect(await visible(sam, north)).toEqual(["OPEN", "NORTH", "NORTH-INSPECTION"]);
      expect(await visible(lee, south)).toEqual(["OPEN", "HELD", "SOUTH", "SOUTH-INSPECTION"]);
    });

    // Sets the context by hand to test the database without withPortalDatabase.
    // `change` stays uncommitted, so no other suite sees it.
    type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
    const undo = new Error("undo");
    async function rowsFor(user: string | null, shop: string | null, change?: (tx: Tx) => Promise<unknown>) {
      const counts: Record<string, number> = {};
      await db.transaction(async (tx) => {
        await change?.(tx);
        await tx.execute(sql`select set_config('jit', 'off', true), set_config('app.portal_user_id', ${user ?? ""}, true),
          set_config('app.portal_account_id', ${shop ?? ""}, true), set_config('role', ${portalRole.name}, true)`);
        const readable = [
          ...portalGrants.filter((grant) => grant.select).map((grant) => getTableName(grant.table)),
          ...portalViews.map((view) => getViewConfig(view).name),
        ];
        for (const name of readable) {
          const [row] = await tx.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(name)}`);
          if (row.n) counts[name] = row.n;
        }
        throw undo;
      }).catch((error) => {
        if (error !== undo) throw error;
      });
      return counts;
    }
    const inNorth = () => eq(accounts.id, north);

    it.each<[string, () => [string | null, string | null, ((tx: Tx) => Promise<unknown>)?]]>([
      // The new file fills portal_new_uploads for a live member, but not here.
      ["no context", () => [null, null, (tx) => tx.insert(attachments).values(newFile())]],
      ["no account", () => [sam, null]],
      ["no person", () => [null, north]],
      ["another shop's member", () => [sam, south]],
      ["a customer member", () => [kim, buyer]],
      ["a revoked member", () => [sam, north, (tx) =>
        tx.insert(attachments).values(newFile()).then(() =>
          tx.update(portalMemberships).set({ revokedAt: new Date() }).where(eq(portalMemberships.userId, sam)))]],
      ["a suspended account", () => [sam, north, (tx) =>
        tx.update(accounts).set({ portalSuspendedAt: new Date() }).where(inNorth())]],
      ["an archived account", () => [sam, north, (tx) =>
        tx.update(accounts).set({ isArchived: true }).where(inNorth())]],
      ["an archived organization", () => [sam, north, (tx) =>
        tx.update(organizations).set({ isArchived: true }).where(eq(organizations.id, orgs[0]))]],
    ])("shows no row of any table or view with %s", async (_name, context) => {
      expect(await rowsFor(...context())).toEqual({});
    });

    it("shows rows of every view to a live member", async () => {
      // portal_new_uploads lists only files added in the same transaction.
      const counts = await rowsFor(sam, north, (tx) => tx.insert(attachments).values(newFile()));
      for (const view of portalViews) expect(counts).toHaveProperty(getViewConfig(view).name);
      expect(counts).toMatchObject({ accounts: 1, organizations: 1, portal_shop: 1 });
    });

    it("shows shipping details only for the shop's own jobs in inspection", async () => {
      const shipping = (user: string, shop: string) => withPortalDatabase(user, shop, async () =>
        (await db.select().from(portalShipments)).map((row) => row.orderNumber));
      expect(await shipping(sam, north)).toEqual([number("NORTH-INSPECTION")]);
      expect(await shipping(lee, south)).toEqual([number("SOUTH-INSPECTION")]);
      for (const column of [orders.shippingSnapshot, orders.customerAccountId, orders.addressSnapshotAt])
        expect(await code(withPortalDatabase(sam, north, async () => await db.select({ column }).from(orders)))).toBe("42501");
    });

    it("cannot read staff, customer or private columns", async () => {
      const read = (query: () => PromiseLike<unknown>) =>
        code(withPortalDatabase(sam, north, async () => await query()));
      expect(await read(() => db.select().from(users))).toBe("42501");
      expect(await read(() => db.select().from(customers))).toBe("42501");
      expect(await read(() => db.select().from(contacts))).toBe("42501");
      expect(await read(() => db.select({ x: orders.totalPrice }).from(orders))).toBe("42501");
      expect(await read(() => db.select({ x: orders.notes }).from(orders))).toBe("42501");
      expect(await read(() => db.select({ x: eventLogs.userEmail }).from(eventLogs))).toBe("42501");
      expect(await read(() => db.select().from(portalAccessLogs))).toBe("42501");
    });

    it.each([
      ["another shop's member", () => [sam, south]],
      ["a customer member", () => [kim, buyer]],
      ["an unknown person", () => [crypto.randomUUID(), north]],
      ["no person", () => ["", north]],
      ["a malformed account", () => [sam, "x' or true"]],
    ])("refuses %s before running any work", async (_name, ids) => {
      const work = vi.fn();
      const [user, shop] = ids();
      await expect(withPortalDatabase(user, shop, work)).rejects.toMatchObject({ status: 403 });
      expect(work).not.toHaveBeenCalled();
    });

    it("refuses suspended and archived shops, then recovers", async () => {
      for (const change of [{ portalSuspendedAt: new Date() }, { isArchived: true }]) {
        await db.update(accounts).set(change).where(eq(accounts.id, north));
        await expect(visible(sam, north)).rejects.toMatchObject({ status: 403 });
        await db.update(accounts).set({ portalSuspendedAt: null, isArchived: false }).where(eq(accounts.id, north));
      }
      const archive = (isArchived: boolean) =>
        db.update(organizations).set({ isArchived }).where(eq(organizations.id, orgs[0]));
      await archive(true);
      await expect(visible(sam, north)).rejects.toMatchObject({ status: 403 });
      await archive(false);
      expect(await visible(sam, north)).toContain("NORTH");
    });
  });

  describe("connections", () => {
    let outside: { role: string; shop: string | null };
    const whoami = async () => {
      const [row] = await db.execute<{ role: string; shop: string | null }>(
        sql`select current_user as role, nullif(current_setting('app.portal_account_id', true), '') as shop`);
      return row;
    };

    it("returns pooled connections with no role or identity", async () => {
      outside = await whoami();
      expect(outside.role).not.toBe(portalRole.name);
      for (let i = 0; i < 4; i++) {
        expect(await withPortalDatabase(sam, north, whoami)).toEqual({ role: portalRole.name, shop: north });
        await withPortalDatabase(sam, north, async () => { throw new Error("x"); }).catch(() => {});
        for (const row of await Promise.all([whoami(), whoami()]))
          expect(row).toEqual({ role: outside.role, shop: null });
      }
    });

    it("keeps simultaneous shops and staff work apart", async () => {
      const results = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
        if (i % 3 === 2) return (await whoami()).shop;
        const shop = i % 3 ? south : north;
        return withPortalDatabase(lee, shop, async () => {
          const [first, second] = await Promise.all([whoami(), whoami()]);
          expect(second).toEqual(first);
          return first.shop === shop;
        });
      }));
      expect(results).toEqual(results.map((_, i) => (i % 3 === 2 ? null : true)));
    });

    it("rejects work left running after the scope ends", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let late!: Promise<unknown>, lateWrite!: Promise<unknown>;
      const built = await withPortalDatabase(sam, north, async () => {
        late = gate.then(() => db.select({ id: orders.id }).from(orders));
        lateWrite = gate.then(() => db.transaction(async () => "ran"));
        return { query: db.select({ id: orders.id }).from(orders) };
      });
      release();
      const failed = (work: Promise<unknown>) => work.then(() => "ran", (e) => String(e.cause ?? e));
      expect(await failed(late)).toContain("scope has ended");
      expect(await failed(lateWrite)).toContain("scope has ended");
      expect(await failed(Promise.resolve(built.query))).toContain("scope has ended");
    });

    it("finishes queries that were sent but not awaited before committing", async () => {
      await withPortalDatabase(sam, north, async () => {
        void db.insert(portalAccessLogs).values({
          userId: sam, accountId: north, source: "portal", orderNumber: number("UNAWAITED"), action: "download", details: [],
        }).execute();
      });
      expect(await db.$count(portalAccessLogs, eq(portalAccessLogs.orderNumber, number("UNAWAITED")))).toBe(1);
    });

    it("refuses nested scopes", async () => {
      await expect(withPortalDatabase(lee, north, () => visible(lee, south))).rejects.toThrow("cannot be nested");
    });
  });

  describe("writes", () => {
    const log = (orderNumber: string) =>
      db.insert(portalAccessLogs).values({
        userId: sam, accountId: north, source: "portal", orderNumber, action: "download", details: [],
      });
    const logged = (orderNumber: string) =>
      db.$count(portalAccessLogs, eq(portalAccessLogs.orderNumber, orderNumber));

    it("rolls back and rethrows the same value", async () => {
      const refusal = new Response(null, { status: 409 });
      await expect(withPortalDatabase(sam, north, async () => {
        await log("ROLLBACK");
        throw refusal;
      })).rejects.toBe(refusal);
      expect(await logged("ROLLBACK")).toBe(0);
    });

    it("never reports success after a swallowed database error", async () => {
      expect(await code(withPortalDatabase(sam, north, async () => {
        await log("SWALLOWED");
        await db.select().from(users).catch(() => {});
      }))).toBe("42501");
      expect(await logged("SWALLOWED")).toBe(0);
    });

    it("recovers from an error inside a nested transaction", async () => {
      await withPortalDatabase(sam, north, async () => {
        await db.transaction((tx) => tx.select().from(users)).catch(() => {});
        await log("SAVEPOINT");
      });
      expect(await logged("SAVEPOINT")).toBe(1);
    });

    it("makes a revocation wait for the write, then denies the next call", async () => {
      const steps: string[] = [];
      let revoked!: Promise<unknown>;
      // Bound here, so it runs as staff on another connection.
      const revoke = AsyncLocalStorage.bind(() => db.transaction(async (tx) => {
        await tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, south)).for("no key update");
        await tx.update(portalMemberships).set({ revokedAt: new Date() })
          .where(and(eq(portalMemberships.userId, lee), eq(portalMemberships.accountId, south)));
      }));
      await withPortalDatabase(lee, south, async () => {
        revoked = revoke().then(() => steps.push("revoked"));
        await db.execute(sql`select pg_sleep(0.3)`);
        steps.push("wrote");
      });
      await revoked;
      expect(steps).toEqual(["wrote", "revoked"]);
      await expect(visible(lee, south)).rejects.toMatchObject({ status: 403 });
      expect(await visible(lee, north)).toContain("NORTH");
      await db.insert(portalMemberships).values({ userId: lee, accountId: south, email: "lee@example.org" });
    });

    it("refuses changes to other jobs, private fields and forged records", async () => {
      const attempt = (work: () => PromiseLike<unknown>) =>
        code(withPortalDatabase(sam, north, async () => await work()));
      const event = (values: Partial<typeof eventLogs.$inferInsert>) => () =>
        db.insert(eventLogs).values({
          entityType: "order", entityId: String(jobs.NORTH.id), eventType: "vendor_report", eventCategory: "manufacturing",
          title: "t", portalUserId: sam, metadata: { vendorAccountId: north }, ...values,
        });
      const denied = {
        price: () => db.update(orders).set({ vendorPay: "1.00" }).where(eq(orders.id, jobs.NORTH.id)),
        takeOpenJob: () => db.update(orders).set({ status: "In_Production" }).where(eq(orders.id, jobs.OPEN.id)),
        reopen: () => db.update(orders).set({ status: "Completed" }).where(eq(orders.id, jobs.NORTH.id)),
        holdForOther: () => db.insert(jobReservations).values({ orderId: jobs.OPEN.id, vendorAccountId: south, portalUserId: sam }),
        holdAsOther: () => db.insert(jobReservations).values({ orderId: jobs.OPEN.id, vendorAccountId: north, portalUserId: lee }),
        holdAssigned: () => db.insert(jobReservations).values({ orderId: jobs.NORTH.id, vendorAccountId: north, portalUserId: sam }),
        eventAsOther: event({ portalUserId: lee }),
        eventForOtherShop: event({ metadata: { vendorAccountId: south } }),
        eventOnOtherJob: event({ entityId: String(jobs.SOUTH.id) }),
        eventAsPosting: event({ eventType: "posted_to_job_board" }),
        eventAsStaffPO: event({ eventType: "pdf_generated" }),
        fileElsewhere: () => db.insert(attachments).values({ s3Bucket: "b", s3Key: "customers/x", fileName: "x", contentType: "x", source: "user_upload", uploadedByPortalUser: sam }),
        backdatedFile: () => db.insert(attachments).values(newFile({ createdAt: new Date(0) })),
        linkOldFile: () => db.insert(orderAttachments).values({ orderId: jobs.NORTH.id, attachmentId: jobs.NORTH.drawingId }),
        linkOtherJob: async () => {
          const file = newFile();
          await db.insert(attachments).values(file);
          await db.insert(orderAttachments).values({ orderId: jobs.SOUTH.id, attachmentId: file.id! });
        },
        approval: () => db.insert(vendorJobUpdates).values({ orderId: jobs.NORTH.id, vendorAccountId: north, kind: "approved", portalUserId: sam }),
        staffFeedback: () => db.insert(vendorJobFeedback).values({ orderId: jobs.OPEN.id, vendorAccountId: north, notInterested: false, submittedBy: sam, source: "staff" }),
        membership: () => db.insert(portalMemberships).values({ userId: sam, accountId: south, email: "x" }),
        removal: () => db.delete(orderAttachments),
      };
      for (const [name, work] of Object.entries(denied))
        expect(await attempt(work), name).toBe("42501");
      const touched = await withPortalDatabase(sam, north, async () =>
        db.update(orders).set({ status: "Shipped" }).where(eq(orders.id, jobs.SOUTH.id)).returning({ id: orders.id }));
      expect(touched).toEqual([]);
    });
  });

  // A document event is what opens its file, so naming a file must not be
  // enough to reach it.
  describe("document events", () => {
    const upload = "vendor_document_uploaded";
    const packing = "vendor_packing_slip";
    const record = (attachmentId: string | undefined, eventType = upload, name = "NORTH") =>
      db.transaction((tx) => recordShopEvent(tx, actor(sam, north), jobs[name].id,
        { eventCategory: "document", eventType, title: "t" }, { attachmentId }));
    /** Adds, links and records a file the way uploads and packing slips do. */
    async function add(eventType = upload, values: Partial<typeof attachments.$inferInsert> = {}, linkedTo = "NORTH", recordedOn = "NORTH") {
      const row = newFile(values);
      await db.insert(attachments).values(row);
      await db.insert(orderAttachments).values({ orderId: jobs[linkedTo].id, attachmentId: row.id! });
      await record(row.id, eventType, recordedOn);
      return row.id!;
    }
    const asSam = <T,>(work: () => Promise<T>) => withPortalDatabase(sam, north, work);
    const canRead = (id: string) => asSam(async () =>
      (await db.select({ id: attachments.id }).from(attachments).where(eq(attachments.id, id))).length === 1);

    it("records a new upload and packing slip, which the shop can then read", async () => {
      const [file, generated] = await asSam(async () => [await add(), await add(packing, slip)]);
      expect(await canRead(file)).toBe(true);
      expect(await canRead(generated)).toBe(true);
    });

    it("never opens an existing file", async () => {
      const old = { source: "user_upload", s3Key: "vendor-uploads/old" } as const;
      const { id } = jobs.NORTH;
      const existing = {
        // The job's previous shop uploaded these before it was reassigned.
        "previous shop's upload": await linked(id, upload, { vendorAccountId: south }, { ...old, uploadedByPortalUser: kim }),
        "previous shop's packing slip": await linked(id, packing, { vendorAccountId: south }, { ...old, ...slip, uploadedByPortalUser: kim }),
        // The same person may belong to both shops.
        "own upload for another shop": await linked(id, upload, { vendorAccountId: south }, { ...old, uploadedByPortalUser: sam }),
        "staff file": await linked(id, "document_uploaded", {}, { ...old, uploadedBy: staff }),
        "file on another job": await linked(jobs.SOUTH.id, upload, { vendorAccountId: south }, { ...old, uploadedByPortalUser: kim }),
      };
      for (const [name, file] of Object.entries(existing)) {
        for (const type of [upload, packing])
          expect(await code(asSam(() => record(file, type))), name).toBe("42501");
        expect(await canRead(file), name).toBe(false);
      }
    });

    it("refuses a file that does not match its event", async () => {
      const denied: Record<string, () => Promise<unknown>> = {
        "no file": () => record(undefined),
        "unknown file": () => record(crypto.randomUUID()),
        "malformed file": () => record("x"),
        "upload as packing slip": () => add(packing),
        "packing slip as upload": () => add(upload, slip),
        "linked to another own job": () => add(upload, {}, "NORTH-INSPECTION", "NORTH"),
        "file on a report": () => add("vendor_report"),
        "not linked": async () => {
          const row = newFile();
          await db.insert(attachments).values(row);
          await record(row.id);
        },
        "added in an earlier transaction": () => record(earlier),
      };
      const earlier = await asSam(() => add());
      for (const [name, work] of Object.entries(denied))
        expect(await code(asSam(work)), name).toBe("42501");
    });

    it("lists new uploads only until the transaction ends", async () => {
      const list = async () => await db.select().from(portalNewUploads);
      const [id, during] = await asSam(async () => [await add(), await list()] as const);
      expect(during).toEqual([{ attachmentId: id, eventType: upload }]);
      expect(await asSam(list)).toEqual([]);
    });
  });

  describe("event details", () => {
    const asSam = <T,>(work: () => Promise<T>) => withPortalDatabase(sam, north, work);

    it("hides status and assignment metadata but shows when they happened", async () => {
      const ids = [
        await staffEvent("NORTH", "status_change"),
        await staffEvent("NORTH", "vendor_assigned"),
        await staffEvent("OPEN", "status_change"),
        await staffEvent("SOUTH", "vendor_assigned"),
        await staffEvent("HELD", "status_change"),
      ];
      const [rows, changes] = await asSam(async () => [
        await db.select({ id: eventLogs.id }).from(eventLogs).where(inArray(eventLogs.id, ids)),
        await db.select().from(portalOrderChanges),
      ] as const);
      expect(rows).toEqual([]);
      for (const row of changes) expect(Object.keys(row).sort()).toEqual(["createdAt", "entityId", "eventType"]);
      const seen = new Set(changes.map((row) => row.entityId));
      expect([seen.has(String(jobs.NORTH.id)), seen.has(String(jobs.OPEN.id))]).toEqual([true, true]);
      expect([seen.has(String(jobs.SOUTH.id)), seen.has(String(jobs.HELD.id))]).toEqual([false, false]);
      // The Dev preview and staff pages use the normal connection.
      expect(await db.select().from(portalOrderChanges)).toEqual([]);
      expect(await db.$count(eventLogs, inArray(eventLogs.id, ids))).toBe(ids.length);
    });

    it("stops counting proof after a change the shop cannot read", async () => {
      const { id } = jobs["NORTH-INSPECTION"];
      const proof = await linked(id, "vendor_document_uploaded", { vendorAccountId: north, proof: "final" },
        { source: "user_upload", s3Key: "vendor-uploads/proof" });
      const portal = () => asSam(() => jobEvidence([id], north));
      const preview = () => jobEvidence([id], north);
      for (const read of [portal, preview])
        expect(Object.values((await read()).get(id)?.evidence ?? {}).flat()).toEqual([proof]);
      await staffEvent("NORTH-INSPECTION", "vendor_assigned", new Date(Date.now() + 86_400_000));
      for (const read of [portal, preview]) expect((await read()).get(id)).toBeUndefined();
    });
  });

  describe("files", () => {
    it("shows only this shop's documents and the latest published extras", async () => {
      const { id } = jobs.NORTH;
      const po = { documentKind: "purchase_order", source: "generated" } as const;
      const own = await linked(id, "pdf_generated", { vendorAccountId: north }, po);
      const upload = await linked(id, "vendor_document_uploaded", { vendorAccountId: north }, { s3Key: "vendor-uploads/1.pdf" });
      const extra = await linked(id, "posted_to_job_board", {}, {});
      const hidden = [
        await linked(id, "pdf_generated", { vendorAccountId: south }, po),
        await linked(id, "document_uploaded", {}, po),
        await linked(id, "pdf_generated", { vendorAccountId: north }, { ...po, isProtected: true }),
        await linked(jobs.SOUTH.id, "pdf_generated", { vendorAccountId: south }, po),
        jobs.SOUTH.drawingId,
      ];
      const read = () => withPortalDatabase(sam, north, async () =>
        (await db.select({ id: attachments.id }).from(attachments)).map((row) => row.id));
      const before = await read();
      expect(before).toEqual(expect.arrayContaining([own, upload, extra, jobs.NORTH.drawingId, jobs.OPEN.drawingId]));
      for (const other of hidden) expect(before).not.toContain(other);

      await db.insert(eventLogs).values({
        entityType: "order", entityId: String(id), eventType: "job_board_marked_as_sent", eventCategory: "system", title: "t",
      });
      expect(await read()).not.toContain(extra);
      // The replaced post goes with its extras.
      expect(await withPortalDatabase(sam, north, async () => await db.$count(eventLogs, and(
        eq(eventLogs.entityId, String(id)), eq(eventLogs.eventType, "posted_to_job_board"))))).toBe(0);
    });

    it("shows only the current CAD revision of reachable parts", async () => {
      const mine = Object.values(jobs).map((row) => row.partId);
      const rows = await withPortalDatabase(sam, north, async () =>
        await db.select({ part: cadFileVersions.entityId, version: cadFileVersions.version })
          .from(cadFileVersions).where(inArray(cadFileVersions.entityId, mine)));
      const reachable = [jobs.OPEN, jobs.NORTH, jobs["NORTH-INSPECTION"]];
      expect(rows).toHaveLength(reachable.length);
      expect(rows).toEqual(expect.arrayContaining(reachable.map(({ partId }) => ({ part: partId, version: 2 }))));
    });
  });

  // The real vendor code, so a query outside the granted columns fails here.
  describe("vendor operations", () => {
    it("loads the board, jobs, documents and notices", async () => {
      const me = actor(sam, north);
      const numbers = async (view: "board" | "current" | "past") =>
        (await inShop(me, () => loadJobs(me, { view })))
          .filter((row) => row.orderNumber.startsWith(run))
          .map((row) => row.orderNumber.slice(run.length));
      expect(await numbers("board")).toEqual(["OPEN"]);
      expect(await numbers("current")).toEqual(["NORTH-INSPECTION", "NORTH"]);
      expect(await numbers("past")).toEqual([]);
      const details = await loadJobDetails(me, number("NORTH"), new Headers());
      expect(details.documents.length).toBeGreaterThan(0);
      await expect(loadJobDetails(me, number("SOUTH"), new Headers())).rejects.toMatchObject({ status: 404 });

      // A notice keeps its job number after the job goes to another shop.
      const notices = await inShop(me, async () => await listUpdates(me));
      expect(notices).toMatchObject([{ orderNumber: number("SOUTH"), assigned: false, unread: true }]);
      expect(await inShop(me, () => unreadCount(me))).toBe(1);
      expect(await markRead(me, notices[0].id)).toBe(true);
      expect(await markRead(actor(lee, south), notices[0].id)).toBe(false);
    });

    it("downloads files and records who did", async () => {
      const me = actor(sam, north);
      const context = { actor: me, source: "portal" as const, headers: new Headers() };
      const response = await jobFile(context, number("NORTH"), "cad-" + jobs.NORTH.partId, false);
      expect(await response.text()).toBe("bytes");
      expect(await db.$count(portalAccessLogs, and(
        eq(portalAccessLogs.orderNumber, number("NORTH")), eq(portalAccessLogs.userId, sam)))).toBe(1);
      await expect(jobFile(context, number("SOUTH"), "cad-" + jobs.SOUTH.partId, false)).rejects.toMatchObject({ status: 404 });
    });

    it("reports, leaves feedback and calls Dibs exactly once", async () => {
      const form = (values: Record<string, string>) => {
        const data = new FormData();
        for (const [key, value] of Object.entries(values)) data.set(key, value);
        return data;
      };
      const me = actor(sam, north);
      const report = form({ kind: "delay", message: "Late" });
      expect((await reportJob(me, number("NORTH"), report, new Headers())).status).toBe(200);
      const feedback = () => form({ notInterested: "on", interest: "hide", reasons: "too_busy", comment: "Busy" });
      expect(await submitFeedback(me, number("OPEN"), feedback())).toMatchObject({ ok: true });
      expect(await submitFeedback(me, number("HELD"), feedback())).toHaveProperty("error");
      expect(await reserveJob(me, number("HELD"))).toBe(false);

      const results = await Promise.all([reserveJob(me, number("OPEN")), reserveJob(actor(lee, south), number("OPEN"))]);
      expect(results.sort()).toEqual([false, true]);
      const [held] = await db.select({ total: count() }).from(jobReservations).where(eq(jobReservations.orderId, jobs.OPEN.id));
      expect(held.total).toBe(1);
      const [event] = await db.select().from(eventLogs).where(and(
        eq(eventLogs.eventType, "job_reserved"), eq(eventLogs.entityId, String(jobs.OPEN.id))));
      expect(event).toMatchObject({ userId: null, portalUserId: expect.any(String) });
    });
  });
});
