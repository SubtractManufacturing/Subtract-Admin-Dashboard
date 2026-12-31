import "~/test/unlocked-stage";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "~/lib/db";
import {
  accounts,
  eventLogs,
  organizations,
  portalAccessChanges,
  portalInvitations,
  portalMemberships,
  users,
} from "~/lib/db/schema";
import { mergeOrganizations, previewMerge } from "~/lib/customer-merge.server";
import {
  archiveAccount,
  createAccount,
  setPrimaryContact,
  updateAccountProfile,
  updateContact,
} from "~/lib/organizations/accounts.server";
import { hasLocalDatabase } from "~/test/portal-database";
import { createTestCustomer, createTestVendor, deleteTestOrganizations } from "~/test/seed-organizations";
import {
  acceptPortalInvite,
  cancelPortalInvite,
  getPortalInvite,
  invitePortalUser,
  listPortalAccounts,
  listPortalInvitations,
  listPortalMemberships,
  loadPortalAccount,
  reissuePortalInvite,
  requireActiveMembership,
  revokePortalMembership,
  setPortalSuspended,
} from "./memberships.server";

// Capture links instead of sending them.
const { sent } = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock("./email.server", async (original) => ({
  ...(await original<typeof import("./email.server")>()),
  assertPortalEmailReady: async () => {},
  sendPortalEmail: async ({ body }: { body: string }) => {
    sent.push(/token=([\w-]+)/.exec(body)![1]);
  },
}));
// db.integration.test.ts covers the real permissions.
vi.mock("./readiness.server", () => ({ portalProblem: async () => null }));
vi.mock("./origin.server", () => ({ portalLink: (path: string, token: string) => `${path}#token=${token}` }));

const staff = { userId: randomUUID(), email: "admin@example.org" };
const lee = { userId: randomUUID(), email: `lee-${randomUUID()}@example.org` };
const sam = { userId: randomUUID(), email: `sam-${randomUUID()}@example.org` };
type Vendor = Awaited<ReturnType<typeof createTestVendor>>;
let north: Vendor, south: Vendor, east: Vendor, west: Vendor, buyer: Vendor;

async function join(person: typeof lee, accountId: string) {
  await invitePortalUser(staff, accountId, person.email);
  return acceptPortalInvite(sent.at(-1)!, person);
}
const denied = { status: 403 };
const memberId = async (person: typeof lee, accountId: string) =>
  (await loadPortalAccount(accountId))!.members.find((row) => row.email === person.email)!.id;

describe.skipIf(!hasLocalDatabase())("portal memberships", () => {
  beforeAll(async () => {
    await db.insert(users).values({ id: staff.userId, email: `${staff.userId}@example.org`, role: "Admin" });
    north = await createTestVendor({ companyName: `North ${randomUUID()}` });
    south = await createTestVendor({ companyName: `South ${randomUUID()}` });
    east = await createTestVendor({ companyName: `East ${randomUUID()}`, contactName: "Ana" });
    west = await createTestVendor({ companyName: `West ${randomUUID()}` });
    buyer = await createTestCustomer({ companyName: `Buyer ${randomUUID()}` });
  });
  afterAll(async () => {
    const shops = [north, south, east, west, buyer].filter(Boolean);
    const ids = shops.map((shop) => shop.id);
    if (ids.length) {
      await db.delete(portalAccessChanges).where(inArray(portalAccessChanges.accountId, ids));
      await db.delete(portalInvitations).where(inArray(portalInvitations.accountId, ids));
      await db.delete(portalMemberships).where(inArray(portalMemberships.accountId, ids));
    }
    // The merge records an event against the administrator.
    await db.delete(eventLogs).where(eq(eventLogs.userId, staff.userId));
    await deleteTestOrganizations(shops.map((shop) => shop.organizationId));
    await db.delete(users).where(eq(users.id, staff.userId));
  });

  it("accepts only the latest link, once, even when raced", async () => {
    await invitePortalUser(staff, north.id, lee.email);
    const [{ id }] = (await loadPortalAccount(north.id))!.invitations;
    await reissuePortalInvite(staff, north.id, id);
    const [old, latest] = sent.slice(-2);
    expect(await getPortalInvite(old)).toBeNull();
    await expect(acceptPortalInvite(old, lee)).rejects.toMatchObject({ status: 410 });
    await expect(acceptPortalInvite(latest, sam)).rejects.toMatchObject(denied);
    const race = await Promise.allSettled([acceptPortalInvite(latest, lee), acceptPortalInvite(latest, lee)]);
    expect(race.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await listPortalMemberships(lee.userId)).toEqual([
      { accountId: north.id, name: north.name, type: "vendor" },
    ]);
    expect((await listPortalAccounts(lee.email)).accounts.map((row) => row.accountId)).toEqual([north.id]);
  });

  it("lists each person's latest invitation until it is accepted", async () => {
    const kim = { userId: randomUUID(), email: `kim-${randomUUID()}@example.org` };
    const listed = async () =>
      (await listPortalInvitations(kim.email)).invitations.map(({ id, status }) => ({ id, status }));
    const openId = async () =>
      (await loadPortalAccount(west.id))!.invitations.find((row) => row.email === kim.email)!.id;
    await invitePortalUser(staff, west.id, kim.email);
    await reissuePortalInvite(staff, west.id, await openId());
    const id = await openId();
    expect(await listed()).toEqual([{ id, status: "pending" }]);
    await cancelPortalInvite(staff, west.id, id);
    expect(await listed()).toEqual([{ id, status: "canceled" }]);
    await join(kim, west.id);
    expect(await listed()).toEqual([]);
    await revokePortalMembership(staff, west.id, await memberId(kim, west.id));
    expect(await listed()).toEqual([]);
  });

  it("makes a revocation wait for a write in progress, then denies the next one", async () => {
    await join(sam, north.id);
    await join(lee, south.id);
    const id = await memberId(lee, north.id);
    const events: string[] = [];
    let revoking!: Promise<void>;
    await db.transaction(async (tx) => {
      await requireActiveMembership(lee.userId, north.id, tx);
      revoking = revokePortalMembership(staff, north.id, id).then(() => void events.push("revoked"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      events.push("written");
    });
    await revoking;
    expect(events).toEqual(["written", "revoked"]);
    await expect(requireActiveMembership(lee.userId, north.id)).rejects.toMatchObject(denied);
    await requireActiveMembership(sam.userId, north.id);
    await requireActiveMembership(lee.userId, south.id);
  });

  it("suspends everyone and pending invitations, and restores nobody who was revoked", async () => {
    await invitePortalUser(staff, north.id, `new-${randomUUID()}@example.org`);
    const pending = sent.at(-1)!;
    await setPortalSuspended(staff, north.id, true);
    await expect(requireActiveMembership(sam.userId, north.id)).rejects.toMatchObject(denied);
    expect(await getPortalInvite(pending)).toBeNull();
    await setPortalSuspended(staff, north.id, false);
    await requireActiveMembership(sam.userId, north.id);
    await expect(requireActiveMembership(lee.userId, north.id)).rejects.toMatchObject(denied);
  });

  /** Runs `work` while `operation` waits for the shop's organization, as it would for a merge. */
  async function duringMerge<T>(
    shop: Vendor,
    operation: () => Promise<T>,
    work: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>,
  ) {
    let running!: Promise<PromiseSettledResult<T>[]>;
    await db.transaction(async (tx) => {
      await tx.select().from(organizations).where(eq(organizations.id, shop.organizationId)).for("update");
      running = Promise.allSettled([operation()]);
      const waiting = async () => {
        const [row] = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))`,
        );
        return row.n > 0;
      };
      await vi.waitFor(async () => expect(await waiting()).toBe(true), { timeout: 5000 });
      await work(tx);
    });
    return (await running)[0];
  }

  it.each<[string, () => Vendor, () => Promise<unknown>]>([
    ["a portal write", () => east, () => db.transaction((tx) => requireActiveMembership(lee.userId, east.id, tx))],
    ["suspending", () => east, () => setPortalSuspended(staff, east.id, false)],
    ["a billing address", () => east, () => updateAccountProfile("vendor", east.id, { billingAddressLine1: "1 Mill Rd" })],
    ["a contact edit", () => east, () => updateContact(east.organizationId, east.primaryContactId!, { title: "Owner" })],
    ["a primary contact", () => east, () => setPrimaryContact(east.organizationId, east.primaryContactId!)],
    ["a vendor from a customer", () => buyer, () => createAccount("vendor", {}, { fromCustomerId: buyer.id })],
    ["archiving", () => buyer, () => archiveAccount(buyer.id)],
  ])("locks the organization before the account for %s", async (name, shop, operation) => {
    if (name === "a portal write") await join(lee, east.id);
    const { id, primaryContactId } = shop();
    const result = await duringMerge(shop(), operation, async (tx) => {
      // Fails at once if the waiting operation already holds what a merge needs next.
      await tx.select().from(accounts).where(eq(accounts.id, id)).for("update", { noWait: true });
      if (primaryContactId) {
        await tx.execute(sql`select 1 from contacts where id = ${primaryContactId} for update nowait`);
        await tx.execute(sql`select 1 from organization_contacts where contact_id = ${primaryContactId} for update nowait`);
      }
    });
    expect(result).toMatchObject({ status: "fulfilled" });
  });

  it("handles an account that a merge moved while the request waited", async () => {
    const target = await createTestCustomer({ companyName: `Target ${randomUUID()}` });
    const move = (organizationId: string) => (tx: Pick<typeof db, "update">) =>
      tx.update(accounts).set({ organizationId }).where(eq(accounts.id, east.id));
    const there = move(target.organizationId);
    const back = move(east.organizationId);
    try {
      const write = () => db.transaction((tx) => requireActiveMembership(lee.userId, east.id, tx));
      expect(await duringMerge(east, write, there)).toMatchObject({ status: "rejected", reason: denied });
      expect(await write()).toMatchObject({ accountId: east.id });
      await back(db);

      expect(await duringMerge(east, () => archiveAccount(east.id), there)).toMatchObject({
        status: "rejected", reason: { status: 409 },
      });
      expect((await loadPortalAccount(east.id))!.account.archived).toBe(false);
      await back(db);

      await invitePortalUser(staff, east.id, sam.email);
      const token = sent.at(-1)!;
      expect(await duringMerge(east, () => acceptPortalInvite(token, sam), there)).toMatchObject({ status: "fulfilled" });
    } finally {
      await back(db);
      await deleteTestOrganizations([target.organizationId]);
    }
  });

  it("does not transfer or revive access when shops merge", async () => {
    await archiveAccount(north.id);
    // North's organization survives with its archived account taking over South's work.
    await db.update(organizations).set({ isArchived: false }).where(eq(organizations.id, north.organizationId));
    const pair = { survivorId: north.organizationId, mergedId: south.organizationId };
    await invitePortalUser(staff, south.id, `pending-${randomUUID()}@example.org`);
    expect(await previewMerge(pair)).not.toHaveProperty("portalAccessLost");
    expect((await previewMerge(pair, { portalAccess: true })).portalAccessLost).toEqual([
      { type: "vendor", accountId: south.id, people: 1, invitations: 1 },
    ]);
    await mergeOrganizations(
      pair,
      { kind: "staff", userId: staff.userId, email: staff.email, name: null, role: "Admin" },
    );
    const detail = await loadPortalAccount(north.id);
    expect(detail!.account).toMatchObject({ archived: false, suspendedAt: expect.any(Date) });
    // The folded account keeps its people and history, and records why access ended.
    const folded = await loadPortalAccount(south.id);
    expect(folded!.account).toMatchObject({ archived: true, suspendedAt: expect.any(Date) });
    expect(folded!.members.map((row) => row.email)).toEqual([lee.email]);
    expect(folded!.changes.map((row) => row.action)).toEqual(["suspended", "invited", "accepted", "invited"]);
    expect(folded!.changes[0].actorId).toBe(staff.userId);
    for (const [person, accountId] of [[sam, north.id], [lee, south.id], [lee, north.id]] as const) {
      await expect(requireActiveMembership(person.userId, accountId)).rejects.toMatchObject(denied);
    }
  });
});
