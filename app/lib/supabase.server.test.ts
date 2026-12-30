import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCookieHeader } from "@supabase/ssr";

import { SESSION_COOKIE, TEST_USERS, sessionCookieValue } from "~/test/mocks/users";
import { mockServices } from "~/test/mocks/server";

import { clearEnvCache } from "./env.server";

const services = mockServices();
const ACTIVITY = "sb-last-activity";
const NOW = new Date("2026-03-02T09:00:00Z");
const nowSeconds = NOW.getTime() / 1000;
const { user } = TEST_USERS;

/** Session expiry is read once at import, so every case loads its own copy. */
async function load(sessionExpiry?: string) {
  vi.resetModules();
  vi.stubEnv("SESSION_EXPIRY", sessionExpiry);
  clearEnvCache();
  return (await import("./supabase.server")).createServerClient;
}

const requestWith = (cookies: Record<string, string>) =>
  new Request("http://localhost:3000/orders", {
    headers: { Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ") },
  });

/** Applies Set-Cookie headers in order, the way a browser does. */
function browserAfter(cookies: Record<string, string>, headers: Headers) {
  const jar = { ...cookies };
  for (const line of headers.getSetCookie()) {
    const [{ name, value }] = parseCookieHeader(line.split(";")[0]);
    if (/max-age=0(;|$)/i.test(line)) delete jar[name];
    else jar[name] = value ?? "";
  }
  return jar;
}

const signedIn = { [SESSION_COOKIE]: "" };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  signedIn[SESSION_COOKIE] = sessionCookieValue(user);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("inactivity expiry", () => {
  it("keeps a session that was used within the limit and restarts the clock", async () => {
    const createServerClient = await load("3600");
    const cookies = { ...signedIn, [ACTIVITY]: String(nowSeconds - 3600) };
    const { supabase, headers } = createServerClient(requestWith(cookies));

    expect((await supabase.auth.getUser()).data.user?.email).toBe(user.email);
    expect(browserAfter(cookies, headers)).toEqual({ ...cookies, [ACTIVITY]: String(nowSeconds) });
    const [line] = headers.getSetCookie();
    expect(line).toMatch(/Max-Age=3600/);
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/SameSite=Lax/i);
    expect(line).not.toMatch(/Secure/);
  });

  it.each([
    ["one second past the limit", { [ACTIVITY]: String(nowSeconds - 3601) }],
    ["with a marker that is not a time", { [ACTIVITY]: "tampered" }],
    ["with the marker gone but the session cookies left", {}],
  ])("signs staff out %s and clears every session cookie", async (_name, marker) => {
    const createServerClient = await load("3600");
    const cookies = { theme: "dark", ...signedIn, "sb-supabase-auth-token.1": "rest", ...marker };
    const { supabase, headers } = createServerClient(requestWith(cookies));

    expect((await supabase.auth.getUser()).data.user).toBeNull();
    expect(browserAfter(cookies, headers)).toEqual({ theme: "dark" });
    for (const line of headers.getSetCookie()) expect(line).toMatch(/Path=\//);
  });

  it("does not treat a visitor without a session as expired", async () => {
    const createServerClient = await load("3600");
    const { headers } = createServerClient(requestWith({ theme: "dark" }));
    expect(browserAfter({}, headers)).toEqual({ [ACTIVITY]: String(nowSeconds) });
  });

  it("marks the activity cookie Secure in production", async () => {
    const createServerClient = await load("3600");
    vi.stubEnv("NODE_ENV", "production");
    const { headers } = createServerClient(requestWith({}));
    expect(headers.getSetCookie()[0]).toMatch(/; Secure/);
  });

  it.each([undefined, "", "0", "-5", "never"])("never expires when SESSION_EXPIRY is %j", async (value) => {
    const createServerClient = await load(value);
    const cookies = { ...signedIn, [ACTIVITY]: "1" };
    const { supabase, headers } = createServerClient(requestWith(cookies));
    expect((await supabase.auth.getUser()).data.user?.id).toBe(user.id);
    expect(headers.getSetCookie()).toEqual([]);
  });

  it("signing in again on /login after an inactivity expiry sticks", async () => {
    const createServerClient = await load("3600");
    // The browser dropped the activity cookie (Max-Age) but still has the session cookies.
    const login = createServerClient(requestWith(signedIn));
    const { error } = await login.supabase.auth.signInWithPassword({
      email: user.email,
      password: user.password,
    });
    expect(error).toBeNull();

    const next = createServerClient(requestWith(browserAfter(signedIn, login.headers)));
    expect((await next.supabase.auth.getUser()).data.user?.id).toBe(user.id);
  });

  it("keeps the secret an emailed link needs, so the link still works after an expiry", async () => {
    const createServerClient = await load("3600");
    const verifier = `${SESSION_COOKIE}-code-verifier`;
    const cookies = { ...signedIn, [verifier]: "secret" };
    const { headers } = createServerClient(requestWith(cookies));
    expect(browserAfter(cookies, headers)).toEqual({ [verifier]: "secret" });
  });

  it("a first sign-in, with no old cookies, does stick", async () => {
    const createServerClient = await load("3600");
    const login = createServerClient(requestWith({}));
    await login.supabase.auth.signInWithPassword({ email: user.email, password: user.password });

    const next = createServerClient(requestWith(browserAfter({}, login.headers)));
    expect((await next.supabase.auth.getUser()).data.user?.id).toBe(user.id);
  });
});

describe("signing out", () => {
  it("removes the session from the browser and tells Supabase", async () => {
    const createServerClient = await load();
    const { supabase, headers } = createServerClient(requestWith(signedIn));
    await supabase.auth.signOut();
    expect(browserAfter(signedIn, headers)).toEqual({});
    expect(services.calls("supabase", "logout")).toHaveLength(1);
  });
});

describe("createAdminClient", () => {
  const loadAdmin = async (key: string | undefined) => {
    vi.resetModules();
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", key);
    clearEnvCache();
    return (await import("./supabase.admin.server")).createAdminClient;
  };

  it("refuses to run without the service role key instead of using the public one", async () => {
    expect(await loadAdmin(undefined)).toThrow("SUPABASE_SERVICE_ROLE_KEY is not configured");
  });

  it("invites with the service role key", async () => {
    const createAdminClient = await loadAdmin("test-service-role-key");
    const { data, error } = await createAdminClient().auth.admin.inviteUserByEmail("new@staff.example");
    expect(error).toBeNull();
    expect(data.user?.email).toBe("new@staff.example");
  });
});
