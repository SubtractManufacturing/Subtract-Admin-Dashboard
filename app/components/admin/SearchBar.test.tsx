// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderInApp } from "~/test/components-harness";
import AdminSearchBar from "./SearchBar";

const box = () => screen.getByPlaceholderText("Search admin...");

describe("AdminSearchBar", () => {
  it.each([
    ["webhook", "RFQ Webhook", "/admin/rfq-intake"],
    ["discord", "Job Board", "/admin/job-board"],
    ["USERS", "Users", "/admin/users"],
  ])("finds %s and goes there", async (query, label, path) => {
    const { user } = renderInApp(<AdminSearchBar />);
    await user.type(box(), query);
    await user.click(screen.getByRole("button", { name: new RegExp(`^${label}`) }));
    expect(await screen.findByText(`Navigated to ${path}`)).toBeVisible();
  });

  it("says when nothing matches and stays quiet for spaces", async () => {
    const { user } = renderInApp(<AdminSearchBar />);
    await user.type(box(), "zzzz");
    expect(screen.getByText(/No results for .zzzz/)).toBeVisible();
    await user.clear(box());
    await user.type(box(), "  ");
    expect(screen.queryByText(/No results/)).not.toBeInTheDocument();
  });

  it("opens with Ctrl+K and closes with Escape or a click elsewhere", async () => {
    const { user } = renderInApp(<><AdminSearchBar /><p>Page</p></>);
    await user.keyboard("{Control>}k{/Control}");
    expect(box()).toHaveFocus();
    await user.type(box(), "email");
    expect(screen.getByRole("button", { name: /^Email/ })).toBeVisible();
    await user.click(screen.getByText("Page"));
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    await user.click(box());
    expect(screen.getByRole("button", { name: /^Email/ })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(box()).not.toHaveFocus();
  });
});
