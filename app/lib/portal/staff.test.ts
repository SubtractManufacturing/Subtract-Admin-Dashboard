import { beforeEach, expect, it, vi } from "vitest";
import { findStaffSignIn } from "./staff.server";

// Real Drizzle SQL against scripted results.
const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("~/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: drizzle(query) };
});

const rows = (...found: [id: string, status: string, joinedPortal: boolean][]) =>
  query.mockResolvedValue({ rows: found });
beforeEach(() => query.mockReset());

it.each([
  ["nobody", [], null],
  ["active staff", [["lee", "active", true]], { userId: "lee", state: "active" }],
  ["pending staff", [["lee", "pending", false]], { userId: "lee", state: "unfinished" }],
  ["a portal user invited as staff", [["lee", "pending", true]], null],
  [
    "two records with one address",
    [["old", "pending", false], ["lee", "active", false]],
    { userId: "lee", state: "active" },
  ],
] as [string, [string, string, boolean][], unknown][])("classifies %s", async (_name, found, expected) => {
  rows(...found);
  expect(await findStaffSignIn({ userId: "lee" })).toEqual(expected);
});

it("ignores removed staff, and matches an address in any case", async () => {
  rows();
  await findStaffSignIn({ email: "Lee@Mill.test" });
  await findStaffSignIn({ userId: "lee" });
  const [[byEmail, emailParams], [byId, idParams]] = query.mock.calls;
  expect(byEmail).toContain('lower("users"."email") = ');
  expect(byId).toContain('"users"."id" = ');
  expect(emailParams).toEqual(["lee@mill.test", false, "active", "pending"]);
  expect(idParams).toEqual(["lee", false, "active", "pending"]);
  // Any membership counts, even a revoked one: it means they have a password.
  expect(byId).toContain('"portal_memberships"."user_id" = "users"."id"');
  expect(byId).not.toContain("revoked_at");
});
