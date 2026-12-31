import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  managers: vi.fn(),
  saved: vi.fn(),
  insert: vi.fn(),
  createEvent: vi.fn(),
}));
vi.mock("./events", () => ({ createEvent: mocks.createEvent }));
vi.mock("./db", () => {
  const tx = {
    execute: async () => undefined,
    select: () => ({ from: () => ({ where: () => ({ limit: mocks.managers }) }) }),
    insert: () => ({
      values: (row: unknown) => {
        mocks.insert(row);
        return { onConflictDoUpdate: () => ({ returning: mocks.saved }) };
      },
    }),
  };
  return { db: { transaction: (work: (t: typeof tx) => unknown) => work(tx) } };
});

import {
  bootstrapStaff,
  findAuthUserByEmail,
  parseStaffSyncArgs,
} from "./staff-lifecycle.server";

const confirmed = { id: "u1", email: "ana@example.org", email_confirmed_at: "2026-12-01" };
function project(...pages: object[][]) {
  const listUsers = vi.fn(async ({ page }: { page: number }) => ({
    data: { users: pages[page - 1] ?? [] },
    error: null,
  }));
  return { auth: { admin: { listUsers } } } as never;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.managers.mockResolvedValue([]);
  mocks.saved.mockResolvedValue([{ id: "u1" }]);
});

it("only refreshes unless one person and a role are named", () => {
  expect(parseStaffSyncArgs([])).toBeNull();
  expect(parseStaffSyncArgs(["--bootstrap-staff", "Ana@Example.org", "--role", "Dev"])).toEqual({
    email: "ana@example.org",
    role: "Dev",
  });
  for (const args of [
    ["--create-missing"],
    ["--bootstrap-staff"],
    ["--bootstrap-staff", "ana@example.org"],
    ["--bootstrap-staff", "ana@example.org", "--role", "User"],
    ["--bootstrap-staff", "everyone", "--role", "Admin"],
    ["--role", "Admin"],
    ["ana@example.org"],
  ])
    expect(() => parseStaffSyncArgs(args), args.join(" ")).toThrow();
});

it("bootstraps the named person and nobody else", async () => {
  const others = [{ id: "v1", email: "vendor@example.org", email_confirmed_at: "2026-12-01" }];
  expect(await bootstrapStaff(project(others, [confirmed]), confirmed.email, "Admin")).toBe("u1");
  expect(mocks.insert.mock.calls.map(([row]) => [row.id, row.role, row.status])).toEqual([
    ["u1", "Admin", "active"],
  ]);
  expect(mocks.createEvent).toHaveBeenCalledOnce();
});

it("refuses an unknown or unconfirmed sign-in and disabled or removed staff", async () => {
  await expect(bootstrapStaff(project(), confirmed.email, "Admin")).rejects.toThrow(/No confirmed/);
  const unconfirmed = { ...confirmed, email_confirmed_at: undefined };
  await expect(bootstrapStaff(project([unconfirmed]), confirmed.email, "Admin")).rejects.toThrow(
    /No confirmed/,
  );
  expect(mocks.insert).not.toHaveBeenCalled();
  mocks.saved.mockResolvedValue([]);
  await expect(bootstrapStaff(project([confirmed]), confirmed.email, "Admin")).rejects.toThrow(
    /disabled or removed/,
  );
});

it("matches one whole address and refuses an ambiguous one", async () => {
  const near = { id: "u2", email: "ana@example.org.evil.test" };
  expect(await findAuthUserByEmail(project([near], [confirmed]), " ANA@example.org ")).toBe(confirmed);
  expect(await findAuthUserByEmail(project([near]), "ana@example.org")).toBeNull();
  await expect(
    findAuthUserByEmail(project([confirmed, { ...confirmed, id: "u3" }]), confirmed.email),
  ).rejects.toThrow(/More than one/);
});
