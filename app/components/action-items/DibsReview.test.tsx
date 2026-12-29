// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import ActionItems from "~/routes/_protected.ActionItems";

vi.mock("~/components/SearchHeader", () => ({ default: () => null }));
vi.mock("~/lib/auth.server", () => ({}));
vi.mock("~/lib/action-items.server", () => ({}));
vi.mock("~/lib/vendor-portal/updates.server", () => ({}));

it("sends an employee reply for the selected vendor report", async () => {
  const item = {
    id: crypto.randomUUID(),
    type: "vendor_report",
    title: "Vendor delay on order SO-42",
    description: "Shop A · Can we ship Friday?",
    entityId: "SO-42",
    isUnread: true,
  };
  const submitted = vi.fn();
  const router = createMemoryRouter([
    {
      path: "/",
      Component: ActionItems,
      loader: () => ({
        items: submitted.mock.calls.length ? [] : [item],
        role: "User",
      }),
      action: async ({ request }) => {
        submitted(Object.fromEntries(await request.formData()));
        return null;
      },
    },
  ]);
  render(<RouterProvider router={router} />);
  expect(
    await screen.findByRole("link", { name: "Open order" }),
  ).toHaveAttribute("href", "/orders/SO-42");
  fireEvent.click(screen.getByText("Reply to shop"));
  fireEvent.change(screen.getByLabelText("Reply to reporting shop"), {
    target: { value: "Yes, thank you" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Send reply and resolve" }),
  );
  expect(await screen.findByText("No active Action Items.")).toBeVisible();
  expect(submitted).toHaveBeenCalledWith({
    intent: "reply",
    actionItemId: item.id,
    reply: "Yes, thank you",
  });
});

it.each(["User", "Admin"])(
  "offers %s the exact Dibs review and clears it on refresh",
  async (role) => {
    let pending = true;
    const item = {
      id: crypto.randomUUID(),
      type: "dibs_review",
      title: "Dibs on order SO-42",
      description: "Shop A is waiting for approval.",
      entityId: "SO-42",
      isUnread: true,
    };
    const router = createMemoryRouter([
      {
        path: "/",
        loader: () => ({ items: pending ? [item] : [], role }),
        Component: ActionItems,
      },
    ]);
    render(<RouterProvider router={router} />);
    expect(
      await screen.findByRole("link", { name: "Review dibs" }),
    ).toHaveAttribute("href", "/orders/SO-42?reviewDibs=" + item.id);
    expect(screen.getByText(item.description)).toBeVisible();
    expect(screen.getByRole("button", { name: "Mark read" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Delete|Resolve/ })).toBeNull();
    pending = false;
    fireEvent.focus(window);
    expect(await screen.findByText("No active Action Items.")).toBeVisible();
  },
);
