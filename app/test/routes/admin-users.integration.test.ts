/** Role changes, disabling, deleting and inviting staff: who may do it, to whom. */
import "~/test/route-stage";
import { desc, eq } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { eventLogs } from "~/lib/db/schema";
import * as actionItems from "~/routes/_protected.ActionItems";
import * as detail from "~/routes/_protected.admin.users.$userId";
import * as index from "~/routes/_protected.admin.users._index";
import { staffDirectory } from "~/test/auth-staff";
import { mockServices } from "~/test/mocks/server";
import { SUPABASE_TEST_URL, type TestUser } from "~/test/mocks/users";
import { callAction, callLoader } from "~/test/route-harness";

const services = mockServices();
const staff = staffDirectory(services);
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

type Role = TestUser["role"];

const manage = (actor: TestUser, targetId: string, form: Record<string, string>) =>
  callAction(detail.action, `/admin/users/${targetId}`, {
    params: { userId: targetId },
    headers: { ...staff.as(actor), "x-forwarded-for": "10.2.0.1, 172.16.0.1", "user-agent": "vitest" },
    form: { password: actor.password, ...form },
  });
const view = (actor: TestUser, targetId: string) =>
  callLoader(detail.loader, `/admin/users/${targetId}`, {
    params: { userId: targetId },
    headers: staff.as(actor),
  });
const invite = (actor: TestUser, form: Record<string, string>) =>
  callAction(index.action, "/admin/users", {
    headers: staff.as(actor),
    form: { intent: "inviteUser", password: actor.password, ...form },
  });
const useApp = (user: TestUser) =>
  callLoader(actionItems.loader, "/ActionItems", { headers: staff.as(user) });
const eventsAbout = (id: string) =>
  db.select().from(eventLogs).where(eq(eventLogs.entityId, id)).orderBy(desc(eventLogs.createdAt));

describe("changing a role", () => {
  const TOO_HIGH = "Cannot assign a role equal to or above your own";
  const NOT_YOURS = "Insufficient permissions";
  it.each<[Role, Role, Role, string | null]>([
    // actor, target, new role, reason it is refused
    ["Admin", "User", "User", null],
    ["Admin", "User", "Admin", TOO_HIGH],
    ["Admin", "User", "Dev", TOO_HIGH],
    ["Admin", "Admin", "User", NOT_YOURS],
    ["Admin", "Dev", "User", NOT_YOURS],
    ["Dev", "User", "Admin", null],
    ["Dev", "Admin", "User", null],
    ["Dev", "User", "Dev", TOO_HIGH],
    ["Dev", "Dev", "User", NOT_YOURS],
    ["User", "User", "Admin", "Unauthorized"],
  ])("%s turning a %s into %s: refused because %s", async (actorRole, targetRole, role, error) => {
    const allowed = error === null;
    const actor = await staff.add({ role: actorRole });
    const target = await staff.add({ role: targetRole });
    const response = await manage(actor, target.id, { intent: "updateRole", role });
    expect(response.status).toBe(allowed ? 200 : 403);
    expect(await response.json()).toEqual(allowed ? { success: true } : { error });
    expect((await staff.row(target.id)).role).toBe(allowed ? role : targetRole);
    expect(await eventsAbout(target.id)).toHaveLength(allowed ? 1 : 0);
  });

  it("records who changed what, from where", async () => {
    const dev = await staff.add({ role: "Dev" });
    const target = await staff.add();
    await manage(dev, target.id, { intent: "updateRole", role: "Admin" });
    expect(await eventsAbout(target.id)).toMatchObject([
      {
        eventType: "user.role_changed",
        metadata: { from: "User", to: "Admin", targetEmail: target.email },
        userId: dev.id,
        userEmail: dev.email,
        ipAddress: "10.2.0.1",
        userAgent: "vitest",
      },
    ]);
  });

  it("takes effect on the target's next request, without a new login", async () => {
    const dev = await staff.add({ role: "Dev" });
    const admin = await staff.add({ role: "Admin" });
    const bystander = await staff.add();
    await manage(dev, admin.id, { intent: "updateRole", role: "User" });
    const response = await manage(admin, bystander.id, { intent: "disableUser" });
    expect(response.status).toBe(403);
    expect((await staff.row(bystander.id)).status).toBe("active");
  });

  it.each(["", "Owner", "admin"])("refuses %j, which is not a role", async (role) => {
    const dev = await staff.add({ role: "Dev" });
    const target = await staff.add();
    expect((await manage(dev, target.id, { intent: "updateRole", role })).status).toBe(400);
    expect((await staff.row(target.id)).role).toBe("User");
  });
});

describe("your own account", () => {
  it.each<Record<string, string>>([
    { intent: "updateRole", role: "User" },
    { intent: "updateRole", role: "Dev" },
    { intent: "disableUser" },
    { intent: "enableUser" },
    { intent: "deleteUser" },
  ])("cannot be changed with %o", async (form) => {
    for (const role of ["Admin", "Dev"] as const) {
      const self = await staff.add({ role });
      const response = await manage(self, self.id, form);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Cannot modify your own account" });
      expect(await staff.row(self.id)).toMatchObject({ role, status: "active", isArchived: false });
    }
    expect(services.calls("supabase", "deleteUser")).toHaveLength(0);
  });
});

describe("the password confirmation", () => {
  it.each([
    ["is missing", "", 400, "Password confirmation required"],
    ["is wrong", "not-it", 403, "Invalid password"],
  ])("stops every change when it %s", async (_name, password, status, error) => {
    const dev = await staff.add({ role: "Dev" });
    const target = await staff.add();
    for (const form of [
      { intent: "updateRole", role: "Admin" },
      { intent: "disableUser" },
      { intent: "deleteUser" },
    ]) {
      const response = await manage(dev, target.id, { ...form, password } as Record<string, string>);
      expect([response.status, await response.json()]).toEqual([status, { error }]);
    }
    const response = await invite(dev, { email: "new@staff.example", password });
    expect([response.status, await response.json()]).toEqual([status, { error }]);
    expect(await staff.row(target.id)).toMatchObject({ role: "User", status: "active", isArchived: false });
    expect(services.calls("supabase", "invite")).toHaveLength(0);
    expect(services.calls("supabase", "deleteUser")).toHaveLength(0);
  });

  it("must be the actor's own, not the target's", async () => {
    const admin = await staff.add({ role: "Admin" });
    const target = await staff.add();
    const response = await manage(admin, target.id, { intent: "disableUser", password: target.password });
    expect(response.status).toBe(403);
  });
});

describe("disabling and deleting", () => {
  it("locks a disabled person out at once and lets them back in when enabled", async () => {
    const admin = await staff.add({ role: "Admin" });
    const target = await staff.add();
    expect((await useApp(target)).status).toBe(200);

    expect(await (await manage(admin, target.id, { intent: "disableUser" })).json()).toEqual({ success: true });
    expect((await useApp(target)).headers.get("Location")).toMatch(/^\/login\?error=Account%20disabled/);

    expect(await (await manage(admin, target.id, { intent: "enableUser" })).json()).toEqual({ success: true });
    expect((await useApp(target)).status).toBe(200);
    expect((await eventsAbout(target.id)).map(({ eventType }) => eventType)).toEqual(["user.enabled", "user.disabled"]);
  });

  it("deletes the login, archives the row, and keeps the audit trail", async () => {
    const admin = await staff.add({ role: "Admin" });
    const target = await staff.add();
    const response = await manage(admin, target.id, { intent: "deleteUser" });

    expect(response.headers.get("Location")).toBe("/admin/users");
    expect(services.calls("supabase", "deleteUser").map(({ url }) => url.split("/").at(-1))).toEqual([target.id]);
    expect(await staff.row(target.id)).toMatchObject({ isArchived: true, status: "disabled" });
    expect(await eventsAbout(target.id)).toMatchObject([{ eventType: "user.deleted", userEmail: admin.email }]);
    expect((await useApp(target)).headers.get("Location")).toMatch(/^\/login\?error=/);

    const list = await callLoader(index.loader, "/admin/users", { headers: staff.as(admin) });
    expect(((await list.json()).users as { id: string }[]).some(({ id }) => id === target.id)).toBe(false);
  });

  it("cannot bring a deleted person back with a stale form", async () => {
    const admin = await staff.add({ role: "Admin" });
    const deleted = await staff.add({ status: "disabled", isArchived: true });
    expect((await manage(admin, deleted.id, { intent: "enableUser" })).status).toBe(404);
    expect((await staff.row(deleted.id)).status).toBe("disabled");
    expect((await view(admin, deleted.id)).status).toBe(404);
  });

  it("changes nothing when Supabase refuses the deletion", async () => {
    services.use(
      http.delete(`${SUPABASE_TEST_URL}/auth/v1/admin/users/:id`, () =>
        HttpResponse.json({ msg: "database is locked" }, { status: 500 }),
      ),
    );
    const admin = await staff.add({ role: "Admin" });
    const target = await staff.add();
    expect((await manage(admin, target.id, { intent: "deleteUser" })).status).toBe(500);
    expect(await staff.row(target.id)).toMatchObject({ isArchived: false, status: "active" });
    expect(await eventsAbout(target.id)).toHaveLength(0);
  });
});

describe("the user page", () => {
  it.each<[Role, Role, boolean]>([
    ["Admin", "User", true],
    ["Admin", "Admin", false],
    ["Admin", "Dev", false],
    ["Dev", "Admin", true],
  ])("tells %s whether a %s can be managed: %s", async (actorRole, targetRole, canManage) => {
    const actor = await staff.add({ role: actorRole });
    const target = await staff.add({ role: targetRole });
    expect(await (await view(actor, target.id)).json()).toMatchObject({ canManage, isSelf: false });
  });

  it("offers no management of yourself", async () => {
    const dev = await staff.add({ role: "Dev" });
    expect(await (await view(dev, dev.id)).json()).toMatchObject({ canManage: false, isSelf: true });
  });

  it("answers 404 for an unknown person", async () => {
    const dev = await staff.add({ role: "Dev" });
    expect((await view(dev, "nobody")).status).toBe(404);
    expect((await manage(dev, "nobody", { intent: "disableUser" })).status).toBe(404);
  });
});

describe("inviting", () => {
  /** The mocked Supabase gives an invited address a stable id. */
  async function invitedRow(actor: TestUser, email: string) {
    const list = await callLoader(index.loader, "/admin/users", { headers: staff.as(actor) });
    return ((await list.json()).users as Array<{ id: string; email: string; role: Role; status: string }>).find(
      (row) => row.email === email,
    );
  }
  const newEmail = () => `invite-${crypto.randomUUID()}@staff.example`;

  it("mails the invite and lists the person as pending with role User, whatever the form says", async () => {
    const admin = await staff.add({ role: "Admin" });
    const email = newEmail();
    const response = await invite(admin, { email: `  ${email.toUpperCase()} `, role: "Dev", status: "active" });

    expect(await response.json()).toEqual({ success: true, message: `Invite sent to ${email}` });
    expect(services.calls("supabase", "invite")).toMatchObject([
      { body: { email }, url: expect.stringContaining(encodeURIComponent("/auth/callback")) },
    ]);
    const row = await invitedRow(admin, email);
    expect(row).toMatchObject({ role: "User", status: "pending" });

    staff.login({ id: row!.id, email });
    expect(await eventsAbout(row!.id)).toMatchObject([{ eventType: "user.invited", userId: admin.id }]);
  });

  it("activates the person on first sign-in", async () => {
    const admin = await staff.add({ role: "Admin" });
    const email = newEmail();
    await invite(admin, { email });
    const person = staff.login({ id: (await invitedRow(admin, email))!.id, email });
    expect((await useApp(person)).status).toBe(200);
    expect((await staff.row(person.id)).status).toBe("active");
  });

  it("keeps someone out who was disabled before accepting", async () => {
    const admin = await staff.add({ role: "Admin" });
    const email = newEmail();
    await invite(admin, { email });
    const person = staff.login({ id: (await invitedRow(admin, email))!.id, email });
    await manage(admin, person.id, { intent: "disableUser" });
    expect((await useApp(person)).headers.get("Location")).toMatch(/^\/login\?error=/);
    expect((await staff.row(person.id)).status).toBe("disabled");
  });

  it("does not reset the role or status of someone who is already staff", async () => {
    const dev = await staff.add({ role: "Dev" });
    const email = newEmail();
    await invite(dev, { email });
    const person = staff.login({ id: (await invitedRow(dev, email))!.id, email });
    await manage(dev, person.id, { intent: "updateRole", role: "Admin" });
    await manage(dev, person.id, { intent: "disableUser" });
    await invite(dev, { email });
    expect(await staff.row(person.id)).toMatchObject({ role: "Admin", status: "disabled" });
  });

  it.each(["", "not-an-address"])("refuses %j", async (email) => {
    const admin = await staff.add({ role: "Admin" });
    expect((await invite(admin, { email })).status).toBe(400);
    expect(services.calls("supabase", "invite")).toHaveLength(0);
  });

  it.each([
    [429, "slow down", "Too many invites sent. Please wait before trying again."],
    [400, "Email rate limit exceeded", "Too many invites sent. Please wait before trying again."],
    [422, "email_exists", "Invite failed: email_exists"],
  ])("explains a Supabase %i and records no invite", async (status, msg, error) => {
    services.use(
      http.post(`${SUPABASE_TEST_URL}/auth/v1/invite`, () => HttpResponse.json({ msg }, { status })),
    );
    const admin = await staff.add({ role: "Admin" });
    const email = newEmail();
    const response = await invite(admin, { email });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error });
    expect(await invitedRow(admin, email)).toBeUndefined();
  });

  it("does nothing for an unknown action", async () => {
    const admin = await staff.add({ role: "Admin" });
    const target = await staff.add();
    expect((await invite(admin, { intent: "makeAdmin", email: target.email })).status).toBe(400);
    expect((await manage(admin, target.id, { intent: "makeAdmin" })).status).toBe(400);
    expect(await eventsAbout(target.id)).toHaveLength(0);
  });

  it("is refused to role User even with the right password", async () => {
    const user = await staff.add();
    expect((await invite(user, { email: newEmail() })).status).toBe(403);
    expect(services.calls("supabase", "invite")).toHaveLength(0);
  });
});
