import "~/test/route-stage";
import { desc, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { db } from "~/lib/db";
import { loginAuditLogs } from "~/lib/db/schema";
import * as login from "~/routes/login";
import * as actionItems from "~/routes/_protected.ActionItems";
import { staffDirectory } from "~/test/auth-staff";
import { mockServices } from "~/test/mocks/server";
import { TEST_USERS } from "~/test/mocks/users";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";

const services = mockServices();
const staff = staffDirectory(services);
beforeAll(seedStaff);

const signIn = (form: Record<string, string>, ip: string) =>
  callAction(login.action, "/login", { form, headers: { "x-forwarded-for": ip, "user-agent": "vitest" } });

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

describe("failed sign-ins", () => {
  const audit = (email: string) =>
    db
      .select()
      .from(loginAuditLogs)
      .where(eq(loginAuditLogs.email, email))
      .orderBy(desc(loginAuditLogs.createdAt));

  it("counts attempts down and records who tried from where", async () => {
    const { email, id, password } = await staff.add();
    const first = await signIn({ email, password: "wrong" }, "10.0.1.1, 172.16.0.1");
    expect(await first.json()).toEqual({
      error: "Invalid login credentials (4 attempts remaining)",
      remainingAttempts: 4,
    });
    expect(first.headers.get("Set-Cookie") ?? "").not.toMatch(/auth-token=base64/);
    await signIn({ email, password }, "10.0.1.1");

    expect(await audit(email)).toMatchObject([
      { success: true, userId: id, ipAddress: "10.0.1.1", userAgent: "vitest", failureReason: null },
      { success: false, userId: null, ipAddress: "10.0.1.1", userAgent: "vitest", failureReason: "Invalid login credentials" },
    ]);
  });

  it("starts the count again after a successful sign-in", async () => {
    const { email, password } = await staff.add();
    for (let round = 0; round < 2; round += 1) {
      for (let attempt = 0; attempt < 4; attempt += 1) await signIn({ email, password: "wrong" }, "10.0.1.2");
      expect((await signIn({ email, password }, "10.0.1.2")).status).toBe(302);
    }
  });

  it("says how long the block lasts, and records the blocked attempt as failed", async () => {
    const { email, password } = await staff.add();
    let last: Response | undefined;
    for (let attempt = 0; attempt < 5; attempt += 1) last = await signIn({ email, password: "wrong" }, "10.0.1.6");
    expect((await last!.json()).error).toBe("Invalid login credentials");
    const blocked = await signIn({ email, password }, "10.0.1.6");
    expect(await blocked.json()).toEqual({
      error: "Too many login attempts. Please try again in 30 minutes.",
      rateLimited: true,
    });
    expect((await audit(email))[0]).toMatchObject({ success: false, failureReason: "rate_limited", userAgent: "vitest" });
  });

  it("cannot be unblocked by changing the letter case of the email", async () => {
    const { email } = await staff.add();
    for (let attempt = 0; attempt < 5; attempt += 1) await signIn({ email, password: "wrong" }, "10.0.1.3");
    expect((await signIn({ email: email.toUpperCase(), password: "wrong" }, "10.0.1.3")).status).toBe(429);
    expect((await audit(email.toUpperCase()))[0]?.failureReason).toBe("rate_limited");
    await db.delete(loginAuditLogs).where(eq(loginAuditLogs.email, email.toUpperCase()));
  });

  it("does not lock a colleague out from another address", async () => {
    const { email, password } = await staff.add();
    for (let attempt = 0; attempt < 5; attempt += 1) await signIn({ email, password: "wrong" }, "10.0.1.4");
    expect((await signIn({ email, password }, "10.0.1.5")).status).toBe(302);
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
