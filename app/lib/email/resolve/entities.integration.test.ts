import "~/test/unlocked-stage";
/** Merge values for orders, customers and vendors: what a template prints for a real record. */
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";

import { db } from "~/lib/db";
import { orderLineItems, parts } from "~/lib/db/schema";
import { emailEntities } from "~/test/email-fixtures";
import { createTestVendor, deleteTestOrganizations } from "~/test/seed-organizations";
import { resolveEntityTokens } from "./resolve-entity.server";

const seed = emailEntities();
const orderIds: number[] = [];
const partIds: string[] = [];
const vendorOrganizations: string[] = [];

const address = {
  billingAddressLine1: "1 Bill St",
  billingAddressLine2: "Suite 4",
  billingCity: "Billtown",
  billingState: "IL",
  billingPostalCode: "60000",
};

async function orderWith(
  overrides: Parameters<typeof seed.order>[0],
  items: Array<Partial<typeof orderLineItems.$inferInsert>> = [],
  customer: Parameters<typeof seed.order>[1] = {},
) {
  const order = await seed.order(overrides, customer);
  orderIds.push(order.id);
  if (items.length > 0) {
    await db.insert(orderLineItems).values(
      items.map((item) => ({ orderId: order.id, quantity: 1, unitPrice: "10.00", ...item })),
    );
  }
  return order;
}

afterAll(async () => {
  if (orderIds.length > 0) await db.delete(orderLineItems).where(inArray(orderLineItems.orderId, orderIds));
  if (partIds.length > 0) await db.delete(parts).where(inArray(parts.id, partIds));
  await deleteTestOrganizations(vendorOrganizations);
});

describe("orders", () => {
  it("prints the order, its customer and its live line items", async () => {
    const partId = randomUUID();
    partIds.push(partId);
    await db.insert(parts).values({ id: partId, partName: "wiper", material: "4140 H900", finishing: "As finished" });
    const order = await orderWith(
      { totalPrice: "1234.5", createdAt: new Date("2026-03-15T17:00:00Z"), status: "Pending" },
      [
        { name: "Wiper base", partId, quantity: 3 },
        { name: "Setup fee", quantity: 1 },
        { name: "Cancelled line", quantity: 9, isArchived: true },
      ],
      { ...address, phone: "+15550101", paymentTerms: "Net 30" },
    );
    expect(await resolveEntityTokens("order", order.entityId)).toEqual({
      documentNumber: order.orderNumber,
      orderNumber: order.orderNumber,
      documentDate: "March 15, 2026 (ET)",
      documentStatus: "Pending",
      total: "$1,234.50",
      customerName: "Acme Robotics",
      customerCompanyName: "Acme Robotics",
      customerEmail: order.customerEmail,
      customerPhone: "+15550101",
      paymentTerms: "Net 30",
      billingAddress: "Acme Robotics\n1 Bill St\nSuite 4\nBilltown, IL 60000",
      shippingAddress: expect.any(String),
      lineItemCount: "2",
      partNames: "Wiper base, Setup fee",
      partSpecs: "Name: Wiper base\nMaterial: 4140 H900\nFinishing: As finished\n\nName: Setup fee",
      partMaterials: "4140 H900, —",
      partQtys: "3, 1",
    });
  });

  it("leaves out what the order does not have, so a template that needs it is refused", async () => {
    const order = await orderWith({ totalPrice: null });
    const tokens = await resolveEntityTokens("order", order.entityId);
    for (const key of ["total", "partNames", "lineItemCount", "estimatedDeliveryDate", "shipDate", "leadTimeBusinessDays", "customerPhone", "vendorName"]) {
      expect(tokens).not.toHaveProperty(key);
    }
  });

  it("keeps the address captured on the order when the customer moves later", async () => {
    const order = await orderWith(
      {
        addressSnapshotAt: new Date("2026-01-01T00:00:00Z"),
        billingSnapshot: { line1: "9 Old Rd", city: "Oldtown", state: "WI", postalCode: "53000" } as never,
        shippingSnapshot: null,
      },
      [],
      address,
    );
    const tokens = await resolveEntityTokens("order", order.entityId);
    expect(tokens.billingAddress).toBe("Acme Robotics\n9 Old Rd\nOldtown, WI 53000");
    expect(tokens).not.toHaveProperty("shippingAddress");
  });

  it.each([
    ["one delivery day", { deliveryDate: new Date("2026-05-08T16:00:00Z") }, { estimatedDeliveryDate: "May 8, 2026", shipDate: "May 8, 2026 (ET)" }],
    [
      "a delivery window",
      { deliveryDateStart: new Date("2026-05-04T16:00:00Z"), deliveryDate: new Date("2026-05-08T16:00:00Z") },
      { estimatedDeliveryDate: expect.stringMatching(/^May 4\s?[–-]\s?8, 2026$/), shipDate: "May 8, 2026 (ET)" },
    ],
    ["a single lead time", { leadTime: 5 }, { leadTimeBusinessDays: "5 Business Days" }],
    ["a lead time range", { leadTime: 12, leadTimeBusinessDaysMin: 7 }, { leadTimeBusinessDays: "7–12 Business Days" }],
    ["a range of one length", { leadTime: 1, leadTimeBusinessDaysMin: 1 }, { leadTimeBusinessDays: "1 Business Day" }],
  ])("prints %s", async (_case, overrides, expected) => {
    const order = await orderWith(overrides);
    expect(await resolveEntityTokens("order", order.entityId)).toMatchObject(expected);
  });
});

describe("customers and vendors", () => {
  it("prints a customer's details", async () => {
    const customer = await seed.customer({ ...address, phone: "+15550101" });
    const tokens = await resolveEntityTokens("customer", ` ${customer.id} `);
    expect(tokens).toMatchObject({
      customerName: "Acme Robotics",
      customerEmail: customer.email,
      customerPhone: "+15550101",
      billingAddress: "Acme Robotics\n1 Bill St\nSuite 4\nBilltown, IL 60000",
    });
    expect(tokens).not.toHaveProperty("paymentTerms");
  });

  it("prints a vendor's details", async () => {
    const vendor = await createTestVendor({
      ...address,
      name: "Precision Plating",
      kind: "business",
      contactName: "Vic",
      email: `vic-${randomUUID().slice(0, 8)}@plating.example`,
      paymentTerms: "Net 15",
    });
    vendorOrganizations.push(vendor.organizationId);
    const tokens = await resolveEntityTokens("vendor", vendor.id);
    expect(tokens).toMatchObject({ vendorName: "Precision Plating", customerEmail: vendor.email, paymentTerms: "Net 15" });
    expect(tokens.billingAddress).toContain("1 Bill St");
    expect(tokens).not.toHaveProperty("customerName");
  });
});

it.each([
  ["order", "abc", "Invalid order id"],
  ["order", "-1", "Invalid order id"],
  ["order", "2000000000", "Order not found"],
  ["customer", "17", "Invalid customer id"],
  ["customer", "00000000-0000-4000-8000-00000000dead", "Customer not found"],
  ["vendor", "17", "Invalid vendor id"],
  ["vendor", "00000000-0000-4000-8000-00000000dead", "Vendor not found"],
  ["invoice", "1", "No token resolver registered"],
] as const)("refuses %s %s", async (kind, id, message) => {
  await expect((async () => resolveEntityTokens(kind as "order", id))()).rejects.toThrow(message);
});
