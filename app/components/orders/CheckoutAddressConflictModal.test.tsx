// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import CheckoutAddressConflictModal from "./CheckoutAddressConflictModal";

type Props = ComponentProps<typeof CheckoutAddressConflictModal>;

const preview = {
  quoteId: 7,
  chooseBilling: true,
  chooseShipping: true,
  choosePhone: true,
  stripeBillingText: "1 Paid St",
  stripeShippingText: "2 Paid Dock",
  stripePhone: "555-0001",
  onFileBillingText: "9 Old St",
  onFileShippingText: null,
  onFilePhone: "555-0009",
} as unknown as NonNullable<Props["preview"]>;

function setup(props: Partial<Props> = {}) {
  const handlers = { onClose: vi.fn(), onConfirm: vi.fn(), onRetry: vi.fn() };
  const ui = (changes: Partial<Props> = {}) => (
    <CheckoutAddressConflictModal open phase="conflict" preview={preview} {...handlers} {...props} {...changes} />
  );
  const view = render(ui());
  return { ...handlers, user: userEvent.setup(), change: (changes: Partial<Props>) => view.rerender(ui(changes)) };
}
const option = (name: RegExp) => screen.getByRole("radio", { name });
const confirm = () => screen.getByRole("button", { name: "Confirm" });

describe("CheckoutAddressConflictModal", () => {
  it("chooses nothing by itself and confirms only when every difference is settled", async () => {
    const page = setup();
    for (const radio of screen.getAllByRole("radio")) expect(radio).not.toBeChecked();
    await page.user.click(option(/From checkout:\s*1 Paid St/));
    await page.user.click(option(/On file:\s*—/));
    expect(confirm()).toBeDisabled();
    await page.user.click(option(/On file:\s*555-0009/));
    await page.user.click(confirm());
    expect(page.onConfirm).toHaveBeenCalledExactlyOnceWith({
      billingChoice: "checkout",
      shippingChoice: "on_file",
      phoneChoice: "on_file",
    });
  });

  it("asks only about the sections that differ", async () => {
    const page = setup({ preview: { ...preview, chooseBilling: false, choosePhone: false } });
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    await page.user.click(option(/2 Paid Dock/));
    await page.user.click(confirm());
    expect(page.onConfirm).toHaveBeenCalledWith({ shippingChoice: "checkout" });
  });

  it("keeps the choices while the page refreshes, and forgets them for another quote or after closing", async () => {
    const page = setup();
    await page.user.click(option(/1 Paid St/));
    page.change({ preview: { ...preview } });
    expect(option(/1 Paid St/)).toBeChecked();
    page.change({ preview: { ...preview, quoteId: 8 } });
    expect(option(/1 Paid St/)).not.toBeChecked();
    await page.user.click(option(/1 Paid St/));
    page.change({ open: false });
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
    page.change({ open: true });
    expect(option(/1 Paid St/)).not.toBeChecked();
  });

  it("cannot be confirmed again while the choices are saved", () => {
    setup({ phase: "submitting_choices" });
    expect(screen.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    expect(screen.getByText("Updating customer record").closest("li")).toHaveAttribute("aria-current", "step");
  });

  it("marks the step it is working on", () => {
    setup({ phase: "working", progressStep: "comparing", orderScoped: true });
    const current = screen.getAllByRole("listitem").filter((item) => item.getAttribute("aria-current") === "step");
    expect(current.map((item) => item.textContent)).toEqual(["Comparing order addresses and customer phone"]);
  });

  it("says what was imported", async () => {
    const page = setup({ phase: "success", summary: { billingUpdated: true, phoneUpdated: true } });
    expect(screen.getByText("Imported billing address, phone from the latest payment checkout.")).toBeVisible();
    await page.user.click(screen.getByRole("button", { name: "Done" }));
    expect(page.onClose).toHaveBeenCalledOnce();
  });

  it("shows why an import failed and can try again", async () => {
    const page = setup({ phase: "error", errorMessage: "No paid checkout found" });
    expect(screen.getByText("No paid checkout found")).toBeVisible();
    await page.user.click(screen.getByRole("button", { name: "Try again" }));
    expect(page.onRetry).toHaveBeenCalledOnce();
  });

  it.fails("BUG: choosing an address throws keyboard focus out of the question", async () => {
    const page = setup();
    await page.user.click(option(/1 Paid St/));
    expect(option(/1 Paid St/)).toHaveFocus();
  });

  it.fails("BUG: the overlay is not announced as a dialog", () => {
    setup();
    expect(screen.getByRole("dialog", { name: "Import addresses from quote payment" })).toBeInTheDocument();
  });
});
