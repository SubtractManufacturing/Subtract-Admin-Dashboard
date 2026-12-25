// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import QuoteActionsDropdown from "./QuoteActionsDropdown";

type Props = ComponentProps<typeof QuoteActionsDropdown>;

function setup(props: Partial<Props> = {}) {
  const calls = {
    onClose: vi.fn(),
    onReviseQuote: vi.fn(),
    onDuplicate: vi.fn(),
    onCalculatePricing: vi.fn(),
    onDownloadFiles: vi.fn(),
    onGeneratePdf: vi.fn(),
    onGenerateInvoice: vi.fn(),
    onReceivePo: vi.fn(),
  };
  function Page() {
    const toggle = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={toggle}>Actions</button>
        <p>Rest of the page</p>
        <QuoteActionsDropdown isOpen quoteStatus="Draft" excludeRef={toggle} {...calls} {...props} />
      </>
    );
  }
  render(<Page />);
  return { ...calls, user: userEvent.setup() };
}
const action = (name: string) => screen.queryByRole("button", { name });

describe("QuoteActionsDropdown", () => {
  it.each([
    { status: "RFQ", calculate: true, revise: false, receivePo: false },
    { status: "Draft", calculate: true, revise: false, receivePo: false },
    { status: "Sent", calculate: false, revise: true, receivePo: true },
    { status: "Accepted", calculate: false, revise: false, receivePo: false },
    { status: "Rejected", calculate: false, revise: true, receivePo: false },
    { status: "Dropped", calculate: false, revise: true, receivePo: false },
    { status: "Expired", calculate: false, revise: true, receivePo: false },
  ])("offers what a quote in $status allows", ({ status, calculate, revise, receivePo }) => {
    setup({ quoteStatus: status });
    expect(!!action("Calculate")).toBe(calculate);
    expect(!!action("Revise Quote")).toBe(revise);
    expect(!!action("Receive PO")).toBe(receivePo);
  });

  it.each([
    ["Calculate", "onCalculatePricing", "Draft"],
    ["Revise Quote", "onReviseQuote", "Sent"],
    ["Download", "onDownloadFiles", "Draft"],
    ["Quote", "onGeneratePdf", "Draft"],
    ["Invoice", "onGenerateInvoice", "Draft"],
    ["Receive PO", "onReceivePo", "Sent"],
    ["Duplicate", "onDuplicate", "Draft"],
  ] as const)("%s does its own job once and closes the menu", async (name, handler, quoteStatus) => {
    const { onClose, user, ...handlers } = setup({ quoteStatus, hasCustomer: true });
    await user.click(action(name)!);
    for (const [key, spy] of Object.entries(handlers)) expect(spy, key).toHaveBeenCalledTimes(key === handler ? 1 : 0);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("has no invoice without a customer and no second download while one runs", () => {
    setup({ hasCustomer: false, isDownloading: true });
    expect(action("Invoice")).toBeDisabled();
    expect(action("Downloading...")).toBeDisabled();
  });

  it("explains why an acknowledgment cannot be sent", () => {
    setup({ quoteReceivedDisabledReason: "Customer has no email" });
    expect(action("Quote received")).toBeDisabled();
    expect(action("Quote received")).toHaveAttribute("title", "Customer has no email");
  });

  it("does not send a second acknowledgment while the first is on its way", () => {
    setup({ onQuoteReceived: vi.fn(), isQuoteReceivedSending: true });
    expect(action("Quote received")).toBeDisabled();
  });

  it("closes on a click elsewhere but leaves its own toggle button to the page", async () => {
    const menu = setup();
    await menu.user.click(screen.getByRole("button", { name: "Actions" }));
    expect(menu.onClose).not.toHaveBeenCalled();
    await menu.user.click(screen.getByText("Rest of the page"));
    expect(menu.onClose).toHaveBeenCalledOnce();
  });
});
