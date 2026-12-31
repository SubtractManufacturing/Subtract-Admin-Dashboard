import { beforeEach, expect, it, vi } from "vitest";

// Database behavior is covered in staff-lifecycle.integration.test.ts.
const mocks = vi.hoisted(() => ({
  invite: vi.fn(),
  deleteAuthUser: vi.fn(),
  transaction: vi.fn(),
  find: vi.fn(),
  getUserById: vi.fn(),
}));
vi.mock("./db", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("./events", () => ({ createEvent: vi.fn() }));
vi.mock("./users", () => ({ getUserById: mocks.getUserById }));
vi.mock("./staff-lifecycle.server", () => ({
  findAuthUserByEmail: mocks.find,
  authUserName: () => null,
}));
vi.mock("./supabase.admin.server", () => ({
  createAdminClient: () => ({
    auth: { admin: { inviteUserByEmail: mocks.invite, deleteUser: mocks.deleteAuthUser } },
  }),
}));

import { inviteUser } from "./users.admin.server";

const ctx = { userId: "admin", userEmail: "admin@example.com" };
const invite = (confirmed?: string) => inviteUser("n@example.com", "http://x", ctx, confirmed);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.find.mockResolvedValue(null);
  mocks.invite.mockResolvedValue({ data: { user: { id: "new-id" } }, error: null });
  mocks.transaction.mockResolvedValue(true);
});

it("retries saving the pending row once", async () => {
  mocks.transaction.mockRejectedValueOnce(new Error("blip"));
  expect(await invite()).toEqual({ kind: "invited" });
  expect(mocks.transaction).toHaveBeenCalledTimes(2);
  expect(mocks.invite).toHaveBeenCalledOnce();
});

it("never deletes the Auth user when the row cannot be saved", async () => {
  mocks.transaction.mockRejectedValue(new Error("db down"));
  await expect(invite()).rejects.toThrow(/invite the user again/i);
  expect(mocks.deleteAuthUser).not.toHaveBeenCalled();
});

it.each([
  [{ status: 429, message: "slow down" }, /Too many invites/],
  [{ status: 422, code: "email_exists", message: "exists" }, /just changed/],
  [{ status: 500, message: "boom" }, /Invite failed: boom/],
])("saves nothing when Supabase refuses the invitation", async (error, message) => {
  mocks.invite.mockResolvedValue({ data: { user: null }, error });
  await expect(invite()).rejects.toThrow(message);
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it.each([
  ["active", /already staff/],
  ["disabled", /disabled/],
])("does not let an invitation change %s staff", async (status, message) => {
  mocks.find.mockResolvedValue({ id: "u1", email_confirmed_at: "2026-12-01" });
  mocks.getUserById.mockResolvedValue({ status, isArchived: false, role: "User" });
  await expect(invite("u1")).rejects.toThrow(message);
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it("stops before any change when sign-ins cannot be listed", async () => {
  mocks.find.mockRejectedValue(new Error("auth down"));
  await expect(invite()).rejects.toThrow("auth down");
  expect(mocks.invite).not.toHaveBeenCalled();
});
