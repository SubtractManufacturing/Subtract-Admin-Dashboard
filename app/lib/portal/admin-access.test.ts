import { beforeEach, expect, it, vi } from "vitest";
import { clearEnvCache } from "~/lib/env.server";
import * as memberships from "~/lib/portal/memberships.server";
import { loader as movedLoader } from "~/routes/_protected.admin.portal-access.$";
import { loader as invitationsLoader } from "~/routes/_protected.admin.users.invitations";
import { action, loader } from "~/routes/_protected.admin.users.portal.$accountId";
import { loader as listLoader } from "~/routes/_protected.admin.users.portal._index";
import { testUuid } from "~/test/ids";

const { requireStaff, flag } = vi.hoisted(() => ({
  requireStaff: vi.fn(),
  flag: { enabled: true },
}));
vi.mock("~/lib/auth.server", () => ({ requireStaff }));
// Keep the real role check. Only the stored flag is supplied.
vi.mock("~/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  const now = "2026-12-01 10:00:00.000";
  return {
    db: drizzle(async () => ({
      rows: [[1, "admin_console_access", "Admin", null, flag.enabled, now, now, null]],
    })),
  };
});
vi.mock("~/lib/portal/permissions.server", () => ({
  verifyPortalPermissions: async () => ["Missing a grant."],
}));
vi.mock("~/lib/portal/memberships.server", () => ({
  PortalAccessError: class extends Error {},
  listPortalAccounts: vi.fn(),
  listPortalInvitations: vi.fn(),
  loadPortalAccount: vi.fn(),
  invitePortalUser: vi.fn(),
  reissuePortalInvite: vi.fn(),
  cancelPortalInvite: vi.fn(),
  revokePortalMembership: vi.fn(),
  setPortalSuspended: vi.fn(),
}));

const accountId = testUuid(1);
const inviteId = testUuid(2);
const memberId = testUuid(3);
const path = `/admin/users/portal/${accountId}`;
const staff = { userId: "staff-1", email: "admin@example.org" };

function as(role: string) {
  requireStaff.mockResolvedValue({ actor: { kind: "staff", role, ...staff }, headers: new Headers({ "X-Test-Auth": "refreshed" }) });
}
function post(fields: Record<string, string>, origin = "http://localhost") {
  return action({
    request: new Request("http://localhost" + path, {
      method: "POST",
      headers: { Origin: origin },
      body: new URLSearchParams(fields),
    }),
    params: { accountId },
    context: {},
  });
}
const writes = [
  memberships.invitePortalUser,
  memberships.reissuePortalInvite,
  memberships.cancelPortalInvite,
  memberships.revokePortalMembership,
  memberships.setPortalSuspended,
];
const intents: [Record<string, string>, (typeof writes)[number], unknown[]][] = [
  [{ intent: "invite", email: "lee@example.org" }, memberships.invitePortalUser, ["lee@example.org"]],
  [{ intent: "reissue", id: inviteId }, memberships.reissuePortalInvite, [inviteId]],
  [{ intent: "cancel", id: inviteId }, memberships.cancelPortalInvite, [inviteId]],
  [{ intent: "revoke", id: memberId }, memberships.revokePortalMembership, [memberId]],
  [{ intent: "suspend" }, memberships.setPortalSuspended, [true]],
  [{ intent: "restore" }, memberships.setPortalSuspended, [false]],
];

beforeEach(() => {
  vi.clearAllMocks();
  flag.enabled = true;
  as("Admin");
});

it.each([
  ["regular staff", "User", true],
  ["an administrator with the console off", "Admin", false],
])("refuses %s everywhere", async (_name, role, enabled) => {
  as(role);
  flag.enabled = enabled;
  const args = { request: new Request("http://localhost" + path), params: { accountId }, context: {} };
  await expect(loader(args)).rejects.toMatchObject({ status: 302 });
  await expect(listLoader(args)).rejects.toMatchObject({ status: 302 });
  await expect(invitationsLoader(args)).rejects.toMatchObject({ status: 302 });
  for (const [fields] of intents) expect((await post(fields)).status).toBe(403);
  for (const write of writes) expect(write).not.toHaveBeenCalled();
  expect(memberships.loadPortalAccount).not.toHaveBeenCalled();
  expect(memberships.listPortalAccounts).not.toHaveBeenCalled();
  expect(memberships.listPortalInvitations).not.toHaveBeenCalled();
});

it("stops every page at the staff gate without a staff session", async () => {
  const denied = new Response(null, { status: 302 });
  requireStaff.mockRejectedValue(denied);
  const args = { request: new Request("http://localhost" + path), params: { accountId }, context: {} };
  for (const load of [loader, listLoader, invitationsLoader, movedLoader]) {
    await expect(load(args)).rejects.toBe(denied);
  }
  expect(memberships.listPortalInvitations).not.toHaveBeenCalled();
});

it("warns about missing portal settings without sending any value", async () => {
  vi.stubEnv("PORTAL_ORIGIN", "https://portal.example.org");
  vi.stubEnv("PUBLIC_APP_URL", "https://staff.example.org");
  vi.stubEnv("SUPABASE_URL", "https://auth.example.org");
  vi.stubEnv("PORTAL_DEV_MAILBOX_URL", "");
  for (const name of ["URL", "ANON_KEY", "SERVICE_ROLE_KEY"]) vi.stubEnv("PORTAL_SUPABASE_" + name, "");
  vi.stubEnv("SUPABASE_ANON_KEY", "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "private-service-key");
  clearEnvCache();
  vi.mocked(memberships.listPortalAccounts).mockResolvedValue({ truncated: false, accounts: [] });
  vi.mocked(memberships.listPortalInvitations).mockResolvedValue({ truncated: false, invitations: [] });
  vi.mocked(memberships.loadPortalAccount).mockResolvedValue({} as never);
  const args = { request: new Request("http://localhost" + path + "?q=+lee+"), params: { accountId }, context: {} };
  for (const load of [loader, listLoader, invitationsLoader]) {
    const response = await load(args);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("X-Test-Auth")).toBe("refreshed");
    const body = await response.text();
    expect(JSON.parse(body).setupProblem).toContain("Set SUPABASE_ANON_KEY on");
    expect(body).not.toMatch(/private-service-key|auth\.example/);
  }
  expect(memberships.listPortalInvitations).toHaveBeenCalledExactlyOnceWith("lee");

  // With every setting present, the pages still open and name the database problem.
  vi.stubEnv("SUPABASE_ANON_KEY", "anon");
  clearEnvCache();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const load of [loader, listLoader, invitationsLoader]) {
    const { setupProblem } = await (await load(args)).json();
    expect(setupProblem).toContain("Missing a grant. Run npm run db:verify-permissions");
  }
  log.mockRestore();
  vi.unstubAllEnvs();
  clearEnvCache();
});

it.each([
  ["/admin/portal-access", "/admin/users/portal"],
  ["/admin/portal-access?q=north%20mill", "/admin/users/portal?q=north%20mill"],
  [`/admin/portal-access/${accountId}`, path],
  ["/admin/portal-access//other.test", "/admin/users/portal//other.test"],
])("redirects the old address %s", async (from, to) => {
  const moved = await movedLoader({ request: new Request("http://localhost" + from), params: {}, context: {} }).catch((e) => e);
  expect(moved.status).toBe(302);
  expect(moved.headers.get("Location")).toBe(to);
  expect(moved.headers.get("X-Test-Auth")).toBe("refreshed");
});

it.each(intents)("runs %o for an administrator from this site only", async (fields, write, args) => {
  as("Dev");
  expect((await post(fields, "https://other.test")).status).toBe(403);
  expect(write).not.toHaveBeenCalled();
  const response = await post(fields);
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Test-Auth")).toBe("refreshed");
  expect(write).toHaveBeenCalledExactlyOnceWith(staff, accountId, ...args);
});

it("rejects malformed targets and hides unexpected errors", async () => {
  expect((await post({ intent: "revoke", id: "1 or 1=1" })).status).toBe(404);
  expect((await post({ intent: "constructor" })).status).toBe(400);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(memberships.revokePortalMembership).mockRejectedValueOnce(new Error("private query"));
  const response = await post({ intent: "revoke", id: memberId });
  expect(response.status).toBe(500);
  expect((await response.text()) + JSON.stringify(log.mock.calls)).not.toContain("private");
  log.mockRestore();
});
