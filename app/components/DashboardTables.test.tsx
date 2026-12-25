// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { useLocation } from "@remix-run/react";
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Order, Quote } from "~/lib/dashboard";
import { renderInApp } from "~/test/components-harness";
import OrdersTable from "./OrdersTable";
import QuotesTable from "./QuotesTable";

const quote = {
  id: 7, quote_number: "Q-7", customer_id: 3, customer_name: "Acme", status: "Sent", quantity: 4, total_price: "1234.5",
  valid_until: "2026-04-01T12:00:00Z", created_at: "2026-03-01T12:00:00Z",
} as unknown as Quote;
const order = {
  id: 9, order_number: "O-9", customer_id: null, customer_name: "Walk-in", vendor_id: 4, vendor_name: "Precision", status: "Waiting_For_Shop_Selection",
  quantity: 2, po_amount: null, delivery_date: null, created_at: "2026-03-01T12:00:00Z",
} as unknown as Order;

const Address = () => <p>Search: {useLocation().search}</p>;
const cells = () => within(screen.getAllByRole("row")[1]).getAllByRole("cell").map((cell) => cell.textContent);

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe("dashboard tables", () => {
  it("lists a quote with its amount and dates", () => {
    renderInApp(<QuotesTable quotes={[quote]} />);
    expect(cells()).toEqual(["Q-7", "Acme", "Sent", "4", "$1,234.50", "04/01/2026", "03/01/2026"]);
    expect(screen.getByRole("link", { name: "Acme" })).toHaveAttribute("href", "/customers/3");
  });

  it("lists an order, with dashes for what is not known and no link to an unknown customer", () => {
    renderInApp(<OrdersTable orders={[order]} />);
    expect(cells()).toEqual(["O-9", "Walk-in", "Precision", "Waiting for Shop Selection", "2", "--", "--", "03/01/2026"]);
    expect(screen.queryByRole("link", { name: "Walk-in" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Precision" })).toHaveAttribute("href", "/vendors/4");
  });

  it.each([
    ["In_Production", "In Production"],
    ["In_Inspection", "In Inspection"],
    ["Completed", "Completed"],
  ])("writes the status %s as %s", (status, text) => {
    renderInApp(<OrdersTable orders={[{ ...order, status } as Order]} />);
    expect(cells()[3]).toBe(text);
  });

  describe.each([
    ["quotes", <QuotesTable key="q" quotes={[quote]} />, "Sent", "/quotes/7", "quotesLimit"],
    ["orders", <OrdersTable key="o" orders={[order]} />, "Waiting for Shop Selection", "/orders/O-9", "ordersLimit"],
  ])("%s", (_name, table, somewhereInRow, href, limitParam) => {
    it("opens the record from the row, or in a new tab with Ctrl or the middle button", async () => {
      const open = vi.fn();
      vi.stubGlobal("open", open);
      const { user } = renderInApp(table);
      const row = screen.getByText(somewhereInRow);
      fireEvent.click(row, { ctrlKey: true });
      fireEvent(row, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
      expect(open.mock.calls.map(([url]) => url)).toEqual([href, href]);
      await user.click(row);
      expect(await screen.findByText(`Navigated to ${href}`)).toBeVisible();
    });

    it("shows cards when chosen, which open by keyboard, and remembers it", async () => {
      const page = renderInApp(table);
      await page.user.click(screen.getByRole("button", { name: "Card view" }));
      expect(screen.queryByRole("table")).not.toBeInTheDocument();
      page.unmount();
      const again = renderInApp(table);
      (await screen.findByText(somewhereInRow)).closest<HTMLElement>('[role="button"]')!.focus();
      await again.user.keyboard("{Enter}");
      expect(await screen.findByText(`Navigated to ${href}`)).toBeVisible();
    });

    it("changes how many are shown without losing other choices, and ignores a made-up number", async () => {
      const { user } = renderInApp(<>{table}<Address /></>, { initialEntry: `/?tab=mine&${limitParam}=9999` });
      expect(screen.getByRole("radio", { name: "10" })).toBeChecked();
      await user.click(screen.getByRole("radio", { name: "25" }));
      expect(await screen.findByText(`Search: ?tab=mine&${limitParam}=25`)).toBeVisible();
      expect(screen.getByRole("radio", { name: "25" })).toBeChecked();
    });
  });
});
