// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import PortalInvitations from "~/routes/_protected.admin.users.invitations";
import PortalAccountAccess from "~/routes/_protected.admin.users.portal.$accountId";
import PortalUsers from "~/routes/_protected.admin.users.portal._index";
import { testUuid } from "~/test/ids";

vi.mock("~/lib/db", () => ({ db: {} }));
vi.mock("~/lib/auth.server", () => ({}));
vi.mock("~/lib/portal/readiness.server", () => ({}));

const accountId = testUuid(1);
const inviteId = testUuid(2);
const memberId = testUuid(3);
const path = `/admin/users/portal/${accountId}`;
const at = "2026-12-01T10:00:00.000Z";
const data = {
  account: { accountId, name: "North Mill", type: "vendor", suspendedAt: null as string | null, archived: false },
  members: [
    { id: memberId, email: "lee@example.org", createdAt: at, otherAccounts: [{ name: "North Mill", type: "customer" }] },
    { id: testUuid(4), email: "sam@example.org", createdAt: at, otherAccounts: [] },
  ],
  invitations: [{ id: inviteId, email: "ana@example.org", sentAt: null, expiresAt: "2999-01-01T00:00:00.000Z", expired: false }],
  changes: [{ id: testUuid(5), createdAt: at, accountId, action: "revoked", actorId: "staff-1", actorEmail: "admin@example.org", email: "kim@example.org", openOrders: ["SO-9"] }],
  openOrders: ["SO-1", "SO-2"],
  people: ["pat@example.org"],
  setupProblem: null as string | null,
};

afterEach(cleanup);

function show(loaderData = data, submit = vi.fn<(form: FormData) => Promise<unknown>>(async () => ({ ok: true }))) {
  const router = createMemoryRouter(
    [{
      id: "account",
      path: "/admin/users/portal/:accountId",
      Component: PortalAccountAccess,
      loader: () => loaderData,
      action: async ({ request }) => submit(await request.formData()),
    }],
    { initialEntries: [path], hydrationData: { loaderData: { account: loaderData } } },
  );
  render(<RouterProvider router={router} />);
  return submit;
}
const sent = (submit: ReturnType<typeof show>) => Object.fromEntries(submit.mock.calls[0][0]);

it("shows person, business, type and permissions before inviting", async () => {
  const submit = show();
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "pat@example.org" } });
  fireEvent.click(screen.getByRole("button", { name: "Review invitation" }));
  const dialog = within(screen.getByRole("dialog"));
  for (const text of ["pat@example.org", "North Mill", "vendor", /published job board/]) {
    expect(dialog.getByText(text)).toBeVisible();
  }
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Send invitation" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(sent(submit)).toEqual({ intent: "invite", email: "pat@example.org" });
  expect(screen.getByLabelText("Email")).toHaveValue("");
});

it("warns about unfinished orders and untouched accounts before revoking", async () => {
  const submit = show();
  expect(screen.getByText(/Also North Mill \(customer\)/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Revoke access for lee@example.org" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("2 unfinished orders")).toBeVisible();
  expect(dialog.getByRole("link", { name: "SO-1" })).toHaveAttribute("href", "/orders/SO-1");
  expect(dialog.getByText(/other accounts are not affected/)).toBeVisible();
  fireEvent.click(dialog.getByRole("button", { name: "Revoke access" }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(sent(submit)).toEqual({ intent: "revoke", id: memberId });
});

it("keeps the dialog open with the reason when a change is refused", async () => {
  show(data, vi.fn(async () => ({ ok: false, error: "This invitation is no longer open." })));
  fireEvent.click(screen.getByRole("button", { name: "Reissue invitation for ana@example.org" }));
  fireEvent.click(screen.getByRole("button", { name: "Send new link" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("no longer open");
  expect(screen.getByRole("dialog")).toBeVisible();
});

it("offers only restoring while suspended", () => {
  show({ ...data, account: { ...data.account, suspendedAt: at } });
  expect(screen.queryByLabelText("Email")).toBeNull();
  expect(screen.queryByRole("button", { name: /Reissue|Suspend/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Restore access" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("lee@example.org")).toBeVisible();
  expect(dialog.getByText("Anyone revoked individually stays revoked.")).toBeVisible();
});

it("lists people, invitations and suspended accounts", () => {
  const accounts = [
    { accountId, name: "North Mill", type: "vendor", suspendedAt: null, members: ["lee@example.org"], invited: ["ana@example.org"] },
    { accountId: testUuid(9), name: "South Mill", type: "customer", suspendedAt: at, members: [], invited: [] },
  ];
  const router = createMemoryRouter(
    [{ id: "list", path: "/admin/users/portal", Component: PortalUsers }],
    { initialEntries: ["/admin/users/portal"], hydrationData: { loaderData: { list: { search: "", setupProblem: null, truncated: false, accounts } } } },
  );
  render(<RouterProvider router={router} />);
  expect(screen.getByRole("link", { name: "North Mill" })).toHaveAttribute("href", path);
  expect(screen.getByText("Suspended")).toBeVisible();
  expect(screen.getByText(/ana@example.org/)).toHaveTextContent("Invited");
});

it("links back to Users and Portal users", () => {
  show();
  expect(screen.getByRole("link", { name: "Users" })).toHaveAttribute("href", "/admin/users");
  expect(screen.getByRole("link", { name: "Portal users" })).toHaveAttribute("href", "/admin/users/portal");
});

it("warns about portal setup before anyone is invited", () => {
  expect(show()).not.toHaveBeenCalled();
  expect(screen.queryByRole("note", { name: "Portal setup" })).toBeNull();
  cleanup();
  show({ ...data, setupProblem: "The portal is turned off. Set PORTAL_ORIGIN on the server." });
  const warning = screen.getByRole("note", { name: "Portal setup" });
  expect(within(warning).getByText("Portal invitations are unavailable")).toBeVisible();
  expect(within(warning).getByText(/Contact the person who manages Subtract/)).toBeVisible();
  const details = within(warning).getByText("Technical details").closest("details")!;
  const problem = within(details).getByText(/Set PORTAL_ORIGIN on the server\. Then restart the app\./);
  expect(details).not.toHaveAttribute("open");
  expect(problem).not.toBeVisible();
  // Nothing technical may sit outside the collapsed section.
  expect(within(warning).getAllByText(/PORTAL_|restart|docs\//)).toEqual([problem]);
  details.open = true;
  expect(problem).toBeVisible();
  expect(warning.compareDocumentPosition(screen.getByLabelText("Email"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});

it("lists unaccepted invitations with their account and a way to manage them", () => {
  const base = { accountId, name: "North Mill", type: "vendor", sentAt: at, expiresAt: at, canceledAt: null, accountStatus: null };
  const invitations = [
    { ...base, id: testUuid(5), email: "ana@example.org", status: "pending", accountStatus: "suspended", sentAt: null },
    { ...base, id: testUuid(6), email: "ben@example.org", status: "expired" },
    { ...base, id: testUuid(7), email: "cam@example.org", status: "canceled", canceledAt: at },
  ];
  const router = createMemoryRouter(
    [{ id: "invitations", path: "/admin/users/invitations", Component: PortalInvitations }],
    { initialEntries: ["/admin/users/invitations"], hydrationData: { loaderData: { invitations: { search: "", setupProblem: null, truncated: false, invitations } } } },
  );
  render(<RouterProvider router={router} />);
  const rows = within(screen.getByRole("list", { name: "Portal invitations" })).getAllByRole("listitem");
  expect(rows).toHaveLength(3);
  invitations.forEach(({ email, status }, index) => {
    expect(rows[index]).toHaveTextContent(email);
    expect(rows[index]).toHaveTextContent("North Mill (vendor)");
    expect(within(rows[index]).getByText(status)).toBeVisible();
    expect(within(rows[index]).getByRole("link", { name: `Manage ${email} at North Mill (vendor)` })).toHaveAttribute("href", path);
  });
  expect(rows[0]).toHaveTextContent("Account suspended");
  expect(rows[0]).toHaveTextContent("Email not confirmed as sent · Expires");
  expect(rows[2]).toHaveTextContent("Canceled 2026-12-01 10:00 UTC");
});
