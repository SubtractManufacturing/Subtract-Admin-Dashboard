// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { QuoteLineItem, QuotePart } from "~/lib/db/schema";
import type { Customer } from "~/lib/organizations/types";
import type { QuoteWithRelations } from "~/lib/quotes";
import { QuotePdfTemplate, type QuotePdfPresetId } from "./QuotePdfTemplate";

const customer = {
  displayName: "Dana Buyer",
  companyName: "Acme Robotics",
  email: "dana@acme.example",
  phone: "503-555-0100",
  shippingAddressLine1: "1 Dock Road",
  shippingAddressLine2: "Unit 4",
  shippingCity: "Portland",
  shippingState: "OR",
  shippingPostalCode: "97201",
  shippingCountry: "US",
} as Customer;

const line = (over: Partial<QuoteLineItem>) =>
  ({ id: 1, quotePartId: null, name: "Setup", description: null, notes: null, quantity: 1, unitPrice: "0.00", totalPrice: "0.00", ...over }) as QuoteLineItem;
const housing = { id: "part-1", partName: "Housing", material: "6061-T6", tolerance: "+/-0.005", finish: "Anodize", description: "From the drawing" } as QuotePart;

const quote = (over: Partial<QuoteWithRelations> = {}) =>
  ({
    id: 7,
    quoteNumber: "Q263-A104",
    status: "Draft",
    customer,
    createdAt: new Date("2026-03-01T12:00:00Z"),
    validUntil: new Date("2026-03-31T12:00:00Z"),
    expirationDays: null,
    leadTimeBusinessDaysMin: null,
    leadTimeBusinessDaysMax: null,
    ndaRequired: false,
    lineItems: [
      line({ id: 1, name: "Housing rev B", quotePartId: "part-1", quantity: 3, unitPrice: "333.33", totalPrice: "1000.00" }),
      line({ id: 2, name: "Freight", description: "Ground, insured", totalPrice: "49.95" }),
      line({ id: 3, name: "Repeat customer", totalPrice: "-50.00" }),
    ],
    parts: [housing],
    ...over,
  }) as QuoteWithRelations;

const show = (over: Partial<QuoteWithRelations> = {}, presetId?: QuotePdfPresetId, editable = false) =>
  render(<QuotePdfTemplate quote={quote(over)} presetId={presetId} editable={editable} />);
/** The value printed next to a label such as "Subtotal". */
const beside = (label: string) => screen.getByText(label).nextElementSibling?.textContent;
const paragraph = (start: string) =>
  screen.getByText((_, element) => element?.tagName === "P" && !!element.textContent?.startsWith(start)).textContent;
const rowOf = (name: string) =>
  within(screen.getByText(name).closest("tr")!).getAllByRole("cell").map((cell) => cell.textContent);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-02T12:00:00Z") });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("amounts on the quote document", () => {
  it("prints each price, the parts subtotal and the total with the discount taken off", () => {
    show({}, "lineItemPricing");
    expect(rowOf("Housing rev B").slice(3)).toEqual(["3", "$333.33", "$1,000.00"]);
    expect(rowOf("Freight")).toEqual(["Freight", "Ground, insured", "$49.95"]);
    expect(rowOf("Repeat customer").at(-1)).toBe("-$50.00");
    expect(beside("Subtotal")).toBe("$1,000.00");
    expect(beside("TOTAL")).toBe("$999.95");
    expect(screen.getByText("Services and adjustments")).toBeTruthy();
  });

  it("keeps part prices off a total-only quote", () => {
    const { container } = show();
    expect(rowOf("Housing rev B").at(-1)).toBe("3");
    expect(container.textContent).not.toContain("$333.33");
    expect(screen.queryByText("Unit Price")).toBeNull();
    expect(beside("TOTAL")).toBe("$999.95");
  });

  it("adds cents without float drift", () => {
    show({ lineItems: ["0.10", "0.20", "1.005"].map((totalPrice, id) => line({ id, quotePartId: "part-1", totalPrice })) });
    expect(beside("TOTAL")).toBe("$1.31");
    // No services: the total alone says it.
    expect(screen.queryByText("Subtotal")).toBeNull();
  });

  it("prints a services-only quote without a parts table", () => {
    show({ lineItems: [line({ name: null, totalPrice: "75.00" }), line({ id: 2, name: "Included", totalPrice: "0.00" })], parts: [] });
    expect(screen.queryByText("Parts Specification")).toBeNull();
    expect(screen.getByText("Additional Services")).toBeTruthy();
    expect(rowOf("Service").at(-1)).toBe("$75.00");
    expect(beside("TOTAL")).toBe("$75.00");
  });

  it("prints a zero total for a quote without lines", () => {
    show({ lineItems: undefined, parts: undefined });
    expect(beside("TOTAL")).toBe("$0.00");
  });
});

describe("part specifications", () => {
  it("prints material, tolerance with a real ± sign and finish", () => {
    show();
    expect(beside("Material")).toBe("6061-T6");
    expect(beside("Global Tolerance")).toBe("±0.005");
    expect(beside("Finish")).toBe("Anodize");
  });

  it.each(["+/- 0.01", "+-0.01", "+ / -0.01", "-/+0.01", "- / + 0.01"])("prints the typed-out tolerance %s with a ± sign", (tolerance) => {
    show({ parts: [{ ...housing, tolerance }] });
    expect(beside("Global Tolerance")?.replace(/\s/g, "")).toBe("±0.01");
  });

  it("still prints the priced line when its part record or details are missing", () => {
    show({ parts: [] }, "lineItemPricing");
    expect(rowOf("Housing rev B").at(-1)).toBe("$1,000.00");
    cleanup();
    show({ parts: [{ id: "part-1", partName: "Housing", material: null, tolerance: null, finish: null, description: null } as QuotePart] }, "lineItemPricing");
    expect(rowOf("Housing rev B").slice(1, 3)).toEqual(["Housing rev B", ""]);
  });

  it("leaves out a specification nobody filled in", () => {
    show({ parts: [{ ...housing, finish: null }] });
    expect(screen.queryByText("Finish")).toBeNull();
  });

  it.each([
    { item: { description: " Deburr all edges ", notes: null }, printed: "Deburr all edges" },
    { item: { description: " ", notes: null }, printed: "From the drawing" },
  ])("describes the part as $printed", ({ item, printed }) => {
    const { container } = show({ lineItems: [line({ quotePartId: "part-1", ...item })] });
    expect(container.querySelector(".part-description")?.textContent).toBe(printed);
  });
});

// The "Add line item" form asks for "Any internal notes".
it("never prints a line's internal notes", () => {
  const { container } = show({ lineItems: [line({ quotePartId: "part-1", notes: "Vendor charges us $40, do not go below $90" })] });
  expect(container.textContent).not.toContain("Vendor charges us $40");
});

it("prints what the customer wrote on the website, until staff change it", () => {
  const parts = [{ ...housing, specifications: { part_id: "p-1", notes: "Mask this face" } }];
  const { container } = show({ parts, lineItems: [line({ quotePartId: "part-1", notes: "Mask this face" })] });
  expect(container.querySelector(".part-description")?.textContent).toBe("From the drawing\nMask this face");
  cleanup();
  const edited = show({ parts, lineItems: [line({ quotePartId: "part-1", notes: "Mask this face (vendor: +$40)" })] });
  expect(edited.container.textContent).not.toContain("Mask this face");
  cleanup();
  // The New Quote form also keeps its part notes in both places.
  const typedByStaff = show({ parts: [{ ...housing, specifications: { notes: "Vendor charges $40" } }], lineItems: [line({ quotePartId: "part-1", notes: "Vendor charges $40" })] });
  expect(typedByStaff.container.textContent).not.toContain("Vendor charges");
});

it("never prints the target price from a website request", () => {
  const { container } = show({ lineItems: [line({ quotePartId: "part-1", description: "Threads / features: 4-40\nTarget price: 12.5" })] });
  expect(container.querySelector(".part-description")?.textContent).toBe("Threads / features: 4-40");
});

describe("customer and address", () => {
  it("prints the customer's contact details and ship-to, without naming the home country", () => {
    const { container } = show();
    const section = container.querySelector(".customer-details .detail-section")!;
    expect([...section.querySelectorAll("p")].map((p) => p.textContent)).toEqual([
      "Dana Buyer", "dana@acme.example", "503-555-0100", "1 Dock Road", "Unit 4", "Portland, OR 97201",
    ]);
  });

  it("prints the address frozen on the quote, with its country when abroad", () => {
    const { container } = show({
      addressSnapshotAt: new Date(),
      shippingSnapshot: { line1: "Storgata 1", line2: null, city: "Oslo", state: null, postalCode: "0155", country: "Norway" },
    });
    expect(container.textContent).toContain("Oslo 0155");
    expect(container.textContent).toContain("Norway");
    expect(container.textContent).not.toContain("1 Dock Road");
  });

  it("never prints the 'Shipping address' or 'Email' prompts on the document itself", () => {
    const bare = { customer: { displayName: "", companyName: "Acme Robotics", shippingCountry: "US" } as Customer };
    show(bare);
    expect(screen.getByText("Acme Robotics")).toBeTruthy();
    for (const prompt of ["Shipping address", "Email", "Phone"]) expect(screen.queryByText(prompt)).toBeNull();
    cleanup();
    show(bare, "default", true);
    for (const prompt of ["Shipping address", "Email", "Phone"]) expect(screen.getByText(prompt)).toBeTruthy();
  });
});

describe("dates and terms", () => {
  it("prints today as the issue date and a sent quote's own valid-until date", () => {
    show({ status: "Sent" });
    expect(beside("Issue Date")).toBe("March 2, 2026");
    expect(beside("Valid Until")).toBe("March 31, 2026");
  });

  it("falls back to the validity window, then to 14 days from issue", () => {
    show({ validUntil: null, expirationDays: 30 });
    expect(beside("Valid Until")).toBe("April 1, 2026");
    cleanup();
    show({ validUntil: null });
    expect(beside("Valid Until")).toBe("14 days from Issue");
  });

  it("keeps the original dates on a copy of a quote that has run out", () => {
    show({ status: "Expired", sentAt: new Date("2026-02-01T12:00:00Z"), validUntil: new Date("2026-02-15T12:00:00Z") });
    expect(beside("Issue Date")).toBe("February 1, 2026");
    expect(beside("Valid Until")).toBe("February 15, 2026");
  });

  it("promises delivery in business days after the order, skipping weekends", () => {
    // Monday March 2nd plus 7 business days.
    show({ leadTimeBusinessDaysMin: 5, leadTimeBusinessDaysMax: 7 });
    expect(paragraph("Lead Time:")).toBe("Lead Time: 5–7 Business Days (ARO)");
    expect(paragraph("Estimated Delivery:")).toBe("Estimated Delivery: March 11, 2026");
  });

  it("says TBD without a lead time", () => {
    show({ leadTimeBusinessDaysMin: 5 });
    expect(paragraph("Lead Time:")).toBe("Lead Time: TBD");
    expect(paragraph("Estimated Delivery:")).toBe("Estimated Delivery: TBD");
  });

  it("prints the same document from loader data, where dates are strings", () => {
    const { container } = show({ expirationDays: 30, leadTimeBusinessDaysMin: 1, leadTimeBusinessDaysMax: 3 });
    const live = container.textContent;
    cleanup();
    const serialised = JSON.parse(JSON.stringify(quote({ expirationDays: 30, leadTimeBusinessDaysMin: 1, leadTimeBusinessDaysMax: 3 })));
    expect(render(<QuotePdfTemplate quote={serialised} />).container.textContent).toBe(live);
  });

  it("marks an NDA quote in the parts heading and on every page's footer", () => {
    show({ ndaRequired: true });
    expect(screen.getByText("Confidential · NDA")).toBeTruthy();
    expect(screen.getByText(/^Quote Q263-A104 · NDA$/)).toBeTruthy();
    cleanup();
    show();
    expect(screen.queryByText(/NDA/, { ignore: "style" })).toBeNull();
  });

  it.each([
    { name: "a quote that took longer to price than its validity window", over: { validUntil: null, expirationDays: 14, createdAt: new Date("2026-01-20T12:00:00Z") } },
    // Revising keeps the date of the first send; sending sets a new one, but the PDF is made before that.
    { name: "a revised quote", over: { validUntil: new Date("2026-02-10T12:00:00Z"), expirationDays: 14 } },
  ])("is valid from the issue date on, for $name", ({ over }) => {
    show(over);
    const validUntil = new Date(beside("Valid Until")!);
    expect(validUntil.getTime()).toBeGreaterThanOrEqual(new Date(beside("Issue Date")!).getTime());
  });
});
