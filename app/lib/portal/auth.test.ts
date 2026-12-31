import { createRequestHandler, installGlobals, type ServerBuild } from "@remix-run/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearEnvCache } from "~/lib/env.server";
import { portalAddressRateLimiter, portalLoginRateLimiter, recoveryRateLimiter, staffMfaRateLimiter } from "~/lib/rate-limiter";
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
  hasInvite: vi.fn(),
  staff: vi.fn(),
  ready: vi.fn(),
  accept: vi.fn(),
  send: vi.fn(),
  pwned: vi.fn(),
}));
vi.mock("~/lib/audit-log", () => ({ createLoginAuditLog: mocks.audit }));
vi.mock("~/lib/organizations/gate.server", () => ({ requireTraffic: async () => {} }));
vi.mock("./memberships.server", () => ({
  listPortalMemberships: mocks.list,
  getPortalInvite: mocks.getInvite,
  hasPortalInvite: mocks.hasInvite,
  acceptPortalInvite: mocks.accept,
}));
vi.mock("./permissions.server", () => ({ verifyPortalPermissions: async () => [] }));
vi.mock("./staff.server", () => ({ findStaffSignIn: mocks.staff }));
vi.mock("./email.server", () => ({ sendPortalEmail: mocks.send, assertPortalEmailReady: mocks.ready }));
vi.mock("~/lib/password-security.server", () => ({ checkPasswordAgainstHibp: mocks.pwned }));

const PORTAL = "https://portal.test";
const SHOP = { accountId: "shop-1", name: "North Mill", type: "vendor" };
const BUYER = { accountId: "buyer-1", name: "North Mill", type: "customer" };
const PASSWORD = "correct horse battery";
const LEE = testUuid(1);
const SAM = testUuid(2);

type User = { id: string; email: string; password: string; name?: string; totp?: string };
/** In-memory Supabase Auth behind the real client. */
const auth = {
  users: [] as User[],
  sessions: new Map<string, string>(),
  /** Sessions that passed an authenticator check. */
  aal2: new Set<string>(),
  recovery: new Map<string, string>(),
  calls: [] as string[],
  down: false,
  limited: false,
  serial: 0,
};

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Supabase-Api-Version": "2024-01-01" },
  });
}
const refuse = (status: number, code: string) => reply(status, { code, message: code });
const show = ({ id, email, name, totp }: User) => ({
  id,
  email,
  email_confirmed_at: "2026-01-01T00:00:00Z",
  user_metadata: { name },
  factors: totp ? [{ id: "factor-1", factor_type: "totp", status: "verified" }] : undefined,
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
  if (url.origin !== "https://auth.test") throw new Error("Unexpected request to " + url);
  const route = `${init.method ?? "GET"} ${url.pathname.replace("/auth/v1", "")}`;
  auth.calls.push(route);
  if (auth.down) return refuse(500, "unexpected_failure");
  if (auth.limited) return refuse(429, "over_request_rate_limit");
  const headers = new Headers(init.headers);
  const bearer = headers.get("Authorization")?.replace("Bearer ", "") ?? "";
  const body = init.body ? JSON.parse(String(init.body)) : {};
  const admin = route.includes("/admin/");
  if (admin && bearer !== "service") return refuse(403, "not_admin");

  if (route === "POST /token") {
    const user = auth.users.find((u) => u.email === body.email && u.password === body.password);
    return user ? open(user) : refuse(400, "invalid_credentials");
  }
  if (route === "GET /user") {
    const user = auth.users.find((u) => u.id === auth.sessions.get(bearer));
    return user ? reply(200, show(user)) : refuse(403, "session_not_found");
  }
  if (route === "PUT /user") {
    const user = auth.users.find((u) => u.id === auth.sessions.get(bearer));
    if (!user) return refuse(403, "session_not_found");
    // As Supabase does, and unlike its admin API.
    if (user.totp && !auth.aal2.has(bearer)) return refuse(401, "insufficient_aal");
    if (user.password === body.password) return refuse(422, "same_password");
    user.password = body.password;
    return reply(200, show(user));
  }
  if (route === "POST /factors/factor-1/challenge") return reply(200, { id: "challenge-1" });
  if (route === "POST /factors/factor-1/verify") {
    const user = auth.users.find((u) => u.id === auth.sessions.get(bearer));
    if (!user?.totp || body.code !== user.totp) return refuse(422, "mfa_verification_failed");
    const response = open(user);
    auth.aal2.add([...auth.sessions.keys()].at(-1)!);
    return response;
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
    if (body.password) throw new Error("The admin API would skip the authenticator check");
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

/** Works with remix-serve's Headers too, which has no getSetCookie. */
const setCookies = (headers: Headers) =>
  [...headers].filter(([name]) => name.toLowerCase() === "set-cookie").map(([, value]) => value);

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
    for (const cookie of setCookies(response.headers)) {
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
    SUPABASE_URL: "https://auth.test",
    SUPABASE_ANON_KEY: "anon",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    PORTAL_SUPABASE_URL: "",
    PORTAL_SUPABASE_ANON_KEY: "",
    PORTAL_SUPABASE_SERVICE_ROLE_KEY: "",
    PORTAL_DEV_MAILBOX_URL: "",
    PORTAL_DEV_SUPABASE_PROJECT_REF: "",
  }))
    vi.stubEnv(name, value);
  clearEnvCache();
  vi.stubGlobal("fetch", vi.fn(supabase));
  vi.spyOn(console, "error").mockImplementation(() => {});
  Object.assign(auth, {
    users: [{ id: LEE, email: "lee@mill.test", password: PASSWORD, name: "Lee" }],
    sessions: new Map(),
    aal2: new Set(),
    recovery: new Map(),
    calls: [],
    down: false,
    limited: false,
  });
  mocks.list.mockResolvedValue([SHOP]);
  mocks.hasInvite.mockResolvedValue(false);
  mocks.staff.mockResolvedValue(null);
  staffMfaRateLimiter.reset(LEE);
  for (const address of ["unknown", "198.51.100.7", "198.51.100.8"])
    portalAddressRateLimiter.reset(address);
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

  it("refuses valid credentials without a membership and ends only that session", async () => {
    mocks.list.mockResolvedValue([]);
    const lee = browser();
    auth.sessions.set("staff-site-session", LEE);
    const response = await signIn(lee);
    expect(response.status).toBe(400);
    expect(lee.jar.size).toBe(0);
    expect([...auth.sessions.keys()]).toEqual(["staff-site-session"]);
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

  it("caps one address across many emails, without affecting another address", async () => {
    // Only the last entry is ours. A client cannot get a fresh limit by adding others.
    const from = (address: string, email: string, spoofed: string) =>
      browser().send(
        "/portal/login",
        { email, password: PASSWORD },
        { "X-Forwarded-For": `${spoofed}, ${address}` },
      );
    for (let i = 0; i < 100; i++)
      await from("198.51.100.7", `guess${i}@mill.test`, `203.0.113.${i}`);
    expect(auth.calls).toHaveLength(100);

    auth.calls.length = 0;
    const refused = await from("198.51.100.7", "lee@mill.test", "203.0.113.200");
    expect((await refused.json()).actionData["portal.login"].error).toMatch(/Too many/);
    expect(auth.calls).toEqual([]);
    expect(mocks.audit.mock.lastCall![0]).toMatchObject({
      ipAddress: "198.51.100.7",
      failureReason: "rate_limited",
    });
    expect(target(await from("198.51.100.8", "lee@mill.test", "198.51.100.7"))).toBe(
      "/portal/accounts",
    );
  });

  it("lets a whole shop behind one address sign in", async () => {
    auth.users = Array.from({ length: 40 }, (_, i) => ({
      id: testUuid(i + 1),
      email: `person${i}@mill.test`,
      password: PASSWORD,
    }));
    for (const { email } of auth.users) {
      expect((await signIn(browser(), email, "a typo")).status).toBe(400);
      expect(target(await signIn(browser(), email))).toBe("/portal/accounts");
    }
  });

  it("reports a Supabase rate limit as an outage, not a wrong password", async () => {
    auth.limited = true;
    const { actionData } = await (await signIn(browser())).json();
    expect(actionData["portal.login"].error).toMatch(/temporarily unavailable/);
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ success: false, failureReason: "auth_unavailable" }),
    );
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
  it("refuses every browser once the last membership is revoked, without touching staff sessions", async () => {
    const [desk, phone] = [browser(), browser()];
    await signIn(desk);
    await signIn(phone);
    auth.sessions.set("staff-site-session", LEE);
    mocks.list.mockResolvedValue([]);
    for (const device of [desk, phone]) {
      expect(target(await device.send("/v/shop-1/board"))).toBe("/portal/login?ended=1");
      expect(device.jar.size).toBe(0);
    }
    expect([...auth.sessions.keys()]).toEqual(["staff-site-session"]);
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

  it("makes someone finish a staff invitation before anything in the portal", async () => {
    mocks.staff.mockResolvedValue({ userId: LEE, state: "unfinished" });
    mocks.getInvite.mockResolvedValue({ ...open, email: "lee@mill.test" });
    mocks.list.mockResolvedValue([]);
    const lee = browser();
    await openLink(lee);
    expect((await view(lee)).blocked).toMatch(/staff invitation that is not finished/);
    auth.calls.length = 0;
    const create = await submit(lee, form);
    expect((await create.json()).actionData["portal.invite"].error).toMatch(/staff invitation/);
    expect(auth.calls).toEqual([]);

    // Even with a password, however they got one.
    const refused = await signIn(lee);
    expect((await refused.json()).actionData["portal.login"].error).toMatch(/staff invitation/);
    expect([...lee.jar.keys()].join()).not.toContain("subtract-portal");
    expect(auth.sessions.size).toBe(0);

    mocks.staff.mockResolvedValue(null);
    await signIn(lee);
    mocks.staff.mockResolvedValue({ userId: LEE, state: "unfinished" });
    expect((await submit(lee, { intent: "accept" })).status).toBe(400);
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("lets staff accept with the password they already have", async () => {
    mocks.staff.mockResolvedValue({ userId: LEE, state: "active" });
    mocks.getInvite.mockResolvedValue({ ...open, email: "lee@mill.test" });
    mocks.list.mockResolvedValue([]);
    const lee = browser();
    await openLink(lee);
    const refused = await submit(lee, form);
    expect((await refused.json()).actionData["portal.invite"]).toMatchObject({
      existing: true,
      error: expect.stringContaining("already has a Subtract sign-in"),
    });
    expect(target(await signIn(lee))).toBe("/portal/invite");
    expect(target(await submit(lee, { intent: "accept" }))).toBe("/v/shop-1/board");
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
    expect(auth.calls.join()).not.toContain("/admin/users");
    const again = await lee.send(url.pathname, change);
    expect(again.status).toBe(400);
    expect(auth.calls).toEqual(["POST /verify"]);
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  const NEW = "a whole new secret";
  const reset = (who: ReturnType<typeof browser>, fields: Record<string, string>) =>
    who.send("/portal/reset", { password: NEW, confirmation: NEW, ...fields });
  const outcome = async (response: Response) =>
    (await response.json()).actionData["portal.reset"] as { step: string; error: string | null };
  /** A link Supabase accepts, however the person got it. */
  const issue = () => {
    auth.recovery.set("recovery0", LEE);
    return "recovery0";
  };
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("emails nobody who cannot use the portal", async () => {
    mocks.list.mockResolvedValue([]);
    for (const staff of [null, { userId: LEE, state: "active" }, { userId: LEE, state: "unfinished" }]) {
      mocks.staff.mockResolvedValue(staff);
      await browser().send("/portal/recover", { email: "lee@mill.test" });
      await settled();
    }
    expect(mocks.send).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("emails someone whose only claim is an open invitation", async () => {
    mocks.list.mockResolvedValue([]);
    mocks.hasInvite.mockResolvedValue(true);
    await browser().send("/portal/recover", { email: "Lee@mill.test" });
    expect((await link()).pathname).toBe("/portal/reset");
    expect(mocks.hasInvite).toHaveBeenCalledWith("lee@mill.test");
  });

  it("sends staff to the staff site and pending staff to their invitation", async () => {
    mocks.staff.mockResolvedValue({ userId: LEE, state: "active" });
    await browser().send("/portal/recover", { email: "lee@mill.test" });
    expect((await link()).href).toBe("https://admin.test/forgot-password");
    mocks.send.mockClear();
    mocks.staff.mockResolvedValue({ userId: LEE, state: "unfinished" });
    await browser().send("/portal/recover", { email: "lee@mill.test" });
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalled());
    expect(mocks.send.mock.lastCall![0].body).not.toContain("http");
    // A new link would also have replaced one that staff recovery just sent.
    expect(auth.calls).toEqual([]);
  });

  it("recognizes staff by ID when their staff record holds an older address", async () => {
    mocks.staff.mockImplementation(async (person) =>
      "userId" in person ? { userId: LEE, state: "active" } : null,
    );
    await browser().send("/portal/recover", { email: "lee@mill.test" });
    expect((await link()).href).toBe("https://admin.test/forgot-password");
  });

  it("creates no link when portal email may not be sent", async () => {
    mocks.ready.mockRejectedValue(new Error("PORTAL_DEV_MAILBOX_URL"));
    await browser().send("/portal/recover", { email: "lee@mill.test" });
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
    expect(auth.calls).toEqual([]);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each([
    ["active staff", { userId: LEE, state: "active" }, [SHOP], /staff site/],
    ["pending staff", { userId: LEE, state: "unfinished" }, [], /staff invitation/],
    ["someone whose access ended", null, [], /no active portal access/],
  ])("refuses a valid link for %s", async (_name, staff, memberships, message) => {
    mocks.staff.mockResolvedValue(staff);
    mocks.list.mockResolvedValue(memberships);
    auth.sessions.set("staff-site-session", LEE);
    const lee = browser();
    const result = await outcome(await reset(lee, { token: issue() }));
    expect(result).toMatchObject({ step: "link", error: expect.stringMatching(message) });
    expect(auth.users[0].password).toBe(PASSWORD);
    expect([...auth.sessions.keys()]).toEqual(["staff-site-session"]);
    expect(lee.jar.size).toBe(0);
  });

  describe("for someone with an authenticator, such as former staff", () => {
    beforeEach(() => {
      auth.users[0].totp = "123456";
    });

    it("changes nothing until the code is right", async () => {
      const lee = browser();
      const asked = await reset(lee, { token: issue() });
      const cookies = asked.headers.getSetCookie();
      expect(await outcome(asked)).toEqual({ step: "code", error: null });
      expect(cookies.length).toBeGreaterThan(0);
      for (const cookie of cookies)
        expect(cookie).toMatch(/^__Host-subtract-reset.*Max-Age=600.*HttpOnly.*Secure.*SameSite=Lax/);
      // The waiting session opens nothing.
      expect(target(await lee.send("/portal/profile"))).toMatch(/^\/portal\/login/);

      expect(await outcome(await reset(lee, { code: "12" }))).toMatchObject({ step: "code" });
      expect(await outcome(await reset(lee, { code: "000000" }))).toMatchObject({
        step: "code",
        error: expect.stringContaining("not right"),
      });
      expect(auth.users[0].password).toBe(PASSWORD);
      expect(mocks.audit).toHaveBeenLastCalledWith(
        expect.objectContaining({ success: false, failureReason: "mfa_invalid_code" }),
      );

      auth.sessions.set("staff-site-session", LEE);
      expect(target(await reset(lee, { code: "123 456" }))).toBe("/portal/login?reset=1");
      expect(auth.users[0].password).toBe(NEW);
      expect(auth.sessions.size).toBe(0);
      expect(lee.jar.size).toBe(0);
    });

    it("works with remix-serve's globals and clears every session cookie", async () => {
      const names = ["File", "Headers", "Request", "Response", "fetch", "FormData"] as const;
      for (const name of names) vi.stubGlobal(name, globalThis[name]);
      try {
        installGlobals();
        expect("getSetCookie" in new Headers()).toBe(false);
        vi.stubGlobal("fetch", vi.fn(supabase));
        const lee = browser();
        await signIn(lee);
        await reset(lee, { token: issue() });
        expect([...lee.jar.keys()].sort()).toEqual([
          "__Host-subtract-portal",
          "__Host-subtract-reset",
        ]);
        const done = await reset(lee, { code: "123456" });
        expect(target(done)).toBe("/portal/login?reset=1");
        const cookies = setCookies(done.headers);
        expect(cookies).toHaveLength(2);
        for (const cookie of cookies) expect(cookie).toMatch(/Max-Age=0/);
        expect(lee.jar.size).toBe(0);
        expect(auth.users[0].password).toBe(NEW);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("needs the browser that opened the link", async () => {
      await reset(browser(), { token: issue() });
      expect(await outcome(await reset(browser(), { code: "123456" }))).toMatchObject({ step: "link" });
      expect(auth.users[0].password).toBe(PASSWORD);
    });

    it("stops after five wrong codes", async () => {
      const lee = browser();
      await reset(lee, { token: issue() });
      for (let i = 0; i < 5; i++) await reset(lee, { code: "00000" + i });
      expect(await outcome(await reset(lee, { code: "123456" }))).toMatchObject({
        step: "link",
        error: expect.stringContaining("Too many"),
      });
      expect(auth.users[0].password).toBe(PASSWORD);
      expect(auth.sessions.size).toBe(0);
      expect(lee.jar.size).toBe(0);
    });

    it("checks access again before accepting the code", async () => {
      const lee = browser();
      await reset(lee, { token: issue() });
      mocks.staff.mockResolvedValue({ userId: LEE, state: "active" });
      expect(await outcome(await reset(lee, { code: "123456" }))).toMatchObject({ step: "link" });
      expect(auth.users[0].password).toBe(PASSWORD);
    });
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

it("closes when a leftover portal setting names another project", async () => {
  for (const [name, value] of [
    ["PORTAL_SUPABASE_URL", "https://old-portal.test"],
    ["PORTAL_SUPABASE_ANON_KEY", "old-anon"],
    ["PORTAL_SUPABASE_SERVICE_ROLE_KEY", "old-service"],
  ]) {
    vi.stubEnv(name, value);
    clearEnvCache();
    expect((await signIn(browser())).status).toBe(500);
    vi.stubEnv(name, "");
  }
  expect(auth.calls).toEqual([]);
});

it.each<[Record<string, string | undefined>, string | null]>([
  [{}, null],
  [
    {
      PORTAL_SUPABASE_URL: "https://auth.test/",
      PORTAL_SUPABASE_ANON_KEY: "anon",
      PORTAL_SUPABASE_SERVICE_ROLE_KEY: " service ",
    },
    null,
  ],
  [
    {
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "https://auth.test",
      SUPABASE_ANON_KEY: "",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "sb_publishable_1",
      SUPABASE_SERVICE_ROLE_KEY: "sb_secret_1",
    },
    null,
  ],
  [{ PORTAL_ORIGIN: undefined }, "turned off. Set PORTAL_ORIGIN on"],
  [{ SUPABASE_ANON_KEY: "", NEXT_PUBLIC_SUPABASE_ANON_KEY: "" }, "not configured. Set SUPABASE_ANON_KEY on"],
  [{ SUPABASE_SERVICE_ROLE_KEY: "" }, "not configured. Set SUPABASE_SERVICE_ROLE_KEY on"],
  [
    { SUPABASE_ANON_KEY_FILE: "/private/missing-file", NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon" },
    "Set SUPABASE_ANON_KEY on",
  ],
  [{ PORTAL_ORIGIN: "https://admin.test" }, "different hostnames"],
  [{ SUPABASE_URL: "private-project" }, "SUPABASE_URL must be a valid URL"],
  [{ PORTAL_SUPABASE_URL: "https://old-portal.test" }, "PORTAL_SUPABASE_URL does not match"],
  [
    { PORTAL_SUPABASE_ANON_KEY: "private-1", PORTAL_SUPABASE_SERVICE_ROLE_KEY: "private-2" },
    "PORTAL_SUPABASE_ANON_KEY, PORTAL_SUPABASE_SERVICE_ROLE_KEY does not match",
  ],
  [{ PORTAL_SUPABASE_URL_FILE: "/private/missing-file" }, "PORTAL_SUPABASE_URL does not match"],
  [{ PORTAL_DEV_MAILBOX_URL: "http://127.0.0.1:55324" }, "PORTAL_DEV_MAILBOX_URL only works"],
  [
    {
      NODE_ENV: "development",
      PUBLIC_APP_URL: "http://localhost:5173",
      PORTAL_ORIGIN: "http://portal.localhost:5173",
      PORTAL_DEV_MAILBOX_URL: "http://127.0.0.1:55324",
      PORTAL_DEV_SUPABASE_PROJECT_REF: "abcdefghijklmnopqrst",
      SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
    },
    null,
  ],
  [
    {
      NODE_ENV: "production",
      PUBLIC_APP_URL: "http://localhost:5173",
      PORTAL_ORIGIN: "http://portal.localhost:5173",
      PORTAL_DEV_MAILBOX_URL: "http://127.0.0.1:55324",
      PORTAL_DEV_SUPABASE_PROJECT_REF: "abcdefghijklmnopqrst",
      SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
    },
    "hosted project named by PORTAL_DEV_SUPABASE_PROJECT_REF",
  ],
  [
    {
      NODE_ENV: "development",
      PUBLIC_APP_URL: "http://localhost:5173",
      PORTAL_ORIGIN: "http://portal.localhost:5173",
      PORTAL_DEV_MAILBOX_URL: "http://127.0.0.1:55324",
      PORTAL_DEV_SUPABASE_PROJECT_REF: "abcdefghijklmnopqrst",
      SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
      PORTAL_SUPABASE_URL: "http://127.0.0.1:55321",
    },
    "PORTAL_SUPABASE_URL does not match",
  ],
])("explains setup %o without revealing a value", (changes, expected) => {
  for (const [name, value] of Object.entries(changes)) vi.stubEnv(name, value);
  clearEnvCache();
  const problem = portalSetupProblem();
  if (expected === null) return expect(problem).toBeNull();
  expect(problem).toContain(expected);
  expect(problem).not.toMatch(/private|\.test|127\.0|abcdef|service\b(?!-)/);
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
