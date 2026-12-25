import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";

import {
  archiveCustomer,
  createCustomer,
  getCustomer,
  getCustomerMap,
  getCustomerOrders,
  getCustomers,
  getCustomersByIds,
  getCustomerStats,
  updateCustomer,
} from "./customers";
import {
  archiveVendor,
  createVendor,
  getVendor,
  getVendorMap,
  getVendorOrders,
  getVendors,
  getVendorsByIds,
  getVendorStats,
  updateVendor,
} from "./vendors";
import { createOrdersFixture } from "~/test/orders-fixture";

const fixture = createOrdersFixture("acct");
const actor = { userEmail: "ops@staff.example" };
afterAll(() => fixture.cleanup());

const sides = [
  {
    type: "customer" as const,
    lib: { create: createCustomer, update: updateCustomer, archive: archiveCustomer, get: getCustomer, list: () => getCustomers(), byIds: getCustomersByIds, map: getCustomerMap },
  },
  {
    type: "vendor" as const,
    lib: { create: createVendor, update: updateVendor, archive: archiveVendor, get: getVendor, list: getVendors, byIds: getVendorsByIds, map: getVendorMap },
  },
];

describe.each(sides)("$type accounts", ({ type, lib }) => {
  async function create(input: Parameters<typeof lib.create>[0]) {
    const record = await lib.create(input, actor);
    fixture.track.organizationIds.push(record.organizationId);
    return record;
  }

  it("are created, edited and archived with a log entry each", async () => {
    const name = `Acme ${fixture.next()}`;
    const record = await create({ name, kind: "business", contactName: "Jane", email: "jane@acme.example" });
    await lib.update(record.id, { paymentTerms: "Net 45" }, actor);
    expect(await lib.get(record.id)).toMatchObject({ displayName: name, contactName: "Jane", paymentTerms: "Net 45" });

    await lib.archive(record.id, actor);
    expect((await lib.get(record.id))?.isArchived).toBe(true);
    expect((await lib.list()).map((r) => r.id)).not.toContain(record.id);

    const events = await fixture.events(type, record.id);
    expect(events.map((e) => [e.eventType, e.userEmail])).toEqual([
      [`${type}_created`, actor.userEmail],
      [`${type}_updated`, actor.userEmail],
      [`${type}_archived`, actor.userEmail],
    ]);
    expect(events[1].metadata).toEqual({ paymentTerms: "Net 45" });
  });

  it("are listed newest first and looked up in bulk, archived ones included", async () => {
    const first = await create({ name: `First ${fixture.next()}`, kind: "business" });
    const second = await create({ name: `Second ${fixture.next()}`, kind: "business" });
    const ids = [first.id, second.id];
    expect((await lib.list()).map((r) => r.id).filter((id) => ids.includes(id))).toEqual([second.id, first.id]);
    await lib.archive(first.id);
    expect((await lib.byIds(ids)).map((r) => r.id).sort()).toEqual([...ids].sort());
    expect(await lib.byIds([])).toEqual([]);
    const map = await lib.map([first.id, null, undefined, randomUUID()]);
    expect([...map.keys()]).toEqual([first.id]);
  });

  it("fail to update or archive when the account does not exist or is of the other type", async () => {
    const other = type === "customer" ? await fixture.vendor() : await fixture.customer();
    for (const id of [randomUUID(), other.id]) {
      await expect(lib.update(id, { paymentTerms: "x" })).rejects.toThrow(`Failed to update ${type}`);
      await expect(lib.archive(id)).rejects.toThrow(`Failed to archive ${type}`);
      expect(await lib.get(id)).toBeNull();
    }
    expect(await lib.get("42")).toBeNull();
    expect(await fixture.events(type, other.id)).toEqual([]);
  });
});

it("never exposes vendor-only fields on a customer record", async () => {
  const customer = await fixture.customer();
  const record = await getCustomer(customer.id);
  expect(record).not.toHaveProperty("notes");
  expect(record).not.toHaveProperty("discordId");
  expect(record).not.toHaveProperty("address");
});

it("marks addresses imported from checkout as such, not as a staff edit", async () => {
  const customer = await fixture.customer();
  await updateCustomer(
    customer.id,
    { billingCity: "Troy" },
    { checkoutAddressImport: { quoteId: 7, quoteNumber: "Q7" } },
  );
  expect(await fixture.events("customer", customer.id)).toEqual([
    expect.objectContaining({
      eventType: "customer_checkout_addresses_imported",
      metadata: { quoteId: 7, quoteNumber: "Q7", updatedFields: ["billingCity"] },
    }),
  ]);
});

describe("order history and totals", () => {
  it("adds up only this customer's and this vendor's orders", async () => {
    const [customer, vendor, otherCustomer] = [
      await fixture.customer(),
      await fixture.vendor(),
      await fixture.customer(),
    ];
    const link = { customerAccountId: customer.id, vendorAccountId: vendor.id };
    await fixture.order({ ...link, status: "Pending", totalPrice: "100.10", vendorPay: "70.07", createdAt: new Date("2026-01-01") });
    await fixture.order({ ...link, status: "In_Production", totalPrice: "200.20", vendorPay: null, createdAt: new Date("2026-01-02") });
    await fixture.order({ ...link, status: "Completed", totalPrice: null, vendorPay: "10.00", createdAt: new Date("2026-01-03") });
    await fixture.order({ customerAccountId: otherCustomer.id, totalPrice: "999.00", vendorPay: "999.00" });

    const history = await getCustomerOrders(customer.id);
    expect(history.map((o) => o.status)).toEqual(["Completed", "In_Production", "Pending"]);
    expect(history[0].vendor?.displayName).toBe(vendor.displayName);
    expect((await getVendorOrders(vendor.id))[0].customer?.displayName).toBe(customer.displayName);

    const spent = await getCustomerStats(customer.id);
    expect(spent).toMatchObject({ totalOrders: 3, activeOrders: 2, completedOrders: 1 });
    expect(spent.totalSpent).toBeCloseTo(300.3, 2);
    const earned = await getVendorStats(vendor.id);
    expect(earned).toMatchObject({ totalOrders: 3, activeOrders: 2, completedOrders: 1 });
    expect(earned.totalEarnings).toBeCloseTo(80.07, 2);
    expect(await getVendorStats(randomUUID())).toMatchObject({ totalOrders: 0, totalEarnings: 0 });
  });

  it.fails("BUG: a cancelled order still counts as money spent and earned", async () => {
    const [customer, vendor] = [await fixture.customer(), await fixture.vendor()];
    const link = { customerAccountId: customer.id, vendorAccountId: vendor.id };
    await fixture.order({ ...link, status: "Completed", totalPrice: "100.00", vendorPay: "70.00" });
    await fixture.order({ ...link, status: "Cancelled", totalPrice: "5000.00", vendorPay: "3500.00" });
    expect([(await getCustomerStats(customer.id)).totalSpent, (await getVendorStats(vendor.id)).totalEarnings]).toEqual([
      100, 70,
    ]);
  });
});
