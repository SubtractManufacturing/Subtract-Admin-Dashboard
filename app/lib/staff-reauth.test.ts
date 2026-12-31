import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ createClient: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));
vi.mock("./env.server", () => ({ getEnv: (name: string) => name, requireEnv: (name: string) => name }));

import { confirmStaffPassword } from "./staff-reauth.server";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.createClient.mockReturnValue({
    auth: { signInWithPassword: mocks.signIn, signOut: mocks.signOut },
  });
  mocks.signOut.mockResolvedValue({ error: null });
});

it("checks the password on an isolated client and ends only that session", async () => {
  mocks.signIn.mockResolvedValue({ error: null });
  expect(await confirmStaffPassword("ana@example.org", "right")).toBe(true);
  expect(mocks.createClient).toHaveBeenCalledExactlyOnceWith("SUPABASE_URL", "SUPABASE_ANON_KEY", {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
  expect(mocks.signIn).toHaveBeenCalledExactlyOnceWith({ email: "ana@example.org", password: "right" });
  expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
});

it("normalizes the password as setup does", async () => {
  mocks.signIn.mockResolvedValue({ error: null });
  await confirmStaffPassword("ana@example.org", "cafe\u0301 \uFF11");
  expect(mocks.signIn).toHaveBeenCalledWith({ email: "ana@example.org", password: "caf\u00e9 1" });
});

it("refuses a wrong password, with no session to end", async () => {
  mocks.signIn.mockResolvedValue({ error: { message: "Invalid login credentials" } });
  expect(await confirmStaffPassword("ana@example.org", "wrong")).toBe(false);
  expect(mocks.signOut).not.toHaveBeenCalled();
});

it("still confirms the password when ending the temporary session fails", async () => {
  mocks.signIn.mockResolvedValue({ error: null });
  mocks.signOut.mockResolvedValue({ error: { status: 503 } });
  expect(await confirmStaffPassword("ana@example.org", "right")).toBe(true);
});
