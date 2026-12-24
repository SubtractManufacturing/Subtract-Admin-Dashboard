import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { InvoicePdfTemplate } from "~/components/orders/InvoicePdfTemplate";
import { PackingSlipPdfTemplate } from "~/components/orders/PackingSlipPdfTemplate";
import { PurchaseOrderPdfTemplate } from "~/components/orders/PurchaseOrderPdfTemplate";
import { QuotePdfTemplate } from "~/components/quotes/QuotePdfTemplate";
import { documentCustomer, shippingDestination } from "./document-addresses";
import { resolveOrderTokens } from "./email/resolve/order.server";
import { resolveQuoteTokens } from "./email/resolve/quote.server";
import type { Customer } from "./organizations/types";
import type { OrderWithRelations } from "./orders";
import type { QuoteWithRelations } from "./quotes";

vi.mock("./orders", () => ({ getOrder: () => order }));
vi.mock("./quotes", () => ({ getQuote: () => quote }));
vi.mock("./line-items", () => ({ getOrderLineItems: () => [] }));

const customer = {
  displayName: "Sample",
  companyName: "Sample",
  shippingAddressLine1: "New default",
  shippingAddressLine2: "Later suite",
  billingAddressLine1: "New accounting office",
} as Customer;
const transaction = {
  customer,
  createdAt: new Date(),
  addressSnapshotAt: new Date(),
  billingSnapshot: { line1: "Original billing", line2: null, city: "Oslo", state: null, postalCode: "0010", country: "NO" },
  shippingSnapshot: { line1: "Project site", line2: null, city: "Salem", state: "OR", postalCode: "97301", country: "US" },
};
const order = { ...transaction, orderNumber: "O-1" } as OrderWithRelations;
const quote = { ...transaction, quoteNumber: "Q-1" } as QuoteWithRelations;

describe("transaction address output", () => {
  it("only falls back to the profile for legacy documents", () => {
    expect(documentCustomer({ addressSnapshotAt: null }, customer)).toBe(customer);
    expect(documentCustomer({ ...transaction, billingSnapshot: null }, customer).billingAddressLine1).toBeNull();
    expect(customer.billingAddressLine1).toBe("New accounting office");
  });

  it("renders the selected addresses in quote, invoice and packing slip PDFs", () => {
    const quoteHtml = renderToStaticMarkup(<QuotePdfTemplate quote={quote} />);
    expect(quoteHtml).toContain("Project site");
    expect(quoteHtml).not.toContain("New default");
    for (const pdf of [<InvoicePdfTemplate entity={order} key="invoice" />, <PackingSlipPdfTemplate order={order} key="packing" />]) {
      const html = renderToStaticMarkup(pdf);
      expect(html).toContain("Original billing");
      expect(html).toContain("Project site");
      expect(html).not.toMatch(/New default|Later suite|New accounting office/);
    }
  });

  it("uses the same order destination for the vendor PO and packing slip", () => {
    const html = renderToStaticMarkup(<PurchaseOrderPdfTemplate order={order} />);
    expect(html).toContain("Project site");
    expect(html).not.toMatch(/New default|Later suite|Original billing/);
    expect(shippingDestination({ addressSnapshotAt: null }, customer)?.address.line1).toBe("New default");
    expect(shippingDestination({ ...order, shippingSnapshot: null }, customer)).toBeNull();
    expect(shippingDestination(order, null)?.address.line1).toBe("Project site");
  });

  it("resolves quote and order email tokens from the same snapshots", async () => {
    for (const tokens of [await resolveQuoteTokens("1"), await resolveOrderTokens("1")]) {
      expect(tokens.shippingAddress).toBe("Sample\nProject site\nSalem, OR 97301");
      expect(tokens.billingAddress).toBe("Sample\nOriginal billing\nOslo 0010\nNO");
    }
  });
});
