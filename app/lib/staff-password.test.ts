import { installGlobals, type ActionFunctionArgs } from "@remix-run/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recoveryRateLimiter, staffMfaRateLimiter } from "~/lib/rate-limiter";
import * as callback from "~/routes/auth.callback";
import * as forgot from "~/routes/forgot-password";
import * as setup from "~/routes/setup-password";
import { sendStaffRecovery } from "./staff-password.server";

const mocks = vi.hoisted(() => {
  process.env.SUPABASE_URL = "https://staff-auth.test";
  process.env.SUPABASE_ANON_KEY = "anon";
  delete process.env.SESSION_EXPIRY;
  delete process.env.PORTAL_ORIGIN;
  return { audit: vi.fn(), staff: vi.fn(), activate: vi.fn(), lookup: vi.fn() };
});
vi.mock("~/lib/audit-log", () => ({ createLoginAuditLog: mocks.audit }));
vi.mock("./users", () => ({
  getUserById: mocks.staff,
  activateInvitedStaff: mocks.activate,
  syncStaffUser: vi.fn(),
}));
vi.mock("./organizations/gate.server", () => ({ requireTraffic: async () => {} }));
vi.mock("./db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.lookup }) }) }) },
}));

const SITE = "https://staff.test";
const CODE = "123456";
const PASSWORD = "correct horse battery";
const STEP_COOKIE = "subtract-staff-password";

/** In-memory Supabase Auth behind the real client. Each token works once. */
const auth = {
  confirmation: new Set<string>(),
  recovery: new Set<string>(),
  invited: true,
  mfa: false,
  sessions: new Map<string, "aal1" | "aal2">(),
  password: "old password value",
  calls: [] as string[],
  logoutFails: false,
  down: false,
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
  email: "ada@subtract.test",
  invited_at: auth.invited ? "2026-01-01T00:00:00Z" : undefined,
  user_metadata: {},
  factors: auth.mfa ? [{ id: "mine", factor_type: "totp", status: "verified" }] : [],
});
function open(aal: "aal1" | "aal2") {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = `${encode({ alg: "HS256" })}.${encode({ aal, exp, n: ++auth.serial })}.c2ln`;
  auth.sessions.set(token, aal);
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
  if (auth.down) return refuse(500, "unexpected_failure");
  const bearer = new Headers(init.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
  const body = init.body ? JSON.parse(String(init.body)) : {};

  if (route.startsWith("POST /recover")) return reply(200, {});
  if (route === "POST /verify") {
    // The same lookup as Supabase: invitations and recovery never mix.
    const tokens = body.type === "invite" ? auth.confirmation : auth.recovery;
    return tokens.delete(body.token_hash) ? open("aal1") : refuse(403, "otp_expired");
  }
  const aal = auth.sessions.get(bearer);
  if (!aal) return refuse(403, "session_not_found");
  if (route === "GET /user") return reply(200, account());
  if (route.startsWith("POST /logout")) {
    if (auth.logoutFails) return refuse(500, "unexpected_failure");
    if (url.searchParams.get("scope") === "global") auth.sessions.clear();
    else auth.sessions.delete(bearer);
    return new Response(null, { status: 204 });
  }
  if (route === "PUT /user") {
    if (auth.mfa && aal !== "aal2") return refuse(401, "insufficient_aal");
    if (body.password === auth.password) return refuse(422, "same_password");
    auth.password = body.password;
    return reply(200, account());
  }
  if (route.endsWith("/challenge")) return reply(200, { id: "c1", type: "totp", expires_at: 0 });
  if (route.endsWith("/verify"))
    return body.code === CODE ? open("aal2") : refuse(422, "mfa_verification_failed");
  throw new Error("Unexpected route " + route);
}

function browser() {
  const jar = new Map<string, string>();
  let written: string[] = [];
  const keep = (response: Response) => {
    // Iterating also works on remix-serve's Headers, which has no getSetCookie.
    written = [...response.headers]
      .filter(([name]) => name.toLowerCase() === "set-cookie")
      .map(([, value]) => value);
    for (const line of written) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (/max-age=0/i.test(line)) jar.delete(pair.slice(0, at));
      else jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  };
  const request = (form?: Record<string, string>, origin = SITE) =>
    new Request(SITE + "/setup-password", {
      method: form ? "POST" : "GET",
      headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), Origin: origin },
      body: form && new URLSearchParams(form),
    });
  const args = (value: Request) => ({ request: value, params: {}, context: {} });
  const post = async (form: Record<string, string>, origin?: string) =>
    keep((await setup.action(args(request(form, origin)))) as Response);
  return {
    jar,
    post,
    written: () => written,
    step: async () => (await keep(await setup.loader(args(request()))).json()).step,
    redeem: (type: string, token: string) => post({ intent: "redeem", type, token }),
    save: (extra: Record<string, string> = {}) =>
      post({ password: PASSWORD, confirm_password: PASSWORD, ...extra }),
  };
}

let status: string;
beforeEach(() => {
  auth.confirmation = new Set(["invite-token"]);
  auth.recovery = new Set(["recovery-token"]);
  auth.sessions.clear();
  Object.assign(auth, {
    invited: true,
    mfa: false,
    password: "old password value",
    calls: [],
    logoutFails: false,
    down: false,
  });
  status = "active";
  mocks.audit.mockReset();
  mocks.staff.mockReset().mockImplementation(async () => ({ status, isArchived: false }));
  mocks.activate.mockReset().mockImplementation(async () => {
    if (status !== "pending") return false;
    status = "active";
    return true;
  });
  mocks.lookup.mockReset().mockResolvedValue([{ id: "u1" }]);
  staffMfaRateLimiter.reset("u1");
  recoveryRateLimiter.reset("staff-email:ada@subtract.test");
  recoveryRateLimiter.reset("staff-address:unknown");
  vi.stubGlobal("fetch", supabase);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("staff invitation", () => {
  it("activates on a verified invite, then sets a password without signing in", async () => {
    status = "pending";
    const ada = browser();
    expect((await ada.redeem("invite", "invite-token")).headers.get("Location")).toBe(
      "/setup-password",
    );
    expect(mocks.activate).toHaveBeenCalledExactlyOnceWith("u1");
    expect([...ada.jar.keys()]).toEqual([STEP_COOKIE]);
    expect(ada.written()[0]).toMatch(/HttpOnly/);
    expect(ada.written()[0]).toMatch(/SameSite=Strict/);
    expect(await ada.step()).toEqual({
      type: "invite",
      email: "ada@subtract.test",
      needsCode: false,
    });

    expect((await ada.save()).status).toBe(400); // No name yet.
    const saved = await ada.save({ name: "Ada" });
    expect(saved.headers.get("Location")).toBe("/setup-password?done=1");
    expect(auth.password).toBe(PASSWORD);
    expect(auth.sessions.size).toBe(0);
    expect(ada.jar.size).toBe(0);
  });

  it("never activates through a recovery token, whichever type the form claims", async () => {
    status = "pending";
    const ada = browser();
    expect((await ada.redeem("invite", "recovery-token")).status).toBe(400);
    expect((await ada.redeem("recovery", "recovery-token")).status).toBe(400);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(status).toBe("pending");
    expect(ada.jar.size).toBe(0);
    expect(auth.sessions.size).toBe(0);
  });

  it("does not treat a sign-up confirmation as an invitation", async () => {
    status = "pending";
    auth.invited = false;
    expect((await browser().redeem("invite", "invite-token")).status).toBe(400);
    expect(mocks.activate).not.toHaveBeenCalled();
  });

  it("ignores a browser access token", async () => {
    status = "pending";
    const session = await open("aal1").json();
    const response = await browser().save({ name: "Ada", ...session, user: "" });
    expect(response.status).toBe(400);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(auth.calls).toEqual([]);
  });

  it("retries once when the database fails after the link was used", async () => {
    status = "pending";
    mocks.activate.mockRejectedValueOnce(new Error("connection reset"));
    expect((await browser().redeem("invite", "invite-token")).status).toBe(302);
    expect(status).toBe("active");
  });
});

describe("staff recovery", () => {
  it("works once and ends every session", async () => {
    open("aal2");
    const ada = browser();
    await ada.redeem("recovery", "recovery-token");
    expect((await browser().redeem("recovery", "recovery-token")).status).toBe(400);

    const cookie = ada.jar.get(STEP_COOKIE)!;
    expect((await ada.save()).status).toBe(302);
    expect(auth.password).toBe(PASSWORD);
    expect(auth.sessions.size).toBe(0);
    expect(auth.calls).toContain("POST /logout?scope=global");

    // A copied step cookie is worthless afterwards.
    ada.jar.set(STEP_COOKIE, cookie);
    expect((await ada.save({ password: "x".repeat(12), confirm_password: "x".repeat(12) })).status).toBe(400);
    expect(auth.password).toBe(PASSWORD);
  });

  it("clears the step and every staff cookie on remix-serve", async () => {
    // It replaces these globals with its own, which lack getSetCookie.
    for (const name of ["File", "Headers", "Request", "Response", "fetch", "FormData"] as const)
      vi.stubGlobal(name, globalThis[name]);
    installGlobals();
    vi.stubGlobal("fetch", supabase);
    expect("getSetCookie" in new Headers()).toBe(false);

    const ada = browser();
    await ada.redeem("recovery", "recovery-token");
    ada.jar.set("sb-staff-auth-auth-token.0", "old");
    ada.jar.set("sb-staff-auth-auth-token.1", "session");
    ada.jar.set("theme", "dark");
    expect((await ada.save()).headers.get("Location")).toBe("/setup-password?done=1");
    expect([...ada.jar.keys()]).toEqual(["theme"]);
  });

  it("requires the authenticator and allows another try", async () => {
    auth.mfa = true;
    const ada = browser();
    await ada.redeem("recovery", "recovery-token");
    expect((await ada.step()).needsCode).toBe(true);

    expect((await ada.save()).status).toBe(400);
    expect((await ada.save({ code: "000000" })).status).toBe(400);
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ success: false, failureReason: "mfa_invalid_code" }),
    );
    expect(auth.password).toBe("old password value");

    expect((await ada.save({ code: "123 456" })).status).toBe(302);
    expect(auth.password).toBe(PASSWORD);
  });

  it("keeps the passed code when only the password is refused", async () => {
    auth.mfa = true;
    auth.password = PASSWORD;
    const ada = browser();
    await ada.redeem("recovery", "recovery-token");
    expect((await ada.save({ code: CODE })).status).toBe(400);
    expect((await ada.step()).needsCode).toBe(false);
    const next = { password: "another long password", confirm_password: "another long password" };
    expect((await ada.save(next)).status).toBe(302);
  });

  it("stops guessing, counting codes tried on /mfa", async () => {
    auth.mfa = true;
    const ada = browser();
    await ada.redeem("recovery", "recovery-token");
    for (let i = 0; i < 5; i++) staffMfaRateLimiter.recordAttempt("u1");
    expect((await ada.save({ code: CODE })).status).toBe(400);
    expect(auth.password).toBe("old password value");
  });

  it.each(["disabled", "pending"])("refuses %s staff and ends the link's session", async (state) => {
    status = state;
    const ada = browser();
    expect((await ada.redeem("recovery", "recovery-token")).status).toBe(400);
    expect(auth.sessions.size).toBe(0);
    expect(ada.jar.size).toBe(0);
  });

  it("stops if staff access ends before the password is saved", async () => {
    const ada = browser();
    await ada.redeem("recovery", "recovery-token");
    status = "disabled";
    expect((await ada.save()).status).toBe(400);
    expect(auth.password).toBe("old password value");
  });

  it("checks the password on the server and refuses other sites", async () => {
    const ada = browser();
    await ada.redeem("recovery", "recovery-token");
    expect((await ada.save({ password: "short", confirm_password: "short" })).status).toBe(400);
    expect((await ada.save({ confirm_password: "something else" })).status).toBe(400);
    await expect(ada.post({ password: PASSWORD }, "https://evil.test")).rejects.toMatchObject({
      status: 403,
    });
    expect(auth.password).toBe("old password value");
  });

  it("reports sessions it could not end", async () => {
    const ada = browser();
    await ada.redeem("recovery", "recovery-token");
    auth.logoutFails = true;
    const response = await ada.save();
    expect((await response.json()).error).toMatch(/password changed, but/);
    expect(ada.jar.size).toBe(0);
  });

  it("marks the step cookie Secure in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const ada = browser();
    await ada.redeem("recovery", "recovery-token");
    expect(ada.written()[0]).toMatch(/^__Host-subtract-staff-password=.*Secure/);
  });
});

describe("asking for a link", () => {
  const ask = (email: string) =>
    forgot.action({
      request: new Request(SITE + "/forgot-password", {
        method: "POST",
        headers: { Origin: SITE },
        body: new URLSearchParams({ email }),
      }),
      params: {},
      context: {},
    } as ActionFunctionArgs);
  const send = (email: string) => sendStaffRecovery(new Request(SITE), email);
  const sent = () => auth.calls.filter((call) => call.startsWith("POST /recover")).length;

  it("answers the same before knowing whether the address is staff", async () => {
    mocks.lookup.mockReturnValue(new Promise(() => {}));
    const replies = [await ask("ada@subtract.test"), await ask("nobody@else.test"), await ask("")];
    for (const response of replies) expect(await response.json()).toEqual({ sent: true });
  });

  it("emails active staff only and limits repeats", async () => {
    await send(" Ada@Subtract.test ");
    expect(sent()).toBe(1);
    mocks.lookup.mockResolvedValue([]);
    await send("vendor@shop.test");
    expect(sent()).toBe(1);

    mocks.lookup.mockResolvedValue([{ id: "u1" }]);
    for (let i = 0; i < 10; i++) await send("ada@subtract.test");
    expect(sent()).toBeLessThanOrEqual(5);
  });
});

it("never signs anyone in from the old callback", async () => {
  const request = new Request(SITE + "/auth/callback?type=invite&code=c&token_hash=invite-token");
  const response = callback.loader({ request, params: {}, context: {} });
  expect(response.headers.get("Location")).toBe("/setup-password");
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(auth.calls).toEqual([]);
});
