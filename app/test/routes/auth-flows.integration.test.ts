import "~/test/route-stage";
import { http, HttpResponse } from "msw";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import * as callback from "~/routes/auth.callback";
import * as logout from "~/routes/logout";
import * as setupPassword from "~/routes/setup-password";
import { staffDirectory } from "~/test/auth-staff";
import { PWNED_PASSWORD } from "~/test/mocks/handlers";
import { mockServices } from "~/test/mocks/server";
import { SESSION_COOKIE, SUPABASE_TEST_URL, TEST_USERS, supabaseSession } from "~/test/mocks/users";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";

const services = mockServices();
const staff = staffDirectory(services);
beforeAll(seedStaff);
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const CLEARED = new RegExp(`${SESSION_COOKIE}=;.*Max-Age=0`);
const SIGNED_IN = new RegExp(`${SESSION_COOKIE}=base64-`);

describe("logout", () => {
  it("ends the Supabase session and clears the cookie", async () => {
    const response = await callAction(logout.action, "/logout", { as: "user" });
    expect(response.headers.get("Location")).toBe("/login");
    expect(response.headers.get("Set-Cookie")).toMatch(CLEARED);
    expect(services.calls("supabase", "logout")).toHaveLength(1);
  });

  it("does not sign anyone out on a plain link to /logout", async () => {
    const response = await callLoader(logout.loader, "/logout", { as: "user" });
    expect(response.headers.get("Location")).toBe("/login");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(services.calls("supabase", "logout")).toHaveLength(0);
  });

  it("signs the browser out even while Supabase is failing", async () => {
    services.use(
      http.post(`${SUPABASE_TEST_URL}/auth/v1/logout`, () =>
        HttpResponse.json({ msg: "database unavailable" }, { status: 500 }),
      ),
    );
    const response = await callAction(logout.action, "/logout", { as: "user" });
    expect(response.headers.get("Location")).toBe("/login");
    expect(response.headers.get("Set-Cookie") ?? "").toMatch(CLEARED);
  });
});

describe("the link in a Supabase email", () => {
  const follow = (query: string, headers?: Record<string, string>) =>
    callLoader(callback.loader, `/auth/callback?${query}`, { headers });

  it.each([
    ["an invite goes on to choose a password", "type=invite&next=/orders", "/setup-password"],
    ["a magic link opens the page it was for", "type=magiclink&next=/orders", "/orders"],
    ["a magic link without a page opens the dashboard", "type=magiclink", "/"],
    ["a confirmed address returns to settings", "type=email", "/settings?message=Email successfully updated"],
    ["a confirmed email change returns to settings", "type=email_change", "/settings?message=Email successfully updated"],
  ])("%s", async (_name, query, location) => {
    const response = await follow(`token_hash=valid-token&${query}`);
    expect(decodeURI(response.headers.get("Location")!)).toBe(location);
    expect(response.headers.get("Set-Cookie")).toMatch(SIGNED_IN);
  });

  it("accepts the older `token` parameter", async () => {
    const response = await follow("token=valid-token&type=invite");
    expect(response.headers.get("Location")).toBe("/setup-password");
  });

  it("returns to login with the reason when the link has expired", async () => {
    const response = await follow("token_hash=stale&type=invite");
    expect(decodeURIComponent(response.headers.get("Location")!)).toBe(
      "/login?error=Email link is invalid or has expired",
    );
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("goes to login, without an error, when the link carries nothing", async () => {
    for (const query of ["", "type=invite"]) {
      expect((await follow(query)).headers.get("Location")).toBe("/login");
    }
    expect(services.calls("supabase", "verify")).toHaveLength(0);
  });

  it("shows the reason Supabase gives in the redirect", async () => {
    const response = await follow("error_description=Signups%20%26%20invites%20closed");
    expect(response.headers.get("Location")).toBe("/login?error=Signups%20%26%20invites%20closed");
  });

  it.each(["https://evil.example/", "//evil.example/"])("never forwards to %s", async (next) => {
    const response = await follow(`token_hash=valid-token&type=magiclink&next=${encodeURIComponent(next)}`);
    expect(response.headers.get("Location")).toBe("/");
  });

  describe("with a one-time code", () => {
    const verifier = { Cookie: `${SESSION_COOKIE}-code-verifier=${encodeURIComponent(JSON.stringify("verifier"))}` };
    const exchanged = vi.fn();
    beforeEach(() => {
      exchanged.mockReset();
      services.use(
        http.post(`${SUPABASE_TEST_URL}/auth/v1/token`, async ({ request }) => {
          const body = (await request.clone().json()) as { auth_code?: string };
          exchanged(body);
          return body.auth_code === "good"
            ? HttpResponse.json(supabaseSession(TEST_USERS.user))
            : HttpResponse.json({ error_code: "flow_state_not_found", msg: "invalid flow state" }, { status: 404 });
        }),
      );
    });

    it("signs in and opens the page it was for", async () => {
      const response = await follow("code=good&next=/orders", verifier);
      expect(response.headers.get("Location")).toBe("/orders");
      expect(response.headers.get("Set-Cookie")).toMatch(SIGNED_IN);
      expect(exchanged).toHaveBeenCalledWith({ auth_code: "good", code_verifier: "verifier" });
    });

    it("sends an invited person to choose a password", async () => {
      expect((await follow("code=good&type=invite", verifier)).headers.get("Location")).toBe("/setup-password");
    });

    it("returns to login when the code was already used", async () => {
      const response = await follow("code=used&next=/orders", verifier);
      expect(response.headers.get("Location")).toMatch(/^\/login/);
      expect(response.headers.get("Set-Cookie") ?? "").not.toMatch(SIGNED_IN);
    });

    it("a password reset link offers a new password", async () => {
      // The link Settings > Reset password asks Supabase to send.
      const response = await follow("code=good&type=recovery", verifier);
      expect(response.headers.get("Location")).toBe("/setup-password");
    });

    it("says why a password reset link did not work", async () => {
      const response = await follow("code=used&type=recovery", verifier);
      expect(decodeURIComponent(response.headers.get("Location")!)).toMatch(/^\/login\?error=.*different browser/);
    });
  });
});

describe("choosing a password", () => {
  const PASSWORD = "a long enough password";
  const submit = (form: Record<string, string>, headers?: Record<string, string>) =>
    callAction(setupPassword.action, "/setup-password", {
      form: { name: "Nia New", password: PASSWORD, confirm_password: PASSWORD, ...form },
      headers,
    });
  const session = (user: Parameters<typeof supabaseSession>[0]) => {
    const { access_token, refresh_token } = supabaseSession(user);
    // The client decodes these itself, so the signature must at least be base64url.
    return { access_token: access_token.replace(/signature$/, "c2lnbmF0dXJl"), refresh_token };
  };

  it("accepts an invite session, saves the password and name, and signs in", async () => {
    const invited = staff.login();
    services.use(
      http.put(`${SUPABASE_TEST_URL}/auth/v1/user`, async ({ request }) => {
        expect(await request.clone().json()).toMatchObject({ password: PASSWORD, data: { name: "Nia New" } });
        return HttpResponse.json(supabaseSession(invited).user);
      }),
    );
    const response = await submit({ name: "  Nia New " }, staff.as(invited));
    expect(response.headers.get("Location")).toBe("/");
  });

  it("accepts the tokens the invite email puts in the page address", async () => {
    const response = await submit(session(TEST_USERS.outsider));
    expect(response.headers.get("Location")).toBe("/");
    expect(response.headers.get("Set-Cookie")).toMatch(SIGNED_IN);
    expect(services.calls("supabase", "updateUser")).toHaveLength(1);
  });

  it("stores the same password however the keyboard composed it", async () => {
    const decomposed = "cafe\u0301 cafe\u0301 cafe\u0301";
    await submit(
      { ...session(TEST_USERS.outsider), password: decomposed, confirm_password: "caf\u00e9 caf\u00e9 caf\u00e9" },
    );
    expect(services.calls("supabase", "updateUser")[0].body).toMatchObject({ password: "caf\u00e9 caf\u00e9 caf\u00e9" });
  });

  it.each([
    ["no name", { name: "  " }, "Name is required."],
    ["11 characters", { password: "elevenchars", confirm_password: "elevenchars" }, "Password must be at least 12 characters."],
    ["129 characters", { password: "x".repeat(129), confirm_password: "x".repeat(129) }, "Password must be no more than 128 characters."],
    ["a typo in the confirmation", { confirm_password: `${PASSWORD}.` }, "Passwords do not match."],
  ])("refuses %s", async (_name, form, error) => {
    const response = await submit({ ...session(TEST_USERS.outsider), ...form });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(services.calls("supabase", "updateUser")).toHaveLength(0);
  });

  it.each([
    ["nobody is signed in", {}, /Invalid or expired invite link/],
    ["the invite tokens are not valid", { access_token: "x.y.z", refresh_token: "stale" }, /request a new invite/],
  ])("changes nothing when %s", async (_name, form, error) => {
    const response = await submit(form);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(error);
    expect(services.calls("supabase", "updateUser")).toHaveLength(0);
  });

  it("does not pretend to succeed, or repeat Supabase's message, when saving fails", async () => {
    services.use(
      http.put(`${SUPABASE_TEST_URL}/auth/v1/user`, () =>
        HttpResponse.json({ msg: "internal detail" }, { status: 500 }),
      ),
    );
    const response = await submit(session(TEST_USERS.outsider));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to set up account. Please try again." });
  });

  it("says whether an invite session exists, and nothing about whose it is", async () => {
    const signedOut = await callLoader(setupPassword.loader, "/setup-password");
    expect(await signedOut.json()).toEqual({
      hasServerSession: false, firstTime: true, needsCurrentPassword: false,
    });
    const signedIn = await callLoader(setupPassword.loader, "/setup-password", { as: "user" });
    expect(await signedIn.json()).toEqual({
      hasServerSession: true, firstTime: false, needsCurrentPassword: true,
    });
  });

  describe("for someone who already has one", () => {
    const changes = () => services.calls("supabase", "updateUser").length;
    /** The marker the callback sets, as the browser sends it back. */
    const markerFrom = (response: Response) =>
      response.headers.getSetCookie().find((line) => line.startsWith("password-link="))!.split(";")[0];

    it("an open staff session cannot set a new password without knowing the current one", async () => {
      // Role changes ask for the password so that a borrowed session is not enough.
      const admin = await staff.add({ role: "Admin" });
      await submit({}, staff.as(admin));
      expect(changes()).toBe(0);

      const wrong = await submit({ current_password: "guess" }, staff.as(admin));
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toEqual({
        error: "Your current password is not correct.", needsCurrentPassword: true,
      });
      expect(changes()).toBe(0);

      const right = await submit({ current_password: TEST_USERS.user.password }, staff.as(TEST_USERS.user));
      expect(right.headers.get("Location")).toBe("/");
      expect(changes()).toBe(1);
    });

    it("the session's own tokens, sent as if from an invite, are not enough either", async () => {
      const { access_token, refresh_token } = session(TEST_USERS.admin);
      expect((await submit({ access_token, refresh_token })).status).toBe(400);
      expect(changes()).toBe(0);
    });

    it("stops guessing of the current password", async () => {
      const target = await staff.add();
      for (let i = 0; i < 5; i += 1) await submit({ current_password: "guess" }, staff.as(target));
      const blocked = await submit({ current_password: target.password }, staff.as(target));
      expect((await blocked.json()).error).toMatch(/Too many wrong passwords/);
      expect(changes()).toBe(0);
    });

    it.each(["recovery", "invite"])("a followed %s link is enough, once, and only for its own account", async (type) => {
      const arrived = await callLoader(callback.loader, `/auth/callback?token_hash=valid-token&type=${type}`);
      expect(arrived.headers.get("Location")).toBe("/setup-password");
      const setCookie = arrived.headers.getSetCookie().find((line) => line.startsWith("password-link="));
      expect(setCookie).toMatch(/Max-Age=1800; Path=\/setup-password; HttpOnly/);
      const link = markerFrom(arrived);
      const withLink = (user: Parameters<typeof staff.as>[0], cookie = link) => ({ Cookie: `${staff.as(user).Cookie}; ${cookie}` });

      const page = await callLoader(setupPassword.loader, "/setup-password", { headers: withLink(TEST_USERS.user) });
      expect(await page.json()).toMatchObject({ firstTime: false, needsCurrentPassword: false });
      expect((await submit({}, withLink(TEST_USERS.admin))).status).toBe(400);
      const forged = `password-link=${encodeURIComponent(`${Buffer.from(JSON.stringify({ userId: TEST_USERS.admin.id, expiresAt: Date.now() + 1e6 })).toString("base64")}.c2lnbmF0dXJl`)}`;
      expect((await submit({}, withLink(TEST_USERS.admin, forged))).status).toBe(400);
      expect(changes()).toBe(0);

      const saved = await submit({ name: "" }, withLink(TEST_USERS.user));
      expect(saved.headers.get("Location")).toBe("/");
      expect(markerFrom(saved)).toBe("password-link=");
      expect(changes()).toBe(1);
    });

    it("a followed link stops working after half an hour", async () => {
      const link = markerFrom(await callLoader(callback.loader, "/auth/callback?token_hash=valid-token&type=recovery"));
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 60_000 });
      try {
        const late = await submit({}, { Cookie: `${staff.as(TEST_USERS.user).Cookie}; ${link}` });
        expect((await late.json()).needsCurrentPassword).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["just now is enough", "otp", 60, true],
      ["an hour ago is not", "otp", 3600, false],
      ["with the password is not", "password", 60, false],
    ])("a session begun from a link in the page address %s", async (_name, method, age, enough) => {
      const { access_token, refresh_token } = session(TEST_USERS.dev);
      const [head, body, signature] = access_token.split(".");
      const claims = JSON.parse(Buffer.from(body, "base64url").toString());
      const amr = [{ method, timestamp: Math.floor(Date.now() / 1000) - age }];
      const token = [head, Buffer.from(JSON.stringify({ ...claims, amr })).toString("base64url"), signature].join(".");
      await submit({ access_token: token, refresh_token });
      expect(changes()).toBe(enough ? 1 : 0);
    });
  });

  it("an invited person who is still pending needs no current password", async () => {
    const invited = await staff.add({ status: "pending" });
    const page = await callLoader(setupPassword.loader, "/setup-password", { headers: staff.as(invited) });
    expect(await page.json()).toMatchObject({ firstTime: true, needsCurrentPassword: false });
  });

  describe("the strength check while typing", () => {
    const check = (password: string, ip: string) =>
      callAction(setupPassword.action, "/setup-password", {
        form: { intent: "checkPassword", password },
        headers: { "x-forwarded-for": ip },
      });

    it("warns about a leaked password and sends the breach service five hash characters only", async () => {
      const result = await (await check(PWNED_PASSWORD, "10.1.0.1")).json();
      expect(result).toMatchObject({ hibpChecked: true, isPwned: true, pwnedCount: 4211 });
      expect(result.warning).toMatch(/known data breaches/);
      expect(services.calls("hibp")[0].url).toMatch(/\/range\/[0-9A-F]{5}$/);
    });

    it("does not send a password that is too short anywhere", async () => {
      const result = await (await check("short", "10.1.0.2")).json();
      expect(result).toMatchObject({ hibpChecked: false, policyError: expect.stringMatching(/at least 12/) });
      expect(services.calls("hibp")).toHaveLength(0);
    });

    it("says so, rather than calling the password safe, when the breach service is down", async () => {
      services.use(http.get("https://api.pwnedpasswords.com/range/:prefix", () => HttpResponse.error()));
      expect(await (await check(PWNED_PASSWORD, "10.1.0.3")).json()).toMatchObject({
        hibpChecked: false,
        isPwned: false,
        warning: "Unable to verify breached-password status right now.",
      });
    });

    it("stops calling the breach service after 30 checks", async () => {
      for (let i = 0; i < 30; i += 1) expect((await check(PASSWORD, "10.1.0.4")).status).toBe(200);
      const blocked = await check(PASSWORD, "10.1.0.4");
      expect(blocked.status).toBe(429);
      expect(services.calls("hibp")).toHaveLength(30);
    });
  });
});
