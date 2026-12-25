// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OrderLineItem } from "~/lib/db/schema";
import type { OrderWithRelations } from "~/lib/orders";
import type { QuoteWithRelations } from "~/lib/quotes";
import { renderInApp } from "~/test/components-harness";
import { stubPdfServer } from "~/test/components-pdf";
import GenerateInvoicePdfModal from "./GenerateInvoicePdfModal";
import GeneratePackingSlipPdfModal from "./GeneratePackingSlipPdfModal";
import GeneratePurchaseOrderPdfModal from "./GeneratePurchaseOrderPdfModal";

/** A customer known by name only: everything else is a hint in the editable preview. */
const order = (changes = {}) =>
  ({
    id: 5,
    orderNumber: "O-105",
    poNumber: "PO-77",
    customer: { displayName: "Acme" },
    vendor: { displayName: "Precision Shop" },
    totalPrice: "250.00",
    vendorPay: "100.00",
    createdAt: new Date("2026-03-02T17:00:00Z"),
    deliveryDate: new Date("2026-04-10T16:00:00Z"),
    notes: "Handle with care",
    ...changes,
  }) as unknown as OrderWithRelations;
const lineItems = [{ id: 1, partId: "p1", name: "Bracket", quantity: 2, unitPrice: "125.00" }] as unknown as OrderLineItem[];

let server: ReturnType<typeof stubPdfServer>;
beforeEach(() => {
  server = stubPdfServer();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(dialog: (props: { isOpen: boolean; onClose: () => void }) => ReactNode) {
  function Page() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open</button>
        {dialog({ isOpen: open, onClose: () => setOpen(false) })}
      </>
    );
  }
  const app = renderInApp(<Page />);
  return {
    ...app,
    preset: () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Preset" }),
    /** Generates and returns what ends up in the PDF. */
    generate: async () => {
      await app.user.click(screen.getByRole("button", { name: "Generate PDF" }));
      await waitFor(() => expect(server.requests).toHaveLength(1));
      return server.requests[0];
    },
  };
}
const invoice = (entity: OrderWithRelations | QuoteWithRelations, initialPresetId?: "paid" | "order_confirmation") =>
  setup((props) => <GenerateInvoicePdfModal {...props} entity={entity} lineItems={lineItems} initialPresetId={initialPresetId} />);
const purchaseOrder = (changes = {}) =>
  setup((props) => <GeneratePurchaseOrderPdfModal {...props} order={order(changes)} lineItems={lineItems} />);
/** Clicks into a field and leaves it without typing. */
const visit = (field: HTMLElement) =>
  act(() => {
    field.dispatchEvent(new FocusEvent("focus"));
    field.dispatchEvent(new FocusEvent("blur"));
  });

describe("generating an invoice", () => {
  it("posts to the order with the chosen preset", async () => {
    const page = invoice(order());
    await page.user.selectOptions(page.preset(), "Paid");
    const { url, form, html } = await page.generate();
    expect(url).toMatch(/^\/orders\/O-105\?/);
    expect(form.get("intent")).toBe("generateInvoice");
    expect(form.get("presetId")).toBe("paid");
    expect(html.body).toHaveTextContent("Paid in full");
  });

  it("is titled as a confirmation, and starts from the requested preset each time it opens", async () => {
    const page = invoice(order(), "order_confirmation");
    expect(screen.getByRole("dialog", { name: "Generate Order Confirmation PDF" })).toBeInTheDocument();
    await page.user.selectOptions(page.preset(), "Paid");
    await page.user.click(screen.getByRole("button", { name: "Cancel" }));
    await page.user.click(screen.getByRole("button", { name: "Open" }));
    expect(page.preset()).toHaveValue("order_confirmation");
  });

  it("invoices a quote at the quote's address, never as an order confirmation", async () => {
    const quote = { id: 3, quoteNumber: "Q-9", customer: { displayName: "Acme" }, total: "88.00" } as unknown as QuoteWithRelations;
    const page = invoice(quote, "order_confirmation");
    expect(page.preset()).toHaveValue("default");
    expect(screen.queryByRole("option", { name: "Order Confirmation" })).not.toBeInTheDocument();
    expect((await page.generate()).url).toMatch(/^\/quotes\/3\?/);
  });

  it("leaves unfilled email and phone hints out of the PDF", async () => {
    const { html } = await invoice(order()).generate();
    expect(html.body.textContent).not.toMatch(/Email|Phone/);
  });

  it.fails("BUG: a customer without addresses gets the words 'Billing Address' and 'Shipping Address' in the PDF", async () => {
    const { html } = await invoice(order()).generate();
    expect(html.body.textContent).not.toMatch(/Billing Address|Shipping Address/);
  });

  it.fails("BUG: an order without notes prints the hint 'Additional notes or payment instructions...'", async () => {
    const { html } = await invoice(order({ notes: null })).generate();
    expect(html.body).not.toHaveTextContent("Additional notes or payment instructions...");
  });

  it.fails("BUG: clicking into Amount Paid without changing it removes the row from the PDF", async () => {
    const page = invoice(order());
    visit(screen.getByText("Amount Paid").nextElementSibling as HTMLElement);
    const { html } = await page.generate();
    expect(html.body).toHaveTextContent("Amount Paid");
  });
});

describe("generating a purchase order", () => {
  it("posts to the order and warns when no delivery date is set", async () => {
    const page = purchaseOrder({ deliveryDate: null });
    expect(screen.getByText(/No delivery date is set on this order/)).toBeVisible();
    const { url, form, html } = await page.generate();
    expect(url).toMatch(/^\/orders\/O-105\?/);
    expect(form.get("intent")).toBe("generatePurchaseOrder");
    expect(html.body).toHaveTextContent("Delivery DateTBD");
    expect(html.body).not.toHaveTextContent("No delivery date is set");
  });

  it("does not warn when there is a date", () => {
    purchaseOrder();
    expect(screen.queryByText(/No delivery date is set/)).not.toBeInTheDocument();
  });

  it.fails("BUG: clicking into 'Print?' without changing it removes the cell from the table", async () => {
    const page = purchaseOrder();
    visit(screen.getByText("Yes"));
    const { html } = await page.generate();
    expect(html.querySelectorAll("tbody tr:first-child td")).toHaveLength(6);
  });
});

describe("generating a packing slip", () => {
  it("sends the preset and drops the part notes hint but keeps the quantity", async () => {
    const page = setup((props) => <GeneratePackingSlipPdfModal {...props} order={order()} lineItems={lineItems} />);
    await page.user.selectOptions(page.preset(), "No images");
    const { url, form, html } = await page.generate();
    expect(url).toMatch(/^\/orders\/O-105\?/);
    expect(form.get("intent")).toBe("generatePackingSlip");
    const cells = Array.from(html.querySelectorAll("tbody td"), (cell) => cell.textContent?.trim());
    expect(cells).toEqual(["Bracket", "", "2", ""]);
  });
});
