// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ updateUser: vi.fn(), requestRecoveryEmail: vi.fn() }));
const user = { id: "u1", email: "ana@example.org" };
const userDetails = { ...user, name: "Ana", role: "User" };
vi.mock("~/lib/auth.server", () => ({
  requireAuth: async () => ({ user, userDetails }),
  withAuthHeaders: (response: Response) => response,
}));
vi.mock("~/lib/supabase.server", () => ({
  createServerClient: () => ({
    supabase: { auth: { updateUser: mocks.updateUser } },
    headers: new Headers(),
  }),
}));
vi.mock("~/lib/staff-password.server", () => ({ requestRecoveryEmail: mocks.requestRecoveryEmail }));
vi.mock("~/lib/config.server", () => ({}));
vi.mock("~/lib/featureFlags", () => ({ FEATURE_FLAGS: {} }));
vi.mock("~/lib/developerSettings", () => ({}));
vi.mock("~/lib/customers", () => ({}));
vi.mock("~/lib/vendors", () => ({}));

import Settings, { action } from "~/routes/_protected.settings";

async function post(fields: Record<string, string>) {
  const request = new Request("http://localhost/settings", {
    method: "POST",
    body: new URLSearchParams(fields),
  });
  const response = (await action({ request, params: {}, context: {} })) as Response;
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.updateUser.mockResolvedValue({ data: {}, error: null });
});
afterEach(cleanup);

it.each(["other@example.org", ""])("refuses a changed email %j and saves nothing", async (email) => {
  const { status, body } = await post({ intent: "updateProfile", name: "New", email });
  expect(status).toBe(400);
  expect(body).toEqual({ error: "Your email cannot be changed here." });
  expect(mocks.updateUser).not.toHaveBeenCalled();
});

it.each<Record<string, string>>([{}, { email: user.email }])("saves the name alone, given %j", async (extra) => {
  const { body } = await post({ intent: "updateProfile", name: "New", ...extra });
  expect(body).toEqual({ success: true });
  expect(mocks.updateUser).toHaveBeenCalledExactlyOnceWith({ data: { name: "New", full_name: "New" } });
});

it("reports a failed save even when the error mentions email", async () => {
  mocks.updateUser.mockResolvedValue({ data: {}, error: { message: "Email rate limit exceeded" } });
  const { status, body } = await post({ intent: "updateProfile", name: "New" });
  expect(status).toBe(400);
  expect(body.error).toMatch(/Failed to update profile/);
});

it("still sends a password reset to the signed-in address", async () => {
  mocks.requestRecoveryEmail.mockResolvedValue(true);
  expect((await post({ intent: "resetPassword" })).body).toMatchObject({ success: true });
  expect(mocks.requestRecoveryEmail).toHaveBeenCalledExactlyOnceWith(user.email);
});

it("shows the email read-only and leaves it out of the form", () => {
  const data = { user, userDetails, message: null, appConfig: {}, featureFlags: [] };
  const router = createMemoryRouter([{ id: "settings", path: "/", Component: Settings }], {
    hydrationData: { loaderData: { settings: data } },
  });
  const { container } = render(<RouterProvider router={router} />);
  const email = container.querySelector<HTMLInputElement>("input[type=email]")!;
  expect([email.value, email.readOnly, email.name]).toEqual([user.email, true, ""]);
  expect(container.querySelector<HTMLInputElement>("input[name=name]")!.readOnly).toBe(false);
});
