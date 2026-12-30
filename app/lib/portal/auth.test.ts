import { createRequestHandler, type ServerBuild } from "@remix-run/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearEnvCache } from "~/lib/env.server";
import { portalLoginRateLimiter, recoveryRateLimiter } from "~/lib/rate-limiter";
import * as root from "~/root";
import * as accounts from "~/routes/portal.accounts";
import * as customer from "~/routes/portal.customer.$accountId";
import * as index from "~/routes/portal._index";
import * as invite from "~/routes/portal.invite";
import * as login from "~/routes/portal.login";
import * as logout from "~/routes/portal.logout";
import * as profile from "~/routes/portal.profile";
import * as recover from "~/routes/portal.recover";
import * as reset from "~/routes/portal.reset";
import { testUuid } from "~/test/ids";
import { requirePortalIdentity } from "./auth.server";
import { portalSetupProblem } from "./supabase.server";

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  list: vi.fn(),
  getInvite: vi.fn(),
  accept: vi.fn(),
  send: vi.fn(),
  pwned: vi.fn(),
}));
vi.mock("~/lib/audit-log", () => ({ createLoginAuditLog: mocks.audit }));
vi.mock("~/lib/organizations/gate.server", () => ({ requireTraffic: async () => {} }));
vi.mock("./memberships.server", () => ({
  listPortalMemberships: mocks.list,
  getPortalInvite: mocks.getInvite,
  acceptPortalInvite: mocks.accept,
}));
vi.mock("./permissions.server", () => ({ verifyPortalPermissions: async () => [] }));
vi.mock("./email.server", () => ({ sendPortalEmail: mocks.send }));
vi.mock("~/lib/password-security.server", () => ({ checkPasswordAgainstHibp: mocks.pwned }));

const PORTAL = "https://portal.test";
const SHOP = { accountId: "shop-1", name: "North Mill", type: "vendor" };
const BUYER = { accountId: "buyer-1", name: "North Mill", type: "customer" };
const PASSWORD = "correct horse battery";
const LEE = testUuid(1);
const SAM = testUuid(2);

type User = { id: string; email: string; password: string; name?: string };
/** In-memory Supabase Auth behind the real client. */
const auth = {
  users: [] as User[],
  sessions: new Map<string, string>(),
  recovery: new Map<string, string>(),
  calls: [] as string[],
  down: false,
  serial: 0,
};

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Supabase-Api-Version": "2024-01-01" },
  });
}
const refuse = (status: number, code: string) => reply(status, { code, message: code });
const show = ({ id, email, name }: User) => ({
  id,
  email,
  email_confirmed_at: "2026-01-01T00:00:00Z",
  user_metadata: { name },
});
function open(user: User) {
  const token = `header.session${++auth.serial}.signature`;
  auth.sessions.set(token, user.id);
  return reply(200, {
    access_token: token,
    refresh_token: "refresh" + auth.serial,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: show(user),
  });
}

async function supabase(input: string | URL | Request, init: RequestInit = {}) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://portal-auth.test") throw new Error("Unexpected request to " + url);
  const route = `${init.method ?? "GET"} ${url.pathname.replace("/auth/v1", "")}`;
  auth.calls.push(route);
  if (auth.down) return refuse(500, "unexpected_failure");
  const headers = new Headers(init.headers);
  const bearer = headers.get("Authorization")?.replace("Bearer ", "") ?? "";
  const body = init.body ? JSON.parse(String(init.body)) : {};
  const admin = route.includes("/admin/");
  if (admin && bearer !== "portal-service") return refuse(403, "not_admin");

  if (route === "POST /token") {
    const user = auth.users.find((u) => u.email === body.email && u.password === body.password);
    return user ? open(user) : refuse(400, "invalid_credentials");
  }
  if (route === "GET /user") {
    const user = auth.users.find((u) => u.id === auth.sessions.get(bearer));
    return user ? reply(200, show(user)) : refuse(403, "session_not_found");
  }
  if (route === "POST /logout") {
    const id = auth.sessions.get(bearer);
    auth.sessions.delete(bearer);
    if (url.searchParams.get("scope") === "global")
      for (const [token, owner] of auth.sessions) if (owner === id) auth.sessions.delete(token);
    return new Response(null, { status: 204 });
  }
  if (route === "POST /admin/users") {
    if (auth.users.some((u) => u.email === body.email)) return refuse(422, "email_exists");
    expect(body.email_confirm).toBe(true);
    const user = {
      id: testUuid(auth.users.length + 1),
      email: body.email,
      password: body.password,
      name: body.user_metadata.name,
    };
    auth.users.push(user);
    return reply(200, show(user));
  }
  if (route === "POST /admin/generate_link") {
    const user = auth.users.find((u) => u.email === body.email);
    if (!user) return refuse(404, "user_not_found");
    const token = "recovery" + ++auth.serial;
    auth.recovery.set(token, user.id);
    return reply(200, { ...show(user), hashed_token: token, verification_type: "recovery" });
  }
  if (route === "POST /verify") {
    const user = auth.users.find((u) => u.id === auth.recovery.get(body.token_hash));
    if (!user || body.type !== "recovery") return refuse(403, "otp_expired");
    auth.recovery.delete(body.token_hash);
    return open(user);
  }
  if (route.startsWith("PUT /admin/users/")) {
    const user = auth.users.find((u) => route.endsWith("/" + u.id))!;
    if (body.password) user.password = body.password;
    if (body.user_metadata) user.name = body.user_metadata.name;
    return reply(200, show(user));
  }
  throw new Error("Unhandled " + route);
}

// Drive the real Remix handler so redirects, cookies and thrown responses behave
// as they do in production.
const pages = {
  "portal._index": ["portal", index],
  "portal.login": ["portal/login", login],
  "portal.logout": ["portal/logout", logout],
  "portal.recover": ["portal/recover", recover],
  "portal.reset": ["portal/reset", reset],
  "portal.invite": ["portal/invite", invite],
  "portal.accounts": ["portal/accounts", accounts],
  "portal.profile": ["portal/profile", profile],
  "portal.customer": ["portal/customer/:accountId", customer],
  gate: [
    "v/:accountId/board",
    {
      loader: async ({ request }: { request: Request }) => {
        const { userId, email, name, headers } = await requirePortalIdentity(request);
        return Response.json({ userId, email, name }, { headers });
      },
    },
  ],
} as const;
const handler = createRequestHandler(
  {
    entry: {
      module: {
        default: (
          _request: Request,
          status: number,
          headers: Headers,
          context: { staticHandlerContext: { loaderData: unknown; actionData: unknown } },
        ): Response => {
          const { loaderData, actionData } = context.staticHandlerContext;
          headers.set("Content-Type", "application/json");
          return new Response(JSON.stringify({ loaderData, actionData }), { status, headers });
        },
      },
    },
    routes: {
      root: { id: "root", path: "", module: root },
      ...Object.fromEntries(
        Object.entries(pages).map(([id, [path, module]]) => [
          id,
          { id, path, parentId: "root", module: { default: (): null => null, ...module } },
        ]),
      ),
    },
    assets: { routes: {}, entry: { module: "", imports: [] }, url: "", version: "" },
    future: {},
    publicPath: "/",
    assetsBuildDirectory: "",
    isSpaMode: false,
  } as unknown as ServerBuild,
  "test",
);

/** Every URL the server saw. A usable token in one would reach the request log. */
const urls: string[] = [];

/** A browser profile with its own cookie jar. */
function browser() {
  const jar = new Map<string, string>();
  async function send(path: string, form?: Record<string, string>, extra: HeadersInit = {}) {
    const headers = new Headers({ Host: "portal.test", ...(form && { Origin: PORTAL }) });
    new Headers(extra).forEach((value, key) => headers.set(key, value));
    urls.push(path);
    if (jar.size) headers.set("Cookie", [...jar].map((pair) => pair.join("=")).join("; "));
    const response = await handler(
      new Request("http://portal.test" + path, {
        method: form ? "POST" : "GET",
        headers,
        body: form && new URLSearchParams(form),
      }),
    );
    urls.push(response.headers.get("Location") ?? "");
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const name = pair.slice(0, pair.indexOf("="));
      if (/max-age=0/i.test(cookie)) jar.delete(name);
      else jar.set(name, pair.slice(name.length + 1));
    }
    return response;
  }
  return { jar, send };
}
const target = (response: Response) => response.headers.get("Location");
const signIn = (who: ReturnType<typeof browser>, email = "lee@mill.test", password = PASSWORD) =>
  who.send("/portal/login", { email, password });

beforeEach(() => {
  urls.length = 0;
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  for (const [name, value] of Object.entries({
    PORTAL_ORIGIN: PORTAL,
    PUBLIC_APP_URL: "https://admin.test",
    PORTAL_SUPABASE_URL: "https://portal-auth.test",
    PORTAL_SUPABASE_ANON_KEY: "portal-anon",
    PORTAL_SUPABASE_SERVICE_ROLE_KEY: "portal-service",
    SUPABASE_URL: "https://staff-auth.test",
    SUPABASE_ANON_KEY: "staff-anon",
    SUPABASE_SERVICE_ROLE_KEY: "staff-service",
  }))
    vi.stubEnv(name, value);
  clearEnvCache();
  vi.stubGlobal("fetch", vi.fn(supabase));
  vi.spyOn(console, "error").mockImplementation(() => {});
  Object.assign(auth, {
    users: [{ id: LEE, email: "lee@mill.test", password: PASSWORD, name: "Lee" }],
    sessions: new Map(),
    recovery: new Map(),
    calls: [],
    down: false,
  });
  mocks.list.mockResolvedValue([SHOP]);
  mocks.pwned.mockResolvedValue({ checked: true, isPwned: false, pwnedCount: 0 });
  for (const key of ["lee@mill.test", "sam@mill.test", "nobody@mill.test"]) {
    portalLoginRateLimiter.reset("unknown:" + key);
    recoveryRateLimiter.reset("email:" + key);
  }
  recoveryRateLimiter.reset("address:unknown");
});

afterEach(() => {
  expect(urls.join(" ")).not.toMatch(/token|invite-1|recovery\d/);
});

describe("sign-in", () => {
  it("opens the only account with a host-locked session and a portal audit entry", async () => {
    const lee = browser();
    const response = await lee.send(
      "/portal/login",
      { email: " Lee@Mill.test ", password: PASSWORD },
      { "X-Forwarded-For": "203.0.113.9, 198.51.100.7", "User-Agent": "Test" },
    );
    expect(target(response)).toBe("/portal/accounts");
    expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
    const cookies = response.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) {
      expect(cookie).toMatch(/^__Host-subtract-portal/);
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/Secure/);
      expect(cookie).toMatch(/SameSite=Lax/);
      expect(cookie).not.toMatch(/Domain=/i);
    }
    // The client-supplied first address must not reach the audit trail.
    expect(mocks.audit.mock.calls).toEqual([
      [
        {
          source: "portal",
          email: "lee@mill.test",
          userId: LEE,
          ipAddress: "198.51.100.7",
          userAgent: "Test",
          success: true,
          failureReason: undefined,
        },
      ],
    ]);
    expect(target(await lee.send("/portal/accounts"))).toBe("/v/shop-1/board");
    const { loaderData } = await (await lee.send("/v/shop-1/board")).json();
    expect(loaderData.gate).toEqual({ userId: LEE, email: "lee@mill.test", name: "Lee" });
  });

  it("returns to an allowed page only", async () => {
    const lee = browser();
    const go = (next: string) =>
      lee.send("/portal/login", { email: "lee@mill.test", password: PASSWORD, next });
    expect(target(await go("/v/shop-1/jobs/25Z1"))).toBe("/v/shop-1/jobs/25Z1");
    lee.jar.clear();
    expect(target(await go("https://evil.test/v/"))).toBe("/portal/accounts");
  });

  it("gives the same answer for a wrong password and an unknown address", async () => {
    const wrong = await signIn(browser(), "lee@mill.test", "wrong password");
    const unknown = await signIn(browser(), "nobody@mill.test");
    expect([wrong.status, unknown.status]).toEqual([400, 400]);
    expect(await wrong.json()).toEqual(await unknown.json());
    expect(mocks.audit.mock.calls.map(([entry]) => entry.failureReason)).toEqual([
      "invalid_credentials",
      "invalid_credentials",
    ]);
  });

  it("refuses valid credentials without a membership and leaves no session", async () => {
    mocks.list.mockResolvedValue([]);
    const lee = browser();
    const response = await signIn(lee);
    expect(response.status).toBe(400);
    expect(lee.jar.size).toBe(0);
    expect(auth.sessions.size).toBe(0);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, failureReason: "no_active_membership" }),
    );
  });

  it("stops checking passwords after ten failures", async () => {
    for (let i = 0; i < 10; i++) await signIn(browser(), "lee@mill.test", "wrong " + i);
    auth.calls.length = 0;
    expect((await signIn(browser())).status).toBe(400);
    expect(auth.calls).toEqual([]);
    expect(mocks.audit.mock.lastCall![0].failureReason).toBe("rate_limited");
  });

  it("rejects a form from another site before reaching Supabase", async () => {
    const form = { email: "lee@mill.test", password: PASSWORD };
    const evil = { Origin: "https://evil.test" };
    // Remix refuses the document request. Data requests reach our own check.
    expect((await browser().send("/portal/login", form, evil)).status).toBe(500);
    const data = await browser().send("/portal/login?_data=portal.login", form, evil);
    expect(data.status).toBe(403);
    expect(auth.calls).toEqual([]);
  });
});

describe("sessions", () => {
  it("ends every session on the first request after the last membership is revoked", async () => {
    const [desk, phone] = [browser(), browser()];
    await signIn(desk);
    await signIn(phone);
    mocks.list.mockResolvedValue([]);
    expect(target(await desk.send("/v/shop-1/board"))).toBe("/portal/login?ended=1");
    expect(desk.jar.size).toBe(0);
    expect(auth.sessions.size).toBe(0);
    mocks.list.mockResolvedValue([SHOP]);
    expect(target(await phone.send("/v/shop-1/board"))).toMatch(/^\/portal\/login\?next=/);
  });

  it("does not treat a staff session as a portal session", async () => {
    const visitor = browser();
    visitor.jar.set("sb-staff-auth-auth-token", "staff-session");
    expect(target(await visitor.send("/portal/accounts"))).toBe(
      "/portal/login?next=" + encodeURIComponent("/portal/accounts"),
    );
    expect(auth.calls).toEqual([]);
    expect(visitor.jar.has("sb-staff-auth-auth-token")).toBe(true);
  });

  it("keeps the session when Supabase is unavailable", async () => {
    const lee = browser();
    await signIn(lee);
    auth.down = true;
    expect((await lee.send("/portal/profile")).status).toBe(503);
    auth.down = false;
    expect((await lee.send("/portal/profile")).status).toBe(200);
  });

  it("signs out this browser only, by POST from the portal", async () => {
    const [desk, phone] = [browser(), browser()];
    await signIn(desk);
    await signIn(phone);
    expect(target(await desk.send("/portal/logout"))).toBe("/portal");
    const forged = await desk.send("/portal/logout?_data=portal.logout", {}, { Origin: "https://evil.test" });
    expect(forged.status).toBe(403);
    expect(desk.jar.size).toBeGreaterThan(0);
    const response = await desk.send("/portal/logout", {});
    expect([response.status, target(response)]).toEqual([303, "/portal/login"]);
    expect(response.headers.get("Clear-Site-Data")).toBe('"cache"');
    expect(desk.jar.size).toBe(0);
    expect((await phone.send("/portal/profile")).status).toBe(200);
  });

  it("clears the cookies even when Supabase cannot end the session", async () => {
    const lee = browser();
    await signIn(lee);
    auth.down = true;
    await lee.send("/portal/logout", {});
    expect(lee.jar.size).toBe(0);
  });
});

describe("accounts", () => {
  it("lists several memberships and opens only the ones held", async () => {
    mocks.list.mockResolvedValue([SHOP, BUYER]);
    const lee = browser();
    await signIn(lee);
    const { loaderData } = await (await lee.send("/portal/accounts")).json();
    expect(loaderData["portal.accounts"].map((row: { href: string }) => row.href)).toEqual([
      "/v/shop-1/board",
      "/portal/customer/buyer-1",
    ]);
    const page = await (await lee.send("/portal/customer/buyer-1")).json();
    expect(page.loaderData["portal.customer"]).toEqual({ name: "North Mill" });
    for (const id of ["shop-1", "buyer-2"])
      expect((await lee.send("/portal/customer/" + id)).status).toBe(404);
  });
});

describe("invitations", () => {
  const open = { ...SHOP, email: "sam@mill.test" };
  const form = { intent: "create", name: "Sam", password: PASSWORD, confirmation: PASSWORD };
  const openLink = (who: ReturnType<typeof browser>, token = "invite-1") =>
    who.send("/portal/invite", { intent: "open", token });
  /** What one tab displays, including the fingerprint its form will send. */
  const view = async (who: ReturnType<typeof browser>) => {
    const { loaderData } = await (await who.send("/portal/invite")).json();
    return loaderData["portal.invite"];
  };
  /** Load the page, then submit the form it shows. */
  const submit = async (who: ReturnType<typeof browser>, fields: Record<string, string>) => {
    const invitation = (await view(who)).invite?.fingerprint ?? "";
    return who.send("/portal/invite", { ...fields, invitation });
  };
  beforeEach(() => {
    mocks.getInvite.mockImplementation(async (token) => (token === "invite-1" ? open : null));
    mocks.accept.mockResolvedValue(SHOP);
  });

  it("keeps the opened invitation in a hidden cookie without using it", async () => {
    const sam = browser();
    const response = await openLink(sam);
    expect([response.status, target(response)]).toEqual([303, "/portal/invite"]);
    const cookie = response.headers.getSetCookie().find((value) => value.includes("invite-1"));
    expect(cookie).toMatch(/^__Host-subtract-invite=invite-1;/);
    expect(cookie).toMatch(/Max-Age=3600.*HttpOnly.*Secure.*SameSite=Lax/);
    const page = await (await sam.send("/portal/invite")).text();
    expect(page).toContain("North Mill");
    expect(page).not.toContain("invite-1");
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("does not reveal an unusable invitation or accept one from another site", async () => {
    const sam = browser();
    await openLink(sam, "other");
    const { loaderData } = await (await sam.send("/portal/invite")).json();
    expect(loaderData["portal.invite"]).toMatchObject({ invite: null });
    expect(loaderData["portal.invite"].unusable).toMatch(/no longer valid/);
    const forged = await browser().send(
      "/portal/invite?_data=portal.invite",
      { intent: "open", token: "x" },
      { Origin: "https://evil.test" },
    );
    expect(forged.status).toBe(403);
  });

  it("creates verified credentials with the admin API, then signs in", async () => {
    const sam = browser();
    await openLink(sam);
    const response = await submit(sam, form);
    expect(target(response)).toBe("/v/shop-1/board");
    expect(mocks.accept).toHaveBeenCalledWith("invite-1", { userId: SAM, email: "sam@mill.test" });
    expect(auth.calls).not.toContain("POST /signup");
    expect([...sam.jar.keys()].join()).not.toContain("subtract-invite");
    expect((await sam.send("/portal/profile")).status).toBe(200);
  });

  it("creates nobody without an open invitation or an acceptable password", async () => {
    await browser().send("/portal/invite", form);
    const sam = browser();
    await openLink(sam, "other");
    await submit(sam, form);
    await openLink(sam);
    await submit(sam, { ...form, confirmation: "different" });
    await submit(sam, { ...form, password: "short", confirmation: "short" });
    mocks.pwned.mockResolvedValue({ checked: true, isPwned: true, pwnedCount: 9 });
    await submit(sam, form);
    expect(auth.users).toHaveLength(1);
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("leaves no session when the invitation is canceled during setup", async () => {
    mocks.accept.mockRejectedValue(new Response(null, { status: 410 }));
    const sam = browser();
    await openLink(sam);
    expect((await submit(sam, form)).status).toBe(400);
    expect([...sam.jar.keys()].join()).not.toContain("subtract-portal");
  });

  it("never replaces an existing password and accepts after sign-in", async () => {
    mocks.getInvite.mockResolvedValue({ ...open, email: "lee@mill.test" });
    mocks.list.mockResolvedValue([]);
    const lee = browser();
    await openLink(lee);
    const other = { password: "another password", confirmation: "another password" };
    const refused = await submit(lee, { ...form, ...other });
    expect((await refused.json()).actionData["portal.invite"]).toMatchObject({ existing: true });
    expect(auth.users[0].password).toBe(PASSWORD);
    expect(mocks.accept).not.toHaveBeenCalled();

    // The invitation is all they can use, whatever page they asked for.
    expect(target(await signIn(lee))).toBe("/portal/invite");
    const accepted = await submit(lee, { intent: "accept" });
    expect(target(accepted)).toBe("/v/shop-1/board");
    expect(mocks.accept).toHaveBeenCalledWith("invite-1", { userId: LEE, email: "lee@mill.test" });
  });

  it("does not sign in someone holding an invitation for another address", async () => {
    mocks.list.mockResolvedValue([]);
    const lee = browser();
    await openLink(lee);
    const response = await signIn(lee);
    expect((await response.json()).actionData["portal.login"].error).toMatch(
      /open the link in that email again/,
    );
    expect([...lee.jar.keys()].join()).not.toContain("subtract-portal");
  });

  it("survives signing out as the wrong person", async () => {
    const lee = browser();
    await signIn(lee);
    await openLink(lee);
    const { loaderData } = await (await lee.send("/portal/invite")).json();
    expect(loaderData["portal.invite"]).toMatchObject({ signedInAs: "lee@mill.test", matches: false });
    expect((await submit(lee, form)).status).toBe(400);
    expect(target(await lee.send("/portal/logout", { next: "/portal/invite" }))).toBe("/portal/invite");
    expect(target(await submit(lee, form))).toBe("/v/shop-1/board");
  });

  describe("in several tabs of one browser", () => {
    const south = { accountId: "shop-2", name: "South Mill", type: "vendor", email: "kim@south.test" };
    beforeEach(() => {
      mocks.getInvite.mockImplementation(
        async (token) => ({ "invite-1": open, "invite-2": south })[token as string] ?? null,
      );
    });
    /** Runs the action alone, without the page load that redraws the result. */
    const refused = async (who: ReturnType<typeof browser>, fields: Record<string, string>) => {
      const response = await who.send("/portal/invite?_data=portal.invite", fields);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(/nothing was changed/);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(auth.calls).toEqual([]);
      expect(mocks.accept).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    };

    it("sets up nobody when the form shows a different person's invitation", async () => {
      const shared = browser();
      await openLink(shared, "invite-1");
      const first = await view(shared);
      await openLink(shared, "invite-2");
      const second = await view(shared);
      expect([first.invite.email, second.invite.email]).toEqual(["sam@mill.test", "kim@south.test"]);
      auth.calls.length = 0;

      await refused(shared, { ...form, invitation: first.invite.fingerprint });
      expect(auth.users).toHaveLength(1);

      // The tab showing the current invitation still works.
      await shared.send("/portal/invite", { ...form, invitation: second.invite.fingerprint });
      expect(auth.users.map((user) => user.email)).toEqual(["lee@mill.test", "kim@south.test"]);
      expect(mocks.accept).toHaveBeenCalledWith("invite-2", { userId: SAM, email: "kim@south.test" });
    });

    it("accepts nothing when the same person sees a different account", async () => {
      const mine = (invite: typeof south | typeof open) => ({ ...invite, email: "lee@mill.test" });
      mocks.getInvite.mockImplementation(async (token) =>
        mine(token === "invite-1" ? (open as typeof south) : south),
      );
      const lee = browser();
      await signIn(lee);
      await openLink(lee, "invite-1");
      const first = await view(lee);
      await openLink(lee, "invite-2");
      auth.calls.length = 0;
      mocks.audit.mockClear();
      const accept = { intent: "accept", invitation: first.invite.fingerprint };
      await refused(lee, accept);

      // Opening the first link again makes that tab current.
      await openLink(lee, "invite-1");
      expect(target(await lee.send("/portal/invite", accept))).toBe("/v/shop-1/board");
      expect(mocks.accept).toHaveBeenCalledExactlyOnceWith("invite-1", {
        userId: LEE,
        email: "lee@mill.test",
      });
    });

    it("allows two tabs showing the same invitation", async () => {
      const sam = browser();
      await openLink(sam);
      const first = await view(sam);
      await openLink(sam);
      expect((await view(sam)).invite.fingerprint).toBe(first.invite.fingerprint);
      const invitation = first.invite.fingerprint;
      expect(target(await sam.send("/portal/invite", { ...form, invitation }))).toBe("/v/shop-1/board");
    });

    it("refuses a missing fingerprint, a cleared cookie and the raw token", async () => {
      const sam = browser();
      await openLink(sam);
      const { invite } = await view(sam);
      expect(invite.fingerprint).toMatch(/^[\w-]{43}$/);
      auth.calls.length = 0;
      for (const intent of ["create", "accept"]) {
        await refused(sam, { ...form, intent });
        await refused(sam, { ...form, intent, invitation: "invite-1" });
        await refused(browser(), { ...form, intent, invitation: invite.fingerprint });
      }
      expect(auth.users).toHaveLength(1);
    });
  });
});

describe("recovery", () => {
  const link = async () => {
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalled());
    const url = /\((https:[^)]+)\)/.exec(mocks.send.mock.lastCall![0].body)![1];
    return new URL(url);
  };

  it("changes the password once, ends old sessions and signs nobody in", async () => {
    const [lee, other] = [browser(), browser()];
    await signIn(other);
    await lee.send("/portal/recover", { email: "lee@mill.test" });
    const url = await link();
    expect(url.origin + url.pathname).toBe(PORTAL + "/portal/reset");
    expect(url.search).toBe("");
    const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
    expect((await lee.send(url.pathname)).status).toBe(200);
    expect(auth.recovery.has(token)).toBe(true);

    const change = { token, password: "a whole new secret", confirmation: "a whole new secret" };
    const done = await lee.send("/portal/reset", change);
    expect(target(done)).toBe("/portal/login?reset=1");
    expect(lee.jar.size).toBe(0);
    expect(auth.sessions.size).toBe(0);
    expect((await signIn(browser())).status).toBe(400);
    expect(target(await signIn(browser(), "lee@mill.test", "a whole new secret"))).toBe(
      "/portal/accounts",
    );
    auth.calls.length = 0;
    const again = await lee.send(url.pathname, change);
    expect(again.status).toBe(400);
    expect(auth.calls).toEqual(["POST /verify"]);
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("does not restore a revoked membership", async () => {
    mocks.list.mockResolvedValue([]);
    await browser().send("/portal/recover", { email: "lee@mill.test" });
    const token = new URLSearchParams((await link()).hash.slice(1)).get("token")!;
    await browser().send("/portal/reset", {
      token,
      password: "a whole new secret",
      confirmation: "a whole new secret",
    });
    const lee = browser();
    expect((await signIn(lee, "lee@mill.test", "a whole new secret")).status).toBe(400);
    expect(lee.jar.size).toBe(0);
  });

  it("answers identically for unknown addresses and failures, without logging the link", async () => {
    const known = await browser().send("/portal/recover", { email: "lee@mill.test" });
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    const unknown = await browser().send("/portal/recover", { email: "nobody@mill.test" });
    mocks.send.mockRejectedValue(new Error("private https://portal.test/portal/reset?token=x"));
    const failed = await browser().send("/portal/recover", { email: "lee@mill.test" });
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
    const bodies = await Promise.all([known, unknown, failed].map((r) => r.text()));
    expect(new Set(bodies).size).toBe(1);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["Could not send a portal recovery email"],
    ]);
  });
});

it("refuses to run against the staff Supabase project", async () => {
  for (const [name, value] of [
    ["PORTAL_SUPABASE_URL", "https://staff-auth.test/"],
    ["PORTAL_SUPABASE_ANON_KEY", "staff-anon"],
    ["PORTAL_SUPABASE_SERVICE_ROLE_KEY", "staff-service"],
  ]) {
    vi.stubEnv(name, value);
    clearEnvCache();
    expect((await signIn(browser())).status).toBe(500);
    vi.stubEnv(name, { PORTAL_SUPABASE_URL: "https://portal-auth.test", PORTAL_SUPABASE_ANON_KEY: "portal-anon", PORTAL_SUPABASE_SERVICE_ROLE_KEY: "portal-service" }[name]!);
  }
  expect(auth.calls).toEqual([]);
});

it.each<[Record<string, string | undefined>, string | null]>([
  [{}, null],
  [{ PORTAL_ORIGIN: undefined }, "turned off. Set PORTAL_ORIGIN on"],
  [{ PORTAL_ORIGIN: " ", PORTAL_SUPABASE_ANON_KEY: "" }, "turned off. Set PORTAL_ORIGIN, PORTAL_SUPABASE_ANON_KEY on"],
  [{ PORTAL_SUPABASE_SERVICE_ROLE_KEY: "" }, "not configured. Set PORTAL_SUPABASE_SERVICE_ROLE_KEY on"],
  [{ PORTAL_SUPABASE_ANON_KEY_FILE: "/private/missing-file" }, "Set PORTAL_SUPABASE_ANON_KEY on"],
  [{ PORTAL_ORIGIN: "https://admin.test" }, "different hostnames"],
  [{ PORTAL_SUPABASE_URL: "private-project" }, "different Supabase project"],
  [{ PORTAL_SUPABASE_SERVICE_ROLE_KEY: "staff-service" }, "different Supabase project"],
])("explains setup %o without revealing a value", (changes, expected) => {
  for (const [name, value] of Object.entries(changes)) vi.stubEnv(name, value);
  clearEnvCache();
  const problem = portalSetupProblem();
  if (expected === null) return expect(problem).toBeNull();
  expect(problem).toContain(expected);
  expect(problem).not.toMatch(/private|\.test|portal-anon|portal-service|staff-/);
});

it("saves a display name for the signed-in person only", async () => {
  const lee = browser();
  await signIn(lee);
  expect((await lee.send("/portal/profile", { intent: "name", name: " Lee Park " })).status).toBe(200);
  expect(auth.users[0].name).toBe("Lee Park");
  expect(target(await browser().send("/portal/profile", { intent: "name", name: "X" }))).toBe(
    "/portal/login",
  );
});
