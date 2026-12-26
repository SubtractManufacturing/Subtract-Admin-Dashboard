import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLoginAuditLog, getLoginAuditLogs, getRecentFailedLogins } from "./audit-log";
import { db } from "./db";
import { loginAuditLogs, users } from "./db/schema";
import {
  disableUser,
  enableUser,
  getAllUsers,
  getUserById,
  getUserRole,
  syncStaffUser,
  updateUserRole,
  type UserEventContext,
} from "./users";
import { deleteUser, inviteUser } from "./users.admin.server";
import { createOrdersFixture } from "~/test/orders-fixture";
import { mockServices } from "~/test/mocks/server";
import { SUPABASE_TEST_URL } from "~/test/mocks/users";

const fixture = createOrdersFixture("usr");
const services = mockServices();
let ctx: UserEventContext;

beforeEach(async () => {
  const admin = await fixture.user({ role: "Admin" });
  ctx = { userId: admin.id, userEmail: admin.email, ipAddress: "10.0.0.9", userAgent: "vitest" };
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => fixture.cleanup());

const eventsOf = (id: string) => fixture.events("user", id);

describe("role and access changes", () => {
  it("changes the role and records who did it, from where, and both roles", async () => {
    const target = await fixture.user({ role: "User" });
    expect((await updateUserRole(target.id, "Admin", ctx)).role).toBe("Admin");
    expect(await getUserRole(target.id)).toBe("Admin");
    expect(await eventsOf(target.id)).toEqual([
      expect.objectContaining({
        eventType: "user.role_changed",
        userId: ctx.userId,
        ipAddress: "10.0.0.9",
        userAgent: "vitest",
        description: `${ctx.userEmail} changed ${target.email} from User to Admin`,
        metadata: { from: "User", to: "Admin", targetEmail: target.email },
      }),
    ]);
  });

  it("disables and enables without touching the role", async () => {
    const target = await fixture.user({ role: "Dev" });
    expect(await disableUser(target.id, ctx)).toMatchObject({ status: "disabled", role: "Dev" });
    expect(await enableUser(target.id, ctx)).toMatchObject({ status: "active", role: "Dev" });
    const events = await eventsOf(target.id);
    expect(events.map((e) => e.eventType)).toEqual(["user.disabled", "user.enabled"]);
    expect(events.map((e) => e.metadata)).toEqual([{ targetEmail: target.email }, { targetEmail: target.email }]);
  });

  it("changes only the one user", async () => {
    const [target, bystander] = [await fixture.user(), await fixture.user()];
    await updateUserRole(target.id, "Dev", ctx);
    await disableUser(target.id, ctx);
    expect(await getUserById(bystander.id)).toMatchObject({ role: "User", status: "active" });
  });

  it.each([
    ["role change", (id: string) => updateUserRole(id, "Dev", ctx)],
    ["disable", (id: string) => disableUser(id, ctx)],
    ["enable", (id: string) => enableUser(id, ctx)],
    ["delete", (id: string) => deleteUser(id, ctx)],
  ])("%s of an unknown user fails and logs nothing", async (_name, run) => {
    const id = randomUUID();
    await expect(run(id)).rejects.toThrow("User not found");
    expect(await eventsOf(id)).toEqual([]);
    expect(services.calls("supabase")).toEqual([]);
  });

  it("treats someone without a row as a plain User, never as staff with rights", async () => {
    expect(await getUserRole(randomUUID())).toBe("User");
  });
});

describe("signing in (staff gate)", () => {
  it("activates an invited user and refreshes name and email", async () => {
    const invited = await fixture.user({ status: "pending", name: null, role: "Admin" });
    const email = `${fixture.next()}@new.example`;
    expect(await syncStaffUser(invited.id, email, "Ada")).toEqual({ role: "Admin", status: "active", isArchived: false });
    expect(await getUserById(invited.id)).toMatchObject({ email, name: "Ada", status: "active" });
  });

  it("never re-activates a disabled or deleted user", async () => {
    const disabled = await fixture.user({ status: "disabled" });
    const deleted = await fixture.user({ status: "disabled", isArchived: true });
    expect((await syncStaffUser(disabled.id, disabled.email, null))?.status).toBe("disabled");
    expect(await syncStaffUser(deleted.id, deleted.email, null)).toMatchObject({ status: "disabled", isArchived: true });
  });

  it("does not make a stranger staff, nor blank a stored email", async () => {
    const id = randomUUID();
    expect(await syncStaffUser(id, "stranger@x.example", "S")).toBeNull();
    expect(await getUserById(id)).toBeUndefined();
    const known = await fixture.user();
    await syncStaffUser(known.id, "", "S");
    expect((await getUserById(known.id)).email).toBe(known.email);
  });
});

describe("invites", () => {
  it("invites with the lowest role, pending, and logs it once", async () => {
    const email = `${fixture.next()}@invite.example`;
    const invited = await inviteUser(email, "http://localhost:3000/set-password", ctx);
    fixture.track.userIds.push(invited.id);
    expect(await getUserById(invited.id)).toMatchObject({ email, role: "User", status: "pending" });
    expect((await eventsOf(invited.id)).map((e) => e.eventType)).toEqual(["user.invited"]);
    expect(services.calls("supabase", "invite")).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ email }) }),
    ]);
  });

  it("inviting an existing admin again does not reset their role or status", async () => {
    const email = `${fixture.next()}@invite.example`;
    const invited = await inviteUser(email, "http://x", ctx);
    fixture.track.userIds.push(invited.id);
    await db.update(users).set({ role: "Admin", status: "active" }).where(eq(users.id, invited.id));
    await inviteUser(email, "http://x", ctx);
    expect(await getUserById(invited.id)).toMatchObject({ role: "Admin", status: "active" });
  });

  it.each([
    [429, { msg: "slow down" }, /Too many invites/],
    [422, { msg: "bad address" }, /Invite failed: bad address/],
  ])("explains a %i from the auth service and creates no row", async (status, body, message) => {
    services.use(http.post(`${SUPABASE_TEST_URL}/auth/v1/invite`, () => HttpResponse.json(body, { status })));
    const email = `${fixture.next()}@invite.example`;
    await expect(inviteUser(email, "http://x", ctx)).rejects.toThrow(message);
    expect(await db.select().from(users).where(eq(users.email, email))).toEqual([]);
  });
});

describe("deleting a user", () => {
  it("removes the login, keeps an archived row for history and hides them from the list", async () => {
    const target = await fixture.user({ role: "Admin" });
    expect((await getAllUsers()).map((u) => u.id)).toContain(target.id);
    await deleteUser(target.id, ctx);
    expect(services.calls("supabase", "deleteUser")[0].url).toContain(target.id);
    expect(await getUserById(target.id)).toMatchObject({ isArchived: true, status: "disabled" });
    expect((await getAllUsers()).map((u) => u.id)).not.toContain(target.id);
    expect((await eventsOf(target.id))[0]).toMatchObject({
      eventType: "user.deleted",
      metadata: { targetEmail: target.email, targetRole: "Admin" },
    });
  });

  it("keeps the staff row as it was when the login could not be removed", async () => {
    services.use(
      http.delete(`${SUPABASE_TEST_URL}/auth/v1/admin/users/:id`, () => HttpResponse.json({ msg: "no" }, { status: 500 })),
    );
    const target = await fixture.user();
    await expect(deleteUser(target.id, ctx)).rejects.toThrow(/Auth delete failed/);
    expect(await getUserById(target.id)).toMatchObject({ isArchived: false, status: "active" });
    expect(await eventsOf(target.id)).toEqual([]);
  });
});

describe("the login audit log", () => {
  const emails: string[] = [];
  afterAll(async () => {
    if (emails.length) await db.delete(loginAuditLogs).where(inArray(loginAuditLogs.email, emails));
  });
  async function attempts(rows: Array<[success: boolean, minutesAgo: number]>) {
    const email = `${fixture.next()}@login.example`;
    emails.push(email);
    for (const [success, minutesAgo] of rows) {
      const row = await createLoginAuditLog({ email, success, ipAddress: "10.0.0.1", userId: success ? email : null });
      await db
        .update(loginAuditLogs)
        .set({ createdAt: new Date(Date.now() - minutesAgo * 60_000) })
        .where(eq(loginAuditLogs.id, row!.id));
    }
    return email;
  }

  it("counts recent failures of one address only", async () => {
    const email = await attempts([[false, 5], [true, 4], [false, 50], [false, 61], [false, 200]]);
    await attempts([[false, 1]]);
    expect(await getRecentFailedLogins(email)).toHaveLength(2);
    expect(await getRecentFailedLogins(email, 10)).toHaveLength(1);
    expect(await getRecentFailedLogins(email, 300)).toHaveLength(4);
  });

  it("filters and pages, newest first", async () => {
    const email = await attempts([[false, 3], [true, 2], [false, 1]]);
    const ages = async (options: Parameters<typeof getLoginAuditLogs>[0]) =>
      (await getLoginAuditLogs(options)).map((row) => row.success);
    expect(await ages({ email })).toEqual([false, true, false]);
    expect(await ages({ email, limit: 1, offset: 1 })).toEqual([true]);
    expect(await ages({ email, userId: email })).toEqual([true]);
  });

  it("does not block a sign-in when the log cannot be written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "insert").mockImplementation(() => {
      throw new Error("disk full");
    });
    await expect(createLoginAuditLog({ email: "a@b.example", success: true, ipAddress: "::1" })).resolves.toBeNull();
  });
});
