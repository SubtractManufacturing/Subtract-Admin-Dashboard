import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireTraffic: vi.fn(),
  getSession: vi.fn(),
  getUser: vi.fn(),
  clearAuthCookies: vi.fn(),
  signOut: vi.fn(),
  syncStaffUser: vi.fn(),
}));

vi.mock("./organizations/gate.server", () => ({ requireTraffic: mocks.requireTraffic }));
vi.mock("./supabase.server", () => ({
  createServerClient: () => ({
    supabase: {
      auth: { getSession: mocks.getSession, getUser: mocks.getUser, signOut: mocks.signOut },
    },
    headers: new Headers({ "x-test": "1" }),
    clearAuthCookies: mocks.clearAuthCookies,
  }),
}));
vi.mock("./users", () => ({ syncStaffUser: mocks.syncStaffUser }));

import { getOptionalAuth, requireStaff, requireStaffIdentity } from "./auth.server";

const request = new Request("http://localhost/quotes?tab=open");
const supabaseUser = {
  id: "u1",
  email: "a@example.com",
  user_metadata: { name: "Ada" },
  created_at: "2026-01-01T00:00:00Z",
  factors: [{ id: "f1", factor_type: "totp", status: "verified" }],
};

const token = (claims: object) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const signedIn = (claims: object) =>
  mocks.getSession.mockResolvedValue({
    data: { session: { access_token: token(claims) } },
    error: null,
  });

async function thrownBy(fn: () => Promise<unknown>): Promise<Response> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  throw new Error("expected a thrown Response");
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.signOut.mockResolvedValue({ error: null });
  signedIn({ aal: "aal2" });
});

describe("requireStaff", () => {
  it("blocks ordinary traffic behind the gate while retaining elevated cutover access", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: supabaseUser }, error: null });
    mocks.syncStaffUser.mockResolvedValue({ role: "Admin", status: "active", isArchived: false });
    mocks.requireTraffic.mockRejectedValue(new Response("Maintenance", {status:503}));
    expect((await thrownBy(() => requireStaff(request))).status).toBe(503);
    const review = new Request("http://localhost/cutover/review");
    expect((await requireStaff(review)).actor.role).toBe("Admin");
    mocks.syncStaffUser.mockResolvedValue({ role: "User", status: "active", isArchived: false });
    expect((await thrownBy(() => requireStaff(review))).status).toBe(403);
  });

  it("redirects to login, preserving the target, when there is no session", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
    const response = await thrownBy(() => requireStaff(request));
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/login?next=${encodeURIComponent("/quotes?tab=open")}`,
    );
    expect(mocks.syncStaffUser).not.toHaveBeenCalled();
    expect(response.headers.get("x-test")).toBe("1");
  });

  it("signs out and refuses a Supabase user with no staff record", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: supabaseUser }, error: null });
    mocks.syncStaffUser.mockResolvedValue(null);
    const response = await thrownBy(() => requireStaff(request));
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?error=/);
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
    expect(mocks.clearAuthCookies).toHaveBeenCalledOnce();
    expect(response.headers.get("x-test")).toBe("1");
  });

  it("signs out and refuses a disabled user", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: supabaseUser }, error: null });
    mocks.syncStaffUser.mockResolvedValue({
      role: "Admin",
      status: "disabled",
      isArchived: false,
    });
    const response = await thrownBy(() => requireStaff(request));
    expect(decodeURIComponent(response.headers.get("Location")!)).toContain(
      "Account disabled",
    );
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
    expect(mocks.clearAuthCookies).toHaveBeenCalledOnce();
    expect(response.headers.get("x-test")).toBe("1");
  });

  it("refuses an archived user", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: supabaseUser }, error: null });
    mocks.syncStaffUser.mockResolvedValue({
      role: "Admin",
      status: "active",
      isArchived: true,
    });
    const response = await thrownBy(() => requireStaff(request));
    expect(response.status).toBe(302);
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
    expect(mocks.clearAuthCookies).toHaveBeenCalledOnce();
  });

  it("returns the staff actor and legacy userDetails for an active user", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: supabaseUser }, error: null });
    mocks.syncStaffUser.mockResolvedValue({
      role: "Dev",
      status: "active",
      isArchived: false,
    });
    const result = await requireStaff(request);
    expect(result.actor).toEqual({
      kind: "staff",
      userId: "u1",
      email: "a@example.com",
      name: "Ada",
      role: "Dev",
    });
    expect(result.userDetails).toMatchObject({ id: "u1", role: "Dev", name: "Ada" });
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
});

describe("MFA", () => {
  const active = { role: "Dev", status: "active", isArchived: false };
  beforeEach(() => {
    mocks.getUser.mockResolvedValue({ data: { user: supabaseUser }, error: null });
    mocks.syncStaffUser.mockResolvedValue(active);
  });

  it.each([
    ["a password-only session", { aal: "aal1" }, supabaseUser],
    ["a token without the claim", {}, supabaseUser],
    ["a level this app does not know", { aal: "aal3" }, supabaseUser],
    ["a removed authenticator", { aal: "aal2" }, { ...supabaseUser, factors: undefined }],
    [
      "an authenticator that was never confirmed",
      { aal: "aal2" },
      { ...supabaseUser, factors: [{ id: "f1", factor_type: "totp", status: "unverified" }] },
    ],
  ])("sends %s to /mfa and keeps it signed in", async (_name, claims, user) => {
    signedIn(claims);
    mocks.getUser.mockResolvedValue({ data: { user }, error: null });
    const response = await thrownBy(() => requireStaff(request));
    expect(response.headers.get("Location")).toBe(
      `/mfa?next=${encodeURIComponent("/quotes?tab=open")}`,
    );
    expect(response.headers.get("x-test")).toBe("1");
    expect(mocks.requireTraffic).not.toHaveBeenCalled();
    expect(await getOptionalAuth(request)).toMatchObject({ user: null, userDetails: null });
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it("reads the claim from the exact token Supabase checked", async () => {
    await requireStaff(request);
    expect(mocks.getUser).toHaveBeenCalledExactlyOnceWith(token({ aal: "aal2" }));
  });

  it("ignores an aal2 claim in a token Supabase refuses", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: { status: 403 } });
    const response = await thrownBy(() => requireStaff(request));
    expect(response.headers.get("Location")).toMatch(/^\/login\?next=/);
  });

  it("refuses non-staff before MFA, so they never reach enrollment", async () => {
    signedIn({ aal: "aal1" });
    mocks.syncStaffUser.mockResolvedValue(null);
    for (const gate of [requireStaff, requireStaffIdentity]) {
      const response = await thrownBy(() => gate(request));
      expect(response.headers.get("Location")).toMatch(/^\/login\?error=/);
    }
  });

  it("fails closed without signing anyone out while Supabase is down", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: { status: 500 } });
    expect((await thrownBy(() => requireStaff(request))).status).toBe(503);
    expect((await thrownBy(() => getOptionalAuth(request))).status).toBe(503);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it("delivers the refreshed session with a refusal", async () => {
    mocks.requireTraffic.mockRejectedValue(new Response("Maintenance", { status: 503 }));
    const response = await thrownBy(() => requireStaff(request));
    expect(response.headers.get("x-test")).toBe("1");
  });
});

describe("getOptionalAuth", () => {
  it("signs out and returns no user for a disabled user", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: supabaseUser }, error: null });
    mocks.syncStaffUser.mockResolvedValue({
      role: "User",
      status: "disabled",
      isArchived: false,
    });
    const result = await getOptionalAuth(request);
    expect(result.user).toBeNull();
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
    expect(mocks.clearAuthCookies).toHaveBeenCalledOnce();
  });

  it("returns no user for an unprovisioned Supabase user", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: supabaseUser }, error: null });
    mocks.syncStaffUser.mockResolvedValue(null);
    const result = await getOptionalAuth(request);
    expect(result.user).toBeNull();
    expect(result.userDetails).toBeNull();
  });

  it("returns the user for active staff", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: supabaseUser }, error: null });
    mocks.syncStaffUser.mockResolvedValue({
      role: "User",
      status: "active",
      isArchived: false,
    });
    const result = await getOptionalAuth(request);
    expect(result.userDetails?.role).toBe("User");
  });
});
