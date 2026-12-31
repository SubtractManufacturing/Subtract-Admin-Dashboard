// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  confirmStaffPassword: vi.fn(),
  inviteUser: vi.fn(),
  removeStaff: vi.fn(),
  enableUser: vi.fn(),
  getUserById: vi.fn(),
}));
vi.mock("~/lib/auth.server", () => ({
  requireAuth: mocks.requireAuth,
  withAuthHeaders: (response: Response) => response,
}));
vi.mock("~/lib/staff-reauth.server", () => ({ confirmStaffPassword: mocks.confirmStaffPassword }));
vi.mock("~/lib/users.admin.server", () => ({
  inviteUser: mocks.inviteUser,
  removeStaff: mocks.removeStaff,
  enableUser: mocks.enableUser,
}));
vi.mock("~/lib/users", () => ({ getUserById: mocks.getUserById }));
vi.mock("~/lib/events", () => ({}));

import StaffPage, { action as staffAction } from "~/routes/_protected.admin.users._index";
import { action as personAction } from "~/routes/_protected.admin.users.$userId";

const email = "vendor@example.org";
const confirmation = { userId: "u1", hasSignIn: true, wasStaff: false, role: "User" };

function post(fields: Record<string, string>) {
  return new Request("http://localhost/admin/users", {
    method: "POST",
    body: new URLSearchParams(fields),
  });
}
const callStaff = (fields: Record<string, string>) =>
  staffAction({ request: post(fields), params: {}, context: {} });
const callPerson = (fields: Record<string, string>) =>
  personAction({ request: post(fields), params: { userId: "u1" }, context: {} });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireAuth.mockResolvedValue({
    user: { id: "admin" },
    userDetails: { email: "admin@example.org", role: "Admin" },
    headers: new Headers(),
  });
  mocks.confirmStaffPassword.mockResolvedValue(true);
  mocks.getUserById.mockResolvedValue({ id: "u1", role: "User", status: "active", isArchived: false });
});
afterEach(cleanup);

it("asks before granting, and passes on only the confirmed person", async () => {
  mocks.inviteUser.mockResolvedValueOnce({ kind: "confirm", confirmation });
  const asked = await callStaff({ intent: "inviteUser", email, password: "pw" });
  expect(await asked.json()).toEqual({ confirmation: { ...confirmation, email } });
  expect(mocks.inviteUser.mock.calls[0][3]).toBeUndefined();

  mocks.inviteUser.mockResolvedValueOnce({ kind: "granted" });
  const granted = await callStaff({
    intent: "inviteUser", email, password: "pw", confirmedUserId: "u1",
  });
  expect(await granted.json()).toEqual({ success: true, message: expect.stringMatching(/No email was sent/) });
  expect(mocks.inviteUser.mock.calls[1][3]).toBe("u1");
});

it("changes nothing without the admin's password or role", async () => {
  mocks.confirmStaffPassword.mockResolvedValue(false);
  const invite = { intent: "inviteUser", email, password: "bad", confirmedUserId: "u1" };
  const remove = { intent: "removeStaff", password: "bad" };
  expect((await callStaff(invite)).status).toBe(403);
  expect((await callPerson(remove)).status).toBe(403);
  mocks.confirmStaffPassword.mockResolvedValue(true);
  mocks.requireAuth.mockResolvedValue({
    user: { id: "staff" },
    userDetails: { email: "staff@example.org", role: "User" },
    headers: new Headers(),
  });
  expect((await callStaff(invite)).status).toBe(403);
  expect((await callPerson(remove)).status).toBe(403);
  expect(mocks.inviteUser).not.toHaveBeenCalled();
  expect(mocks.removeStaff).not.toHaveBeenCalled();
});

it("checks the password exactly as sign-in does, spaces included", async () => {
  mocks.confirmStaffPassword.mockResolvedValue(false);
  // Sign-in folds look-alike characters, here a fullwidth "A", but never trims.
  const password = "  \uFF21 pass phrase  ";
  await callStaff({ intent: "inviteUser", email, password });
  await callPerson({ intent: "removeStaff", password });
  const checked = ["admin@example.org", "  A pass phrase  "];
  expect(mocks.confirmStaffPassword.mock.calls).toEqual([checked, checked]);
});

it("removes staff access and returns to the list", async () => {
  const response = await callPerson({ intent: "removeStaff", password: "pw" });
  expect(response.headers.get("Location")).toBe("/admin/users");
  expect(mocks.removeStaff).toHaveBeenCalledWith("u1", expect.objectContaining({ userId: "admin" }));
});

it("shows who gets access and as what before the second submission", async () => {
  const submit = vi.fn(async (form: FormData) =>
    form.get("confirmedUserId")
      ? { success: true, message: "done" }
      : { confirmation: { ...confirmation, email } },
  );
  const router = createMemoryRouter(
    [{
      id: "staff", path: "/", Component: StaffPage,
      loader: () => ({ users: [] }),
      action: async ({ request }) => submit(await request.formData()),
    }],
    { hydrationData: { loaderData: { staff: { users: [] } } } },
  );
  render(<RouterProvider router={router} />);
  fireEvent.click(screen.getByRole("button", { name: "Invite staff" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByRole("textbox"), { target: { value: email } });
  fireEvent.click(dialog.getByRole("button", { name: "Continue" }));
  fireEvent.change(screen.getByRole("dialog").querySelector("[name=password]")!, {
    target: { value: "pw" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "Send Invite" }));

  const grant = await dialog.findByRole("button", { name: "Give Staff Access" });
  expect(screen.getByRole("dialog")).toHaveTextContent(/staff access as User right away/);
  fireEvent.click(grant);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(Object.fromEntries(submit.mock.calls[1][0])).toEqual({
    intent: "inviteUser", email, password: "pw", confirmedUserId: "u1",
  });
  expect(screen.getByRole("status")).toHaveTextContent("done");
});
