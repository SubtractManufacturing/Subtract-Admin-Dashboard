/** Orders and Parts during the Switch stage, when old integer links and new account links are both live. */
import { eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { accounts, customers, orders, organizations, parts, vendors } from "~/lib/db/schema";
import { createOrder, updateOrder } from "~/lib/orders";
import { createPart, updatePart } from "~/lib/parts";
import { mockServices } from "~/test/mocks/server";
import { createOrdersFixture } from "~/test/orders-fixture";
import { switchAudit } from "./audit.server";
import { entityReference, externalCustomer } from "./links.server";

vi.mock("./write-stage.server", () => ({
  writeStage: async () => "switch",
  unlockedWrite: async () => undefined,
}));

const fixture = createOrdersFixture("links");
mockServices();
const accountIds: string[] = [];
const customerIds: number[] = [];
const vendorIds: number[] = [];

afterAll(async () => {
  if (accountIds.length) await db.delete(switchAudit).where(inArray(switchAudit.accountId, accountIds));
  await fixture.cleanup();
  if (customerIds.length) await db.delete(customers).where(inArray(customers.id, customerIds));
  if (vendorIds.length) await db.delete(vendors).where(inArray(vendors.id, vendorIds));
});

async function account(type: "customer" | "vendor") {
  const displayName = fixture.next();
  const [legacy] =
    type === "customer"
      ? await db.insert(customers).values({ displayName }).returning()
      : await db.insert(vendors).values({ displayName }).returning();
  (type === "customer" ? customerIds : vendorIds).push(legacy.id);
  const ids = type === "customer" ? { legacyCustomerId: legacy.id } : { legacyVendorId: legacy.id };
  const [organization] = await db
    .insert(organizations)
    .values({ kind: "business", name: displayName, ...ids })
    .returning();
  fixture.track.organizationIds.push(organization.id);
  const [row] = await db.insert(accounts).values({ organizationId: organization.id, type, ...ids }).returning();
  accountIds.push(row.id);
  return { id: row.id, legacyId: legacy.id };
}

const audit = (accountId: string) =>
  db.select().from(switchAudit).where(eq(switchAudit.accountId, accountId)).orderBy(switchAudit.id);

describe("orders and parts while both link systems are live", () => {
  it("an order keeps old and new links in step through creation, a vendor swap and a vendor removal", async () => {
    const [buyer, shop, otherShop] = [await account("customer"), await account("vendor"), await account("vendor")];
    const order = await createOrder({
      orderNumber: fixture.next(),
      customerAccountId: buyer.id,
      vendorAccountId: shop.id,
    } as Parameters<typeof createOrder>[0]);
    fixture.track.orderIds.push(order!.id);
    const links = async () => {
      const row = await fixture.readOrder(order!.id);
      return [row.customerId, row.customerAccountId, row.vendorId, row.vendorAccountId];
    };
    expect(await links()).toEqual([buyer.legacyId, buyer.id, shop.legacyId, shop.id]);

    await updateOrder(order!.id, { vendorAccountId: otherShop.id });
    expect(await links()).toEqual([buyer.legacyId, buyer.id, otherShop.legacyId, otherShop.id]);
    await updateOrder(order!.id, { poNumber: "PO-1" });
    expect(await links()).toEqual([buyer.legacyId, buyer.id, otherShop.legacyId, otherShop.id]);
    await updateOrder(order!.id, { vendorAccountId: null });
    expect(await links()).toEqual([buyer.legacyId, buyer.id, null, null]);

    expect(await audit(buyer.id)).toHaveLength(1);
    expect((await audit(shop.id)).map((r) => r.operation)).toEqual(["link.vendor", "link.vendor"]);
    expect(await audit(otherShop.id)).toHaveLength(2);
  });

  it("refuses an account of the wrong type and saves nothing", async () => {
    const shop = await account("vendor");
    const orderNumber = fixture.next();
    await expect(
      createOrder({ orderNumber, customerAccountId: shop.id } as Parameters<typeof createOrder>[0]),
    ).rejects.toThrow();
    expect(await db.select().from(orders).where(eq(orders.orderNumber, orderNumber))).toEqual([]);
  });

  it("a part follows its customer in both systems", async () => {
    const [first, second] = [await account("customer"), await account("customer")];
    const part = await createPart({ partName: "Bracket", customerAccountId: first.id });
    fixture.track.partIds.push(part.id);
    expect(part).toMatchObject({ customerId: first.legacyId, customerAccountId: first.id });
    await updatePart(part.id, { customerAccountId: second.id });
    await updatePart(part.id, { material: "6061" });
    const [saved] = await db.select().from(parts).where(eq(parts.id, part.id));
    expect(saved).toMatchObject({ customerId: second.legacyId, customerAccountId: second.id, material: "6061" });
  });

  it("notes, events and outside intake point at the old id until Unlock", async () => {
    const [buyer, shop] = [await account("customer"), await account("vendor")];
    await db.transaction(async (tx) => {
      expect(await entityReference(tx, "customer", buyer.id)).toBe(String(buyer.legacyId));
      expect(await entityReference(tx, "vendor", shop.id)).toBe(String(shop.legacyId));
      expect(await entityReference(tx, "customer", "42")).toBe("42");
      expect(await entityReference(tx, "order", "abc")).toBe("abc");
      expect(await externalCustomer(tx, buyer.id)).toEqual({ customerId: buyer.legacyId });
      await expect(externalCustomer(tx, shop.id)).rejects.toThrow("Unknown legacy customer account");
    });
  });
});
