import "~/test/route-stage";
import { beforeAll, describe, expect, it } from "vitest";

import * as login from "~/routes/login";
import * as actionItems from "~/routes/_protected.ActionItems";
import { mockServices } from "~/test/mocks/server";
import { TEST_USERS } from "~/test/mocks/users";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";

const services = mockServices();
beforeAll(seedStaff);

const signIn = (form: Record<string, string>, ip: string) =>
  callAction(login.action, "/login", { form, headers: { "x-forwarded-for": ip } });

describe("signing in", () => {
  it("sets the session cookie and sends staff to the page they asked for", async () => {
    const { email, password } = TEST_USERS.user;
    const response = await signIn({ email, password, next: "/orders?status=open" }, "10.0.0.1");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/orders?status=open");
    expect(response.headers.get("Set-Cookie")).toContain("sb-supabase-auth-token=");
    expect(services.calls("supabase", "token:password")).toHaveLength(1);
  });

  it("never redirects off-site after sign-in", async () => {
    const { email, password } = TEST_USERS.user;
    for (const next of ["https://evil.example/", "//evil.example/", "javascript:alert(1)"]) {
      const response = await signIn({ email, password, next }, "10.0.0.2");
      expect(response.headers.get("Location"), next).toBe("/");
    }
  });

  it("blocks further attempts after repeated wrong passwords, even with the right one", async () => {
    const email = TEST_USERS.dev.email;
    let last: Response | undefined;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      last = await signIn({ email, password: "wrong" }, "10.0.0.3");
      expect(last.status).toBe(400);
    }
    const blocked = await signIn({ email, password: TEST_USERS.dev.password }, "10.0.0.3");
    expect(blocked.status).toBe(429);
    expect(services.calls("supabase", "token:password")).toHaveLength(5);
  });
});

describe("the staff gate on a protected route", () => {
  it("lets an active staff member in", async () => {
    const response = await callLoader(actionItems.loader, "/ActionItems", { as: "user" });
    expect(response.status).toBe(200);
  });

  it("sends an anonymous visitor to login", async () => {
    const response = await callLoader(actionItems.loader, "/ActionItems");
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^\/login\?next=/);
  });

  it("signs out a valid Supabase login that has no staff row", async () => {
    const response = await callLoader(actionItems.loader, "/ActionItems", { as: "outsider" });
    expect(response.headers.get("Location")).toMatch(/^\/login\?error=/);
    expect(services.calls("supabase", "logout")).toHaveLength(1);
  });
});
