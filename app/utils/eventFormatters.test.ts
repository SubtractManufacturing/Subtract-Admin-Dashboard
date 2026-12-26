import { afterEach, describe, expect, it } from "vitest";

import type { EventLog } from "~/lib/events";
import { formatEventForTimeline } from "./eventFormatters";

const event = (values: Partial<EventLog>): EventLog => ({
  id: "e",
  entityType: "order",
  entityId: "1",
  eventType: "other",
  eventCategory: "system",
  title: "Title",
  description: null,
  metadata: null,
  userId: null,
  userEmail: null,
  ipAddress: null,
  userAgent: null,
  isDismissed: false,
  dismissedAt: null,
  dismissedBy: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  ...values,
});
const format = (values: Partial<EventLog>) => {
  const { title, description } = formatEventForTimeline(event(values));
  return `${title} | ${description}`;
};
const updated = (updatedFields: string[], changes: Record<string, unknown>) =>
  format({ eventType: "order_updated", title: "Order #26Z00001 updated", metadata: { updatedFields, changes } });

describe("order changes", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it.each([
    [["poNumber"], { poNumber: { old: null, new: "PO-7" } }, "PO Number Updated | Not set → PO-7"],
    [["quantity"], { quantity: { old: 1, new: 5 } }, "Quantity Updated | 1 → 5 units"],
    [["totalAmount"], { totalAmount: { old: "0", new: "1234.5" } }, "Total Amount Updated | $0.00 → $1,234.50"],
  ])("one changed field %j shows old and new", (fields, changes, expected) => {
    expect(updated(fields, changes)).toBe(expected);
  });

  it("a vendor pay change shows both amounts", () => {
    expect(updated(["vendorPay"], { previousVendorPay: null, newVendorPay: "1250.00" })).toBe("Vendor Pay Updated | Not set → $1,250.00");
  });

  it("shows delivery dates as calendar days in the shop's zone", () => {
    process.env.TZ = "America/New_York";
    const change = { old: null, new: "2026-06-15T04:00:00.000Z" };
    for (const field of ["deliveryDate", "shipDate", "dueDate"]) {
      expect(updated([field], { [field]: change })).toBe("Delivery Date Updated | Not set → 6/15/2026");
    }
    const both = { deliveryDate: { old: "2026-06-15T04:00:00.000Z", new: "2026-07-01T04:00:00.000Z" } };
    expect(updated(["leadTime", "deliveryDate"], both)).toBe(
      "Multiple Fields Updated | leadTime, deliveryDate: 6/15/2026 → 7/1/2026",
    );
  });

  it("shows staff west of New York the same delivery date", () => {
    process.env.TZ = "America/Los_Angeles";
    expect(updated(["deliveryDate"], { deliveryDate: { old: null, new: "2026-06-15T04:00:00.000Z" } })).toBe(
      "Delivery Date Updated | Not set → 6/15/2026",
    );
  });

  it("falls back to plain text for fields without a special format and for old events", () => {
    expect(
      format({
        eventType: "order_updated",
        title: "Order #26Z00001 updated",
        description: "Updated fields: status",
        metadata: { updatedFields: ["status"], changes: { newStatus: "Shipped" } },
      }),
    ).toBe("Order Updated | Updated fields: status");
    expect(format({ eventType: "order_updated", description: "Updated fields: status, vendor" })).toBe(
      "Order Updated | status, vendor",
    );
    expect(format({ eventType: "order_updated" })).toBe("Order Updated | null");
  });
});

describe("known events", () => {
  it.each<[string, Partial<EventLog>, string]>([
    [
      "status change",
      { eventType: "status_change", metadata: { previousStatus: "Pending", newStatus: "Shipped" } },
      "Status Changed | Pending → Shipped",
    ],
    [
      "status change without metadata",
      { eventType: "status_change", title: "Order status changed to Shipped" },
      "Status Changed | Unknown → Shipped",
    ],
    ["job board post", { eventType: "posted_to_job_board", userEmail: "a@x" }, "Posted to Job Board | Discord Job Board post sent by a@x"],
    ["job board skip", { eventType: "job_board_marked_as_sent" }, "Marked as sent to Job Board | Advanced without a Discord post"],
    ["vendor by name", { eventType: "vendor_assigned", metadata: { vendorName: "V", vendorId: "1" } }, "Vendor Assigned | V"],
    ["vendor by id", { eventType: "vendor_assigned", metadata: { vendorId: "1" } }, "Vendor Assigned | Vendor ID: 1"],
    ["short note", { eventType: "note_added", metadata: { content: "hi" } }, "Note Added | hi"],
    ["long note", { eventType: "note_added", metadata: { content: "x".repeat(51) } }, `Note Added | ${"x".repeat(50)}...`],
    ["note edit", { eventType: "note_updated", description: "Updated note" }, "Note Updated | null"],
    ["note archive", { eventType: "note_archived" }, "Note Archived | null"],
    ["upload", { eventType: "file_uploaded", metadata: { fileName: "a.pdf" } }, "File Uploaded | a.pdf"],
    ["upload, no name", { eventType: "attachment_created" }, "File Uploaded | Unknown file"],
    ["file delete", { eventType: "attachment_deleted", metadata: { fileName: "a.pdf" } }, "File Deleted | a.pdf"],
    [
      "part added",
      { eventType: "part_added", metadata: { partNumber: "P1", quantity: 3, unitPrice: 12.5 } },
      "Part Added | #P1 • Qty: 3 • $12.50",
    ],
    ["part added, bare", { eventType: "part_added" }, "Part Added | null"],
    ["part removed", { eventType: "part_removed", metadata: { partNumber: "P1" } }, "Part Removed | #P1"],
    ["part updated", { eventType: "part_updated", metadata: {} }, "Part Updated | null"],
    ["quote created", { eventType: "quote_created", metadata: { quoteNumber: "Q1" } }, "Quote Created | #Q1"],
    ["quote revised", { eventType: "quote_revised", metadata: { oldStatus: "Sent" } }, "Quote Revised | Reverted from Sent to Draft for editing"],
    ["quote sent", { eventType: "quote_status_changed", metadata: { oldStatus: "Draft", newStatus: "Sent" } }, "Quote Sent | Status changed from Draft"],
    ["quote accepted", { eventType: "quote_status_changed", metadata: { oldStatus: "Sent", status: "Accepted" } }, "Quote Status Updated | Sent → Accepted"],
    ["quote converted", { eventType: "quote_converted", metadata: { orderNumber: "O1" } }, "Quote Converted to Order | Order #O1"],
    ["customer PO", { eventType: "customer_po_received", metadata: { poNumber: "7", orderNumber: "O1" } }, "Customer PO Received | PO 7 → Order #O1"],
    ["customer PO, no number", { eventType: "customer_po_received", description: "by email" }, "Customer PO Received | by email"],
    [
      "invoice",
      { eventCategory: "financial", title: "Order #12 Invoice sent", metadata: { invoiceNumber: "I1" } },
      "Invoice sent | Invoice #I1",
    ],
    ["payment", { eventCategory: "financial", title: "Payment", metadata: { amount: 1234.5 } }, "Payment Received | $1,234.50"],
    ["order from quote", { eventType: "order_created", metadata: { quoteNumber: "Q1" } }, "Order Created | Quote Q1 accepted"],
    ["order by hand", { eventType: "order_created" }, "Order Created | Order created manually"],
    ["vendor created", { entityType: "vendor", eventType: "vendor_created" }, "Vendor Created | null"],
    ["customer created", { entityType: "customer", eventType: "customer_created" }, "Customer Created | null"],
  ])("%s", (_name, values, expected) => {
    expect(format(values)).toBe(expected);
  });

  it.each([
    ["order", "Order #26Z00001-A archived", "archived"],
    ["order", "Order #26Z00001: held", "held"],
    ["customer", 'Customer "Acme, Inc" merged', "merged"],
    ["vendor", 'Vendor "V" - paused', "paused"],
    ["part", "Part #P-1 updated - finish", "finish"],
    ["quote", "Quote #Q1-A100 expired", "expired"],
    ["customer", "Order #12 archived", "Order #12 archived"],
  ])("drops the %s's own name from %j", (entityType, title, expected) => {
    expect(format({ entityType, title, description: "d" })).toBe(`${expected} | d`);
  });

  it("names the event by its type when the title held nothing else", () => {
    expect(format({ eventType: "order_number_changed", title: "Order #12" })).toBe("Order Number Changed | null");
  });
});
