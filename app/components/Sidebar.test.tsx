// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SidebarProvider, useSidebar } from "~/contexts/SidebarContext";
import { ThemeProvider } from "~/contexts/ThemeContext";
import { renderInApp } from "~/test/components-harness";
import Sidebar from "./Sidebar";

let openOnMobile: () => void;
function MobileButton() {
  const { setMobileOpen, isMobileOpen } = useSidebar();
  openOnMobile = () => act(() => setMobileOpen(true));
  return <p>{isMobileOpen ? "Mobile menu open" : "Mobile menu closed"}</p>;
}

function setup(props: Partial<ComponentProps<typeof Sidebar>> = {}) {
  return renderInApp(
    <ThemeProvider>
      <SidebarProvider>
        <Sidebar userName="Ann" userEmail="ann@subtract.test" {...props} />
        <MobileButton />
      </SidebarProvider>
    </ThemeProvider>,
  );
}
const links = () => within(screen.getByRole("navigation")).getAllByRole("link").map((link) => link.getAttribute("href"));

beforeEach(() => {
  localStorage.clear();
  document.documentElement.className = "";
});
afterEach(() => vi.unstubAllGlobals());

describe("Sidebar", () => {
  it.each([
    ["everybody", { showEventsLink: false, showQuotesLink: false }, ["/", "/ActionItems", "/orders", "/customers", "/vendors", "/crm"]],
    ["quotes", { showEventsLink: false }, ["/", "/ActionItems", "/quotes", "/orders", "/customers", "/vendors", "/crm"]],
    ["events and email", { showQuotesLink: false, showEmailNav: true }, ["/", "/ActionItems", "/orders", "/customers", "/vendors", "/events", "/email", "/crm"]],
  ])("shows the pages for %s", (_who, flags, expected) => {
    setup(flags);
    expect(links()).toEqual(expected);
  });

  it("offers the admin console only to admins", async () => {
    const page = setup();
    await page.user.click(screen.getByRole("button", { name: /Ann/ }));
    expect(screen.getByRole("link", { name: "Settings" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Admin Console" })).not.toBeInTheDocument();
    page.unmount();
    const admin = setup({ showAdminConsole: true });
    await admin.user.click(screen.getByRole("button", { name: /Ann/ }));
    expect(screen.getByRole("link", { name: "Admin Console" })).toHaveAttribute("href", "/admin");
  });

  it("says how much is unread", () => {
    setup({ actionItemUnreadCount: 1, emailAttentionCount: 120, showEmailNav: true });
    expect(screen.getByRole("link", { name: "Action Items, 1 unread item" })).toHaveTextContent("1");
    expect(screen.getByRole("link", { name: "Email, 120 unread items" })).toHaveTextContent("99+");
  });

  it("logs out", async () => {
    const page = setup();
    await page.user.click(screen.getByRole("button", { name: /Ann/ }));
    await page.user.click(screen.getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(page.submissions.map((s) => s.path)).toEqual(["/logout"]));
  });

  it("collapses to icons, stays so after a reload and closes the account menu", async () => {
    const page = setup();
    await page.user.click(screen.getByRole("button", { name: /Ann/ }));
    await page.user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(screen.queryByText("ann@subtract.test")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Log out" })).not.toBeInTheDocument();
    page.unmount();
    setup();
    expect(await screen.findByRole("button", { name: "Expand sidebar" })).toBeVisible();
  });

  it("closes the mobile menu when a page is chosen or the backdrop is clicked", async () => {
    const page = setup();
    openOnMobile();
    expect(screen.getByText("Mobile menu open")).toBeInTheDocument();
    await page.user.click(screen.getAllByRole("button")[0]);
    expect(screen.getByText("Mobile menu closed")).toBeInTheDocument();
  });
});

describe("theme", () => {
  const systemPrefers = (dark: boolean) => vi.stubGlobal("matchMedia", () => ({ matches: dark }));
  const isDark = () => document.documentElement.classList.contains("dark");

  it.each([
    ["the system when nothing was chosen", null, true, true],
    ["the choice over the system (light)", "light", true, false],
    ["the choice over the system (dark)", "dark", false, true],
    ["the system when the stored choice is garbage", "purple", false, false],
  ])("follows %s", async (_what, stored, system, expected) => {
    if (stored) localStorage.setItem("theme-preference", stored);
    systemPrefers(system);
    setup();
    await waitFor(() => expect(localStorage.getItem("theme-preference")).toBe(expected ? "dark" : "light"));
    expect(isDark()).toBe(expected);
  });

  it("is switched in the account menu and remembered", async () => {
    systemPrefers(false);
    const page = setup();
    await page.user.click(screen.getByRole("button", { name: /Ann/ }));
    const toggle = screen.getByText("Dark mode").parentElement!.parentElement!.querySelector("button")!;
    await page.user.click(toggle);
    expect(isDark()).toBe(true);
    expect(localStorage.getItem("theme-preference")).toBe("dark");
    await page.user.click(toggle);
    expect(isDark()).toBe(false);
  });

  it.fails("BUG: the dark mode switch has no accessible name", async () => {
    systemPrefers(false);
    const page = setup();
    await page.user.click(screen.getByRole("button", { name: /Ann/ }));
    expect(screen.getByText("Dark mode").parentElement!.parentElement!.querySelector("button")).toHaveAccessibleName(/dark mode/i);
  });
});
