import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/lib/db";
import { eventLogs, users } from "~/lib/db/schema";
import { hasLocalDatabase } from "~/test/portal-database";

type Identity = { id: string; email: string; email_confirmed_at?: string; user_metadata: object };

// Stands in for the shared Auth project. It has no delete method, so any
// attempt to delete an identity fails the test.
const auth = vi.hoisted(() => ({ people: [] as Identity[], invited: [] as string[] }));
const admin = vi.hoisted(() => ({
  auth: {
    admin: {
      listUsers: async ({ page }: { page: number }) => ({
        data: { users: auth.people.slice((page - 1) * 2, page * 2) },
        error: null,
      }),
      getUserById: async (id: string) => {
        const user = auth.people.find((person) => person.id === id);
        return user
          ? { data: { user }, error: null }
          : { data: { user: null }, error: { code: "user_not_found" } };
      },
      inviteUserByEmail: async (email: string) => {
        let user = auth.people.find((person) => person.email === email);
        if (user?.email_confirmed_at)
          return { data: { user: null }, error: { code: "email_exists", message: "exists" } };
        if (!user) {
          user = { id: crypto.randomUUID(), email, user_metadata: {} };
          auth.people.push(user);
        }
        auth.invited.push(email);
        return { data: { user }, error: null };
      },
    },
  },
}));
vi.mock("./supabase.admin.server", () => ({ createAdminClient: () => admin }));

import { bootstrapStaff, refreshStaffRecord } from "./staff-lifecycle.server";
import { enableUser, inviteUser, removeStaff } from "./users.admin.server";
import { activateInvitedStaff, disableUser, syncStaffUser } from "./users";

const run = randomUUID();
const boss = { userId: randomUUID(), userEmail: `boss-${run}@example.org` };
const created: string[] = [];

function person(name: string, confirmed: boolean) {
  const identity: Identity = {
    id: randomUUID(),
    email: `${name}-${randomUUID()}@example.org`,
    user_metadata: { name },
    ...(confirmed ? { email_confirmed_at: "2026-12-01T00:00:00Z" } : {}),
  };
  auth.people.push(identity);
  return identity;
}
const invite = (email: string, confirmed?: string) => inviteUser(email, "http://x", boss, confirmed);
async function record(id: string) {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  return row && { role: row.role, status: row.status, isArchived: row.isArchived };
}
async function seed(id: string, email: string, values: Partial<typeof users.$inferInsert>) {
  await db.insert(users).values({ id, email, ...values });
}

describe.skipIf(!hasLocalDatabase())("staff lifecycle", () => {
  beforeAll(() => seed(boss.userId, boss.userEmail, { role: "Dev" }));
  beforeEach(() => {
    created.push(...auth.people.map((identity) => identity.id));
    auth.people.length = 0;
    auth.invited.length = 0;
  });
  afterAll(async () => {
    const ids = [...created, ...auth.people.map((identity) => identity.id), boss.userId];
    await db.delete(eventLogs).where(and(eq(eventLogs.entityType, "user"), inArray(eventLogs.entityId, ids)));
    await db.delete(users).where(inArray(users.id, ids));
  });

  it("activates a new person only when their invitation is accepted", async () => {
    const email = `new-${run}@example.org`;
    expect(await invite(email)).toEqual({ kind: "invited" });
    const { id } = auth.people[0];

    // Portal recovery confirms the email and sets a password.
    auth.people[0].email_confirmed_at = "2026-12-01T00:00:00Z";
    expect(await syncStaffUser(id, email, "New")).toMatchObject({ status: "pending" });
    await refreshStaffRecord({ ...auth.people[0] } as never);
    expect(await record(id)).toMatchObject({ status: "pending" });

    expect(await activateInvitedStaff(id)).toBe(true);
    expect(await activateInvitedStaff(id)).toBe(false);
    expect(await record(id)).toEqual({ role: "User", status: "active", isArchived: false });
  });

  it("ignores an accepted link once access was disabled or removed", async () => {
    const { id, email } = person("late", false);
    await invite(email);
    await disableUser(id, boss);
    expect(await activateInvitedStaff(id)).toBe(false);
    await removeStaff(id, boss);
    expect(await activateInvitedStaff(id)).toBe(false);
    expect(await activateInvitedStaff(randomUUID())).toBe(false);
    expect(await record(id)).toEqual({ role: "User", status: "disabled", isArchived: true });
  });

  it("gives a portal user staff access only after an Admin confirms that person", async () => {
    person("other", true);
    person("another", true);
    const { id, email } = person("vendor", true);
    const asked = {
      kind: "confirm",
      confirmation: { userId: id, hasSignIn: true, wasStaff: false, role: "User" },
    };
    expect(await invite(email)).toEqual(asked);
    expect(await invite(email, randomUUID())).toEqual(asked);
    expect(await record(id)).toBeUndefined();

    expect(await invite(email, id)).toEqual({ kind: "granted" });
    expect(await record(id)).toEqual({ role: "User", status: "active", isArchived: false });
    expect(auth.invited).toEqual([]);
    await expect(invite(email, id)).rejects.toThrow(/already staff/);
  });

  it("removes staff access without touching the sign-in, then reactivates as User", async () => {
    const { id, email } = person("leaver", true);
    await seed(id, email, { role: "Admin" });
    await removeStaff(id, boss);
    expect(await record(id)).toEqual({ role: "Admin", status: "disabled", isArchived: true });
    expect(auth.people.map((identity) => identity.id)).toEqual([id]);
    await expect(removeStaff(id, boss)).rejects.toThrow("User not found");

    expect(await invite(email)).toMatchObject({
      kind: "confirm",
      confirmation: { wasStaff: true, role: "User" },
    });
    expect(await record(id)).toMatchObject({ isArchived: true });
    expect(await invite(email, id)).toEqual({ kind: "granted" });
    expect(await record(id)).toEqual({ role: "User", status: "active", isArchived: false });

    const history = await db.select().from(eventLogs).where(eq(eventLogs.entityId, id));
    expect(history.map((event) => event.eventType).sort()).toEqual([
      "user.staff_granted",
      "user.staff_removed",
    ]);
  });

  it("sends removed staff without a sign-in a new invitation, after confirmation", async () => {
    const { id, email } = person("unfinished", false);
    await seed(id, email, { role: "Admin", status: "disabled", isArchived: true });
    expect(await invite(email)).toMatchObject({ kind: "confirm", confirmation: { hasSignIn: false } });
    expect(auth.invited).toEqual([]);
    expect(await invite(email, id)).toEqual({ kind: "invited" });
    expect(await record(id)).toEqual({ role: "User", status: "pending", isArchived: false });
  });

  it("keeps the role of a pending person who already has a password", async () => {
    const { id, email } = person("pending", true);
    await seed(id, email, { role: "Admin", status: "pending" });
    expect(await invite(email)).toMatchObject({ confirmation: { role: "Admin", wasStaff: false } });
    await invite(email, id);
    expect(await record(id)).toEqual({ role: "Admin", status: "active", isArchived: false });
  });

  it("lifts a disable without accepting an unfinished invitation", async () => {
    const unfinished = person("unconfirmed", false);
    const settled = person("settled", true);
    for (const { id, email } of [unfinished, settled]) await seed(id, email, { status: "disabled" });
    await expect(invite(settled.email)).rejects.toThrow(/disabled/);
    await enableUser(unfinished.id, boss);
    await enableUser(settled.id, boss);
    expect(await record(unfinished.id)).toMatchObject({ status: "pending" });
    expect(await record(settled.id)).toMatchObject({ status: "active" });

    // A stale page must not turn "pending" into "active".
    unfinished.email_confirmed_at = "2026-12-01T00:00:00Z";
    await expect(enableUser(unfinished.id, boss)).rejects.toThrow(/just changed/);
    expect(await record(unfinished.id)).toMatchObject({ status: "pending" });
    await expect(enableUser(randomUUID(), boss)).rejects.toThrow(/no longer has a sign-in/);
  });

  it("refreshes existing staff and never creates a row for anyone else", async () => {
    const vendor = person("vendor", true);
    expect(await refreshStaffRecord(vendor as never)).toBe(false);
    expect(await record(vendor.id)).toBeUndefined();
  });

  it("refuses to bootstrap once an Admin or Dev is active", async () => {
    const { id, email } = person("intruder", true);
    await expect(bootstrapStaff(admin as unknown as SupabaseClient, email, "Admin")).rejects.toThrow(
      /already exists/,
    );
    expect(await record(id)).toBeUndefined();
  });
});
