// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OrderLineItem, Part } from "~/lib/db/schema";
import type { OrderWithRelations } from "~/lib/orders";
import type { QuoteWithRelations } from "~/lib/quotes";
import { InvoicePdfTemplate } from "./InvoicePdfTemplate";
import { PackingSlipPdfTemplate } from "./PackingSlipPdfTemplate";
import { PurchaseOrderPdfTemplate } from "./PurchaseOrderPdfTemplate";

const customer = {
  displayName: "Acme",
  contactName: "Ann Buyer",
  email: "ann@acme.test",
  phone: "555-0100",
  paymentTerms: "Net 45",
  billingAddressLine1: "1 Ledger Way",
  billingCity: "Muncie",
  billingState: "IN",
  billingPostalCode: "47302",
  billingCountry: "US",
  shippingAddressLine1: "9 Dock Rd",
  shippingAddressLine2: "Bay 4",
  shippingCity: "Toronto",
  shippingState: "ON",
  shippingPostalCode: "M5V 1A1",
  shippingCountry: "CA",
};
const vendor = {
  displayName: "Precision Shop",
  contactName: "Vic Vendor",
  email: "vic@shop.test",
  phone: "555-0200",
  shippingAddressLine1: "77 Mill St",
  shippingCity: "Gary",
  shippingState: "IN",
  shippingPostalCode: "46401",
  shippingCountry: "US",
};
const baseOrder = {
  id: 5,
  orderNumber: "O-105",
  poNumber: " PO-77 ",
  customer,
  vendor,
  totalPrice: "1234.50",
  vendorPay: "700.00",
  createdAt: new Date("2026-03-02T17:00:00Z"),
  deliveryDate: new Date("2026-04-10T16:00:00Z"),
  notes: "Handle with care",
};
const order = (changes = {}) => ({ ...baseOrder, ...changes }) as unknown as OrderWithRelations;
const parts = [
  { id: "p1", partName: "Bracket", material: "6061", tolerance: "±0.005", finishing: "Anodized", notes: "Deburr", thumbnailUrl: "https://cdn.test/p1.png" },
] as Part[];
const line = (changes: object) =>
  ({ id: 1, partId: null, name: null, description: null, notes: null, quantity: 1, unitPrice: "0", ...changes }) as unknown as OrderLineItem;
const lines = [
  line({ id: 1, partId: "p1", name: "Left bracket", quantity: 3, unitPrice: "400.50" }),
  line({ id: 2, name: "Expedite fee", description: "Two days faster", quantity: 1, unitPrice: "83.00" }),
  line({ id: 3, name: "Loyalty discount", quantity: 1, unitPrice: "-50.00" }),
];

const show = (ui: ReactElement) => render(ui).container;
/** What a reader sees, without the stylesheet the templates carry. */
const visibleText = (ui: ReactElement) => {
  const page = show(ui);
  page.querySelectorAll("style").forEach((style) => style.remove());
  return page.textContent;
};
/** Text of the block under a heading or beside a label. */
const block = (heading: string | RegExp) => screen.getByRole("heading", { name: heading }).parentElement!;
const beside = (label: string) => screen.getByText(label, { selector: "span" }).parentElement!.textContent!.replace(label, "");
const rows = () => screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell").map((c) => c.textContent));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-05T17:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const RealDateTimeFormat = Intl.DateTimeFormat;
/** Sets the browser's zone. Changing process.env.TZ would do nothing in the worker threads Stryker uses. */
function browserIn(timeZone: string) {
  vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locale, options) {
    return new RealDateTimeFormat(locale, { timeZone, ...options });
  } as typeof Intl.DateTimeFormat);
}
beforeEach(() => browserIn("America/New_York"));

describe("invoice", () => {
  it("shows the customer every line, the amounts and the dates", () => {
    show(<InvoicePdfTemplate entity={order()} lineItems={lines} parts={parts} />);
    expect(rows()).toEqual([
      ["Left bracket", "3", "$400.50", "$1,201.50"],
      ["Notes:Deburr"],
      ["Expedite fee", "1", "$83.00", "$83.00"],
      ["Notes:Two days faster"],
      ["Loyalty discount", "1", "-$50.00", "-$50.00"],
    ]);
    expect(beside("Subtotal")).toBe("$1,234.50");
    expect(beside("Amount Paid")).toBe("$0.00");
    expect(beside("Amount Due")).toBe("$1,234.50");
    expect(beside("Invoice Number")).toBe("O-105");
    expect(beside("PO Number")).toBe("PO-77");
    expect(beside("Invoice Date")).toBe("March 5, 2026");
    expect(beside("Delivery Date")).toBe("April 10, 2026");
    expect(beside("Payment Terms")).toBe("Net 45");
    expect(block("Notes")).toHaveTextContent("Handle with care");
  });

  it("prints lines that add up to the amount due when a unit price is rounded", () => {
    show(<InvoicePdfTemplate entity={order()} lineItems={[line({ name: "Pin", quantity: 1000, unitPrice: "1.23", totalPrice: "1234.50" })]} />);
    expect(rows()).toEqual([["Pin", "1000", "$1.23", "$1,234.50"]]);
    expect(beside("Amount Due")).toBe("$1,234.50");
  });

  it("never prints a line's internal notes, which the accepted quote passes on", () => {
    const text = visibleText(
      <InvoicePdfTemplate entity={order()} lineItems={[line({ name: "Bracket", notes: "Vendor charges us $40" })]} parts={parts} />,
    );
    expect(text).toContain("Bracket");
    expect(text).not.toContain("Vendor charges us");
  });

  it("never prints the target price from a website request", () => {
    show(<InvoicePdfTemplate entity={order()} lineItems={[line({ partId: "p1", name: "Bracket", description: "Target price: 12.5" })]} parts={parts} />);
    expect(rows()[1]).toEqual(["Notes:Deburr"]);
  });

  it("shows nothing due once paid, and drops the order's own notes", () => {
    show(<InvoicePdfTemplate entity={order()} lineItems={lines} presetId="paid" />);
    expect(beside("Subtotal")).toBe("$1,234.50");
    expect(beside("Amount Paid")).toBe("$1,234.50");
    expect(beside("Amount Due")).toBe("$0.00");
    expect(beside("Payment Terms")).toBe("Paid in full");
    expect(block("Notes")).toHaveTextContent("Thank you for your payment");
    expect(block("Notes")).not.toHaveTextContent("Handle with care");
  });

  it("puts billing and shipping addresses under the right party", () => {
    show(<InvoicePdfTemplate entity={order()} />);
    expect(block("Bill To:")).toHaveTextContent(
      /Acme.*Ann Buyer.*ann@acme\.test.*555-0100.*1 Ledger Way.*Muncie, IN 47302$/,
    );
    expect(block("Ship To:")).toHaveTextContent(/9 Dock Rd.*Bay 4.*Toronto, ON M5V 1A1.*CA$/);
    expect(block("Bill To:")).not.toHaveTextContent("Dock");
  });

  it("never tells the customer who makes the parts or what the vendor is paid", () => {
    const text = visibleText(<InvoicePdfTemplate entity={order()} lineItems={lines} parts={parts} editable />);
    expect(text).not.toMatch(/700\.00|Precision Shop|Vic Vendor|vic@shop/);
  });

  it("invoices a quote under its number and total", () => {
    const quote = { id: 3, quoteNumber: "Q-9", customer, total: "88.00" } as unknown as QuoteWithRelations;
    show(<InvoicePdfTemplate entity={quote} />);
    expect(beside("Invoice Number")).toBe("Q-9");
    expect(beside("PO Number")).toBe("N/A");
    expect(beside("Amount Due")).toBe("$88.00");
  });

  it("prints a quote line's own total when it does not divide evenly", () => {
    const quote = { id: 3, quoteNumber: "Q-9", customer, total: "100.00" } as unknown as QuoteWithRelations;
    show(<InvoicePdfTemplate entity={quote} lineItems={[line({ name: "Plate", quantity: 3, unitPrice: "33.33", totalPrice: "100.00" })]} />);
    expect(rows()).toEqual([["Plate", "3", "$33.33", "$100.00"]]);
  });

  it("confirms an order as still unpaid, with its own wording instead of the order's notes", () => {
    show(<InvoicePdfTemplate entity={order()} presetId="order_confirmation" />);
    expect(beside("Amount Paid")).toBe("$0.00");
    expect(beside("Amount Due")).toBe("$1,234.50");
    expect(beside("Payment Terms")).toBe("Net 45");
    expect(block("Notes")).toHaveTextContent(/We've received your purchase order.*Payment is still due$/);
  });

  // "placeholder-text" is what the PDF dialog looks for when it removes hints nobody filled in.
  it("clears a hint while it is edited, restores it when left empty and keeps what was typed", () => {
    show(<InvoicePdfTemplate entity={order({ poNumber: null })} editable />);
    const po = screen.getByText("N/A");
    expect(po).toHaveClass("placeholder-text");
    fireEvent.focus(po);
    expect(po).toHaveTextContent(/^$/);
    fireEvent.blur(po);
    expect(po).toHaveTextContent(/^N\/A$/);
    expect(po).toHaveClass("placeholder-text");

    fireEvent.focus(po);
    po.textContent = "PO-5";
    fireEvent.blur(po);
    expect(po).not.toHaveClass("placeholder-text");
    fireEvent.focus(po);
    expect(po).toHaveTextContent(/^PO-5$/);
    po.textContent = " ";
    fireEvent.blur(po);
    expect(po).toHaveTextContent(/^N\/A$/);
    expect(po).toHaveClass("placeholder-text");
  });

  it("treats a real PO number and a paid amount as content, not as hints", () => {
    show(<InvoicePdfTemplate entity={order()} presetId="paid" editable />);
    const po = screen.getByText("PO-77");
    expect(po).not.toHaveClass("placeholder-text");
    fireEvent.focus(po);
    fireEvent.blur(po);
    expect(po).toHaveTextContent(/^PO-77$/);
    expect(po).not.toHaveClass("placeholder-text");
    const paid = screen.getByText("Amount Paid").nextElementSibling!;
    fireEvent.focus(paid);
    fireEvent.blur(paid);
    expect(paid).toHaveTextContent("$1,234.50");
    expect(paid).not.toHaveClass("placeholder-text");
  });

  it("starts treating the paid amount as a hint after switching from paid to the default invoice", () => {
    const { rerender } = render(<InvoicePdfTemplate key="a" entity={order()} presetId="paid" editable />);
    rerender(<InvoicePdfTemplate key="a" entity={order()} presetId="default" editable />);
    const paid = screen.getByText("Amount Paid").nextElementSibling!;
    fireEvent.focus(paid);
    expect(paid).toHaveTextContent(/^$/);
    fireEvent.blur(paid);
    expect(paid).toHaveTextContent("$0.00");
  });

  it("makes up no date for an order that has none", () => {
    show(<InvoicePdfTemplate entity={order({ deliveryDate: null })} />);
    expect(beside("Delivery Date")).not.toMatch(/\d{4}/);
  });

  it("falls back to usable names and zero amounts", () => {
    show(
      <InvoicePdfTemplate
        entity={order({ customer: null, totalPrice: null, notes: null })}
        lineItems={[line({ partId: "p1", unitPrice: null, quantity: 2 }), line({ id: 2, quantity: null })]}
        parts={parts}
      />,
    );
    expect(block("Bill To:")).toHaveTextContent("Customer Name");
    expect(beside("Amount Due")).toBe("$0.00");
    expect(rows()).toEqual([["Bracket", "2", "$0.00", "$0.00"], ["Notes:Deburr"], ["Item", "0", "$0.00", "$0.00"]]);
    expect(block("Notes")).toHaveTextContent(/^Notes$/);
  });
});

describe("packing slip", () => {
  it("lists only shippable parts, with quantities and no prices", () => {
    const text = visibleText(
      <PackingSlipPdfTemplate
        order={order()}
        parts={parts}
        lineItems={[...lines, line({ id: 4, partId: "p2", name: "Additional Services", quantity: 1 }), line({ id: 5, partId: "p1", quantity: 8 })]}
      />,
    );
    const content = rows();
    expect(content.map((cells) => cells[1])).toEqual(["Left bracket", "Bracket"]);
    expect(content.map((cells) => cells[3])).toEqual(["3", "8"]);
    expect(text).not.toMatch(/\$|700|1234|1,234|Precision Shop|Expedite/);
  });

  it("carries order and PO number, date and both addresses", () => {
    show(<PackingSlipPdfTemplate order={order()} />);
    expect(beside("Order #")).toBe("O-105");
    expect(beside("PO #")).toBe("PO-77");
    expect(beside("Date")).toBe("March 5, 2026");
    expect(block("Bill To:")).toHaveTextContent(/Acme - Ann Buyer.*1 Ledger Way.*Muncie, IN 47302$/);
    expect(block("Ship To:")).toHaveTextContent(/9 Dock Rd.*Bay 4.*Toronto, ON M5V 1A1, CA$/);
  });

  it("leaves out the PO number when the customer gave none", () => {
    show(<PackingSlipPdfTemplate order={order({ poNumber: "  " })} />);
    expect(screen.queryByText("PO #")).not.toBeInTheDocument();
  });

  it("shows part pictures unless the preset leaves them out", () => {
    const withImages = show(<PackingSlipPdfTemplate order={order()} lineItems={lines} parts={parts} />);
    expect(withImages.querySelector('img[src="https://cdn.test/p1.png"]')).not.toBeNull();
    cleanup();
    const without = show(<PackingSlipPdfTemplate order={order()} lineItems={lines} parts={parts} presetId="no_images" />);
    expect(without.querySelector('img[src="https://cdn.test/p1.png"]')).toBeNull();
    expect(rows()[0][0]).toBe("Left bracket");
  });
});

describe("purchase order for the vendor", () => {
  it("lists the parts to make with their specs and what the shop is paid", () => {
    show(<PurchaseOrderPdfTemplate order={order()} lineItems={lines} parts={parts} />);
    expect(rows()).toEqual([
      ["Left bracket", "3", "6061", "±0.005", "Anodized", "Yes"],
      ["Notes:Deburr"],
    ]);
    expect(beside("Total Amount")).toBe("$700.00");
    expect(beside("PO Number")).toBe("O-105");
    expect(beside("Issue Date")).toBe("March 2, 2026");
    expect(beside("Delivery Date")).toBe("April 10, 2026");
    expect(block("To: Vendor / Shop")).toHaveTextContent(/Precision Shop.*Vic Vendor.*vic@shop\.test.*77 Mill St.*Gary, IN 46401$/);
  });

  it("never shows the vendor what the customer pays", () => {
    const text = visibleText(<PurchaseOrderPdfTemplate order={order()} lineItems={lines} parts={parts} editable />);
    expect(text).not.toMatch(/1,?234\.50|400\.50|1,?201\.50|83\.00|Expedite|discount/i);
  });

  it("never shows the vendor a line's internal notes or the customer's target price", () => {
    const text = visibleText(
      <PurchaseOrderPdfTemplate
        order={order()}
        lineItems={[line({ partId: "p1", name: "Bracket", description: "Target price: 12.5", notes: "Customer pays $40" })]}
        parts={[{ ...parts[0], notes: "Target price: 12.5\nDeburr" }]}
        editable
      />,
    );
    expect(text).toContain("Deburr");
    expect(text).not.toMatch(/Target price|Customer pays/);
  });

  it("shows no total while the vendor's pay is not agreed, and TBD without a date", () => {
    show(<PurchaseOrderPdfTemplate order={order({ vendorPay: null, deliveryDate: null })} />);
    expect(screen.queryByText("Total Amount")).not.toBeInTheDocument();
    expect(beside("Delivery Date")).toBe("TBD");
  });

  it.each([
    ["billing address", { shippingAddressLine1: null, billingAddressLine1: "3 Office Pk", billingCity: "Gary", billingState: "IN", billingPostalCode: "46402" }, "3 Office Pk"],
    ["free-text address", { shippingAddressLine1: null, address: "Old barn, Gary" }, "Old barn, Gary"],
  ])("falls back to the vendor's %s", (_kind, changes, expected) => {
    show(<PurchaseOrderPdfTemplate order={order({ vendor: { ...vendor, ...changes } })} />);
    expect(block("To: Vendor / Shop")).toHaveTextContent(expected);
  });

  it("delivers to the customer's shipping address", () => {
    show(<PurchaseOrderPdfTemplate order={order()} />);
    expect(block("Deliver To: Customer")).toHaveTextContent(/9 Dock Rd.*Bay 4.*Toronto, ON M5V 1A1.*CA$/);
  });

  it("delivers to the address chosen for the order, not the customer's default", () => {
    show(
      <PurchaseOrderPdfTemplate
        order={order({
          addressSnapshotAt: new Date("2026-03-02T17:00:00Z"),
          shippingSnapshot: { line1: "Project site", line2: null, city: "Salem", state: "OR", postalCode: "97301", country: "US" },
        })}
      />,
    );
    expect(block("Deliver To: Customer")).toHaveTextContent("Project site");
  });
});

// The app stores a delivery date as midnight Eastern Time. PDFs are laid out in the user's browser.
describe("dates for a user outside Eastern Time", () => {
  const midnightEastern = order({ deliveryDate: new Date("2026-04-10T04:00:00Z") });

  it.each([
    ["America/New_York", "April 10, 2026"],
    ["Europe/Berlin", "April 10, 2026"],
  ])("prints the delivery date in %s", (zone, expected) => {
    browserIn(zone);
    show(<PurchaseOrderPdfTemplate order={midnightEastern} />);
    expect(beside("Delivery Date")).toBe(expected);
  });

  it.each([
    ["purchase order", <PurchaseOrderPdfTemplate key="po" order={midnightEastern} />],
    ["invoice", <InvoicePdfTemplate key="invoice" entity={midnightEastern} />],
  ])("prints the same delivery date on the %s in Chicago", (_document, ui) => {
    browserIn("America/Chicago");
    show(ui);
    expect(beside("Delivery Date")).toBe("April 10, 2026");
  });
});
