// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import AdminDashboard from "~/routes/_protected.admin._index";
import UsersIndexRoute from "~/routes/_protected.admin.users._index";
import AdminSearchBar from "./SearchBar";
import AdminSidebar from "./Sidebar";
import UsersTabs from "./UsersTabs";

vi.mock("~/lib/db", () => ({ db: {} }));
vi.mock("~/lib/auth.server", () => ({}));
vi.mock("~/lib/users.admin.server", () => ({}));

afterEach(cleanup);

function show(path: string, Component: React.ComponentType, loaderData: unknown = null) {
  const router = createMemoryRouter([{ id: "page", path: "*", Component }], {
    initialEntries: [path],
    hydrationData: { loaderData: { page: loaderData } },
  });
  render(<RouterProvider router={router} />);
  return router;
}

it.each([
  ["/admin/users", "Users"],
  ["/admin/users/staff-1", "Users"],
  ["/admin/users/portal", "Users"],
  ["/admin/users/portal/shop-1", "Users"],
  ["/admin/users/invitations", "Users"],
  ["/admin/access-history", "Access History"],
])("highlights one sidebar entry at %s", (path, label) => {
  show(path, AdminSidebar);
  expect(screen.queryByRole("link", { name: "Portal Access" })).toBeNull();
  const active = screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page");
  expect(active.map((link) => link.textContent)).toEqual([label]);
});

it("links the three tabs and marks the current one", () => {
  show("/admin/users/portal", () => <UsersTabs current="portal" />);
  const links = within(screen.getByRole("navigation", { name: "Users" })).getAllByRole("link");
  expect(links.map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("aria-current")])).toEqual([
    ["Staff", "/admin/users", null],
    ["Portal users", "/admin/users/portal", "page"],
    ["Invitations", "/admin/users/invitations", null],
  ]);
});

it.each([
  ["portal access", "Portal users", "/admin/users/portal"],
  ["expired", "Invitations", "/admin/users/invitations"],
  ["invite staff", "Invite staff", "/admin/users"],
])("finds %s in the admin search", (query, label, to) => {
  const router = show("/admin", AdminSearchBar);
  fireEvent.change(screen.getByPlaceholderText("Search admin..."), { target: { value: query } });
  fireEvent.click(screen.getByText(label));
  expect(router.state.location.pathname).toBe(to);
});

it("offers one Users tile beside Access History", () => {
  show("/admin", AdminDashboard, { version: "1", environment: "test" });
  expect(screen.getByRole("link", { name: /^Users/ })).toHaveAttribute("href", "/admin/users");
  expect(screen.getByRole("link", { name: /^Access History/ })).toHaveAttribute("href", "/admin/access-history");
  expect(screen.queryByText("Portal Access")).toBeNull();
});

it("keeps the staff list and its invitation under the Staff tab", () => {
  const users = [{ id: "staff-1", email: "sam@example.org", name: "Sam", role: "User", status: "pending", createdAt: "2026-12-01T10:00:00.000Z" }];
  show("/admin/users", UsersIndexRoute, { users });
  expect(screen.getByRole("link", { name: "Staff" })).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("heading", { name: "Staff (1)" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Invite staff" }));
  fireEvent.change(screen.getByPlaceholderText("name@company.com"), { target: { value: "new@example.org" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect(within(screen.getByRole("dialog")).getByText(/verify it's you/)).toBeVisible();
});
