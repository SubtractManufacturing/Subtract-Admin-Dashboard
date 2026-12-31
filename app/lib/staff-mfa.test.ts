import { createRequestHandler, type ServerBuild } from "@remix-run/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loginRateLimiter, staffMfaRateLimiter } from "~/lib/rate-limiter";
import * as root from "~/root";
import * as login from "~/routes/login";
import * as logout from "~/routes/logout";
import * as mfa from "~/routes/mfa";
import { requireStaff, withAuthHeaders } from "./auth.server";
import { staffReturnPath } from "./staff-mfa.server";

const mocks = vi.hoisted(() => {
  process.env.SUPABASE_URL = "https://staff-auth.test";
  process.env.SUPABASE_ANON_KEY = "anon";
  process.env.SESSION_EXPIRY = "3600";
  delete process.env.PORTAL_ORIGIN;
  return { audit: vi.fn(), staff: vi.fn() };
});
vi.mock("~/lib/audit-log", () => ({ createLoginAuditLog: mocks.audit }));
vi.mock("./users", () => ({ syncStaffUser: mocks.staff }));
vi.mock("./organizations/gate.server", () => ({ requireTraffic: async () => {} }));

const SITE = "https://staff.test";
const EMAIL = "ada@subtract.test";
const PASSWORD = "correct horse battery";
const CODE = "123456";

type Factor = { id: string; factor_type: string; status: string };
/** In-memory Supabase Auth behind the real client. */
const auth = {
  factors: [] as Factor[],
  sessions: new Set<string>(),
  calls: [] as string[],
  password: "",
  /** Every request fails with this status, unless it is 0. */
  failure: 0,
  serial: 0,
};

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Supabase-Api-Version": "2024-01-01" },
  });
const refuse = (status: number, code: string) => reply(status, { code, message: code });
const account = () => ({
  id: "u1",
  email: EMAIL,
  created_at: "2026-01-01T00:00:00Z",
  user_metadata: {},
  factors: auth.factors,
});
function open(aal: string) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = `${encode({ alg: "HS256" })}.${encode({ aal, exp, n: ++auth.serial })}.c2ln`;
  auth.sessions.add(token);
  return reply(200, {
    access_token: token,
    refresh_token: "refresh" + auth.serial,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: exp,
    user: account(),
  });
}

async function supabase(input: string | URL | Request, init: RequestInit = {}) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://staff-auth.test") throw new Error("Unexpected request to " + url);
  const route = `${init.method ?? "GET"} ${url.pathname.replace("/auth/v1", "")}${url.search}`;
  auth.calls.push(route);
  if (auth.failure) return refuse(auth.failure, "auth_failure");
  const bearer = new Headers(init.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
  const body = init.body ? JSON.parse(String(init.body)) : {};

  if (route === "POST /token?grant_type=password")
    return body.password === auth.password ? open("aal1") : refuse(400, "invalid_credentials");
  if (!auth.sessions.has(bearer)) return refuse(403, "session_not_found");
  if (route === "GET /user") return reply(200, account());
  if (route.startsWith("POST /logout")) {
    auth.sessions.delete(bearer);
    return new Response(null, { status: 204 });
  }
  if (route === "POST /factors") {
    const id = "factor" + ++auth.serial;
    auth.factors.push({ id, factor_type: "totp", status: "unverified" });
    return reply(200, {
      id,
      type: "totp",
      totp: { qr_code: "<svg/>", secret: "SECRET" + id, uri: "otpauth://totp/x" },
    });
  }
  const [, id, step] = url.pathname.match(/\/factors\/(\w+)(?:\/(\w+))?$/) ?? [];
  const factor = auth.factors.find((item) => item.id === id);
  if (!factor) return refuse(404, "mfa_factor_not_found");
  if (init.method === "DELETE") {
    auth.factors = auth.factors.filter((item) => item !== factor);
    return reply(200, { id });
  }
  if (step === "challenge") return reply(200, { id: "challenge1", type: "totp", expires_at: 0 });
  if (body.code !== CODE) return refuse(422, "mfa_verification_failed");
  factor.status = "verified";
  return open("aal2");
}

const page = { default: () => null };
const guarded = async ({ request }: { request: Request }) =>
  withAuthHeaders(new Response("staff only"), (await requireStaff(request)).headers);
const modules = {
  root,
  login,
  logout,
  mfa,
  quotes: { loader: guarded, action: guarded },
};
const handle = createRequestHandler(
  {
    entry: {
      module: {
        default: (_request: Request, status: number, headers: Headers) =>
          new Response("page", { status, headers }),
      },
    },
    routes: Object.fromEntries(
      Object.entries(modules).map(([id, module]) => [
        id,
        id === "root"
          ? { id, path: "", module: { ...page, ...module } }
          : { id, path: id, parentId: "root", module },
      ]),
    ),
    assets: { routes: {}, entry: { imports: [], module: "" }, url: "", version: "1" },
    publicPath: "/",
    assetsBuildDirectory: "",
    future: {},
    isSpaMode: false,
  } as unknown as ServerBuild,
  "test",
);

/** One browser, keeping cookies as a browser would. */
function browser() {
  const jar = new Map<string, string>();
  let written: string[] = [];
  async function visit(path: string, form?: Record<string, string>, data?: string) {
    const url = new URL(path, SITE);
    if (data) url.searchParams.set("_data", data);
    const response = await handle(
      new Request(url, {
        method: form ? "POST" : "GET",
        headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
        body: form && new URLSearchParams(form),
      }),
    );
    written = response.headers.getSetCookie();
    for (const line of written) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (/max-age=0/i.test(line)) jar.delete(pair.slice(0, at));
      else jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }
  const mfaPost = (form: Record<string, string>) => visit("/mfa", form, "mfa");
  return {
    jar,
    visit,
    mfaPost,
    written: () => written,
    signIn: (next = "/quotes?tab=open") =>
      visit("/login", { email: EMAIL, password: PASSWORD, next }),
  };
}
// A fetch from the client router carries its redirect in X-Remix-Redirect.
const target = (response: Response) =>
  response.headers.get("Location") ?? response.headers.get("X-Remix-Redirect");
const authCookies = (jar: Map<string, string>) =>
  [...jar.keys()].filter((name) => name.includes("auth-token"));

beforeEach(() => {
  auth.factors = [];
  auth.sessions.clear();
  auth.calls = [];
  auth.failure = 0;
  auth.password = PASSWORD;
  loginRateLimiter.reset(`login:unknown:${EMAIL}`);
  mocks.audit.mockReset();
  mocks.staff.mockReset().mockResolvedValue({ role: "User", status: "active", isArchived: false });
  staffMfaRateLimiter.reset("u1");
  vi.stubGlobal("fetch", supabase);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const verified = () => auth.factors.push({ id: "mine", factor_type: "totp", status: "verified" });

describe("staff sign-in", () => {
  it("enrolls, keeps the target and opens staff pages only after the code", async () => {
    const ada = browser();
    const next = encodeURIComponent("/quotes?tab=open");
    expect(target(await ada.signIn())).toBe(`/mfa?next=${next}`);
    expect(target(await ada.visit("/quotes"))).toBe("/mfa?next=%2Fquotes");
    expect(target(await ada.visit("/quotes", { any: "post" }))).toBe("/mfa?next=%2Fquotes");

    const setup = await ada.mfaPost({ intent: "enroll" });
    expect(setup.headers.get("Cache-Control")).toBe("private, no-store");
    const { enrollment } = await setup.json();
    expect(enrollment.secret).toBe("SECRET" + enrollment.factorId);

    const done = await ada.mfaPost({
      intent: "verify",
      code: "123 456",
      factorId: enrollment.factorId,
      next: "/quotes?tab=open",
    });
    expect(target(done)).toBe("/quotes?tab=open");
    expect(await (await ada.visit("/quotes")).text()).toBe("staff only");
    expect(target(await ada.visit(`/mfa?next=${next}`))).toBe("/quotes?tab=open");
  });

  it("challenges the existing authenticator and refuses to add another", async () => {
    verified();
    const ada = browser();
    await ada.signIn();
    expect((await ada.mfaPost({ intent: "enroll" })).status).toBe(409);
    expect(auth.calls).not.toContain("POST /factors");
    expect((await ada.mfaPost({ intent: "verify", code: "000000" })).status).toBe(400);
    expect(target(await ada.visit("/quotes"))).toMatch(/^\/mfa/);
    expect(mocks.audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ success: false, failureReason: "mfa_invalid_code" }),
    );
    // The posted factor cannot replace the one on record.
    await ada.mfaPost({ intent: "verify", code: CODE, factorId: "someone-elses" });
    expect(auth.calls).toContain("POST /factors/mine/verify");
    expect((await ada.visit("/quotes")).status).toBe(200);
  });

  it("replaces an abandoned setup", async () => {
    const ada = browser();
    await ada.signIn();
    const first = await (await ada.mfaPost({ intent: "enroll" })).json();
    await ada.mfaPost({ intent: "enroll" });
    expect(auth.factors).toHaveLength(1);
    const stale = await ada.mfaPost({
      intent: "verify",
      code: CODE,
      factorId: first.enrollment.factorId,
    });
    expect((await stale.json()).error).toContain("Start it again");
  });

  it("stops guessing after five wrong codes", async () => {
    verified();
    const ada = browser();
    await ada.signIn();
    for (let i = 0; i < 5; i++) await ada.mfaPost({ intent: "verify", code: "000000" });
    expect((await ada.mfaPost({ intent: "verify", code: CODE })).status).toBe(429);
    expect(target(await ada.visit("/quotes"))).toMatch(/^\/mfa/);
  });

  it("refuses a removed authenticator at once, even with a live token", async () => {
    verified();
    const ada = browser();
    await ada.signIn();
    await ada.mfaPost({ intent: "verify", code: CODE });
    auth.factors = [];
    expect(target(await ada.visit("/quotes"))).toMatch(/^\/mfa/);
  });

  it.each([
    ["portal-only", null],
    ["pending", { role: "User", status: "pending", isArchived: false }],
    ["archived", { role: "User", status: "active", isArchived: true }],
  ])("signs out a %s account locally before any enrollment", async (_name, row) => {
    mocks.staff.mockResolvedValue(row);
    const lee = browser();
    await lee.signIn();
    expect(target(await lee.mfaPost({ intent: "enroll" }))).toMatch(/^\/login\?error=/);
    expect(auth.calls).not.toContain("POST /factors");
    expect(auth.calls).toContain("POST /logout?scope=local");
    expect(authCookies(lee.jar)).toEqual([]);
  });
});

describe("staff sign-in history", () => {
  const successes = () => mocks.audit.mock.calls.filter(([entry]) => entry.success);

  it("records one success, only after the code", async () => {
    verified();
    const ada = browser();
    await ada.signIn();
    await ada.visit("/mfa");
    expect(mocks.audit).not.toHaveBeenCalled();
    await ada.mfaPost({ intent: "verify", code: "000000" });
    expect(successes()).toEqual([]);
    await ada.mfaPost({ intent: "verify", code: CODE });
    await ada.visit("/quotes");
    expect(successes()).toEqual([
      [expect.objectContaining({ email: EMAIL, userId: "u1", failureReason: undefined })],
    ]);
  });

  it("records no success for someone who is not staff", async () => {
    verified();
    mocks.staff.mockResolvedValue(null);
    const lee = browser();
    await lee.signIn();
    expect(target(await lee.mfaPost({ intent: "verify", code: CODE }))).toMatch(/^\/login\?error=/);
    expect(successes()).toEqual([]);
  });

  it("still records a wrong password", async () => {
    await browser().visit("/login", { email: EMAIL, password: "wrong" });
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ success: false, failureReason: "invalid_credentials" }),
    );
  });
});

describe("staff password check", () => {
  it("accepts a password however the keyboard composed it", async () => {
    auth.password = "caf\u00e9 number 1 please";
    const typed = "cafe\u0301 number \uFF11 please";
    const response = await browser().visit("/login", { email: EMAIL, password: typed });
    expect(target(response)).toBe("/mfa?next=%2F");
  });

  it.each([429, 500])("does not blame the password when Supabase answers %i", async (status) => {
    auth.failure = status;
    // More tries than the limit allows, because none of them is a wrong password.
    for (let i = 0; i < 6; i++) {
      const response = await browser().visit("/login", { email: EMAIL, password: PASSWORD }, "login");
      expect(response.status).toBe(503);
      expect((await response.json()).error).toBe(
        "Sign-in is temporarily unavailable. Try again in a few minutes.",
      );
    }
    expect(mocks.audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ success: false, failureReason: "auth_unavailable" }),
    );
    auth.failure = 0;
    expect(target(await browser().signIn())).toMatch(/^\/mfa/);
  });
});

describe("staff session cookies", () => {
  it("are HttpOnly, Secure and host-only, and are set once", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const ada = browser();
    await ada.signIn();
    const names = ada.written().map((line) => line.split("=")[0]);
    expect(names.some((name) => name.includes("auth-token"))).toBe(true);
    expect(new Set(names).size).toBe(names.length);
    for (const line of ada.written()) {
      expect(line).toMatch(/; HttpOnly/);
      expect(line).toMatch(/; Secure/);
      expect(line).toMatch(/; SameSite=Lax/);
      expect(line).toMatch(/; Path=\//);
      expect(line).not.toMatch(/Domain/i);
    }
  });

  it("go on logout even when Supabase is down", async () => {
    const ada = browser();
    await ada.signIn();
    auth.failure = 500;
    expect(target(await ada.visit("/logout", {}))).toBe("/login");
    expect(auth.calls.at(-1)).toBe("POST /logout?scope=local");
    expect(authCookies(ada.jar)).toEqual([]);
  });

  it("survive signing in over an inactive session", async () => {
    verified();
    const ada = browser();
    await ada.signIn();
    ada.jar.set("sb-last-activity", "1");
    await ada.signIn();
    await ada.mfaPost({ intent: "verify", code: CODE });
    expect((await ada.visit("/quotes")).status).toBe(200);
    ada.jar.set("sb-last-activity", "1");
    expect(target(await ada.visit("/quotes"))).toMatch(/^\/login/);
    expect(authCookies(ada.jar)).toEqual([]);
  });
});

it.each([
  ["/quotes?tab=open#top", "/quotes?tab=open#top"],
  ["/logout-report", "/logout-report"],
  [null, "/"],
  ["quotes", "/"],
  ["https://evil.test/", "/"],
  ["//evil.test", "/"],
  ["/\\evil.test", "/"],
  ["/\t/evil.test", "/"],
  ["/.//evil.test", "/"],
  ["/login", "/"],
  ["/logout?x=1", "/"],
  ["/mfa?next=%2F", "/"],
])("returns %j to %s", (value, expected) => {
  expect(staffReturnPath(value)).toBe(expected);
});
