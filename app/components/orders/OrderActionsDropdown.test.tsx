// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import OrderActionsDropdown from "./OrderActionsDropdown";

function setup(props: Partial<ComponentProps<typeof OrderActionsDropdown>> = {}) {
  const calls = {
    onClose: vi.fn(),
    onDuplicate: vi.fn(),
    onGenerateInvoice: vi.fn(),
    onGeneratePO: vi.fn(),
    onGeneratePackingSlip: vi.fn(),
    onManageTracking: vi.fn(),
    onManageVendor: vi.fn(),
    onSendOrderConfirmation: vi.fn(),
    onImportCheckoutAddresses: vi.fn(),
  };
  render(
    <>
      <p>Rest of the page</p>
      <OrderActionsDropdown
        isOpen
        hasVendor
        hasCustomer
        showOrderConfirmationInMenu
        showImportCheckoutAddresses
        {...calls}
        {...props}
      />
    </>,
  );
  return { ...calls, user: userEvent.setup() };
}
const action = (name: string) => screen.queryByRole("button", { name });

describe("OrderActionsDropdown", () => {
  it.each([
    ["Confirmation", "onSendOrderConfirmation"],
    ["Vendor", "onManageVendor"],
    ["PO", "onGeneratePO"],
    ["Invoice", "onGenerateInvoice"],
    ["Packing slip", "onGeneratePackingSlip"],
    ["Ship", "onManageTracking"],
    ["Addresses", "onImportCheckoutAddresses"],
    ["Duplicate", "onDuplicate"],
  ] as const)("%s does its own job once and closes the menu", async (name, handler) => {
    const { onClose, user, ...handlers } = setup();
    await user.click(action(name)!);
    for (const [key, spy] of Object.entries(handlers)) expect(spy, key).toHaveBeenCalledTimes(key === handler ? 1 : 0);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ["PO", { hasVendor: false }, "Purchase Orders require a vendor"],
    ["Invoice", { hasCustomer: false }, "Invoices require a customer"],
    ["Packing slip", { hasCustomer: false }, "Packing slips require a customer"],
    ["Confirmation", { orderConfirmationMenuDisabled: true }, /Customer confirmation is unavailable/],
    ["Addresses", { importCheckoutAddressesDisabled: true, importCheckoutAddressesTooltip: "Not paid yet" }, "Not paid yet"],
  ])("blocks %s and says why", (name, props, reason) => {
    setup(props);
    expect(action(name)).toBeDisabled();
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it("hides confirmation and address import unless the page asks for them", () => {
    setup({ showOrderConfirmationInMenu: false, showImportCheckoutAddresses: false });
    expect(action("Confirmation")).not.toBeInTheDocument();
    expect(action("Addresses")).not.toBeInTheDocument();
  });

  it("closes on a click elsewhere", async () => {
    const menu = setup();
    await menu.user.click(screen.getByText("Rest of the page"));
    expect(menu.onClose).toHaveBeenCalledOnce();
  });
});
