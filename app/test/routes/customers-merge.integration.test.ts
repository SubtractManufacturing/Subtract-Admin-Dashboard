import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "~/lib/db";
import { orders, organizations } from "~/lib/db/schema";
import * as detail from "~/routes/_protected.customers.$customerId";
import * as merge from "~/routes/_protected.customers.merge";
import { mockServices } from "~/test/mocks/server";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";
import { routeRecords, unique } from "~/test/route-records";

mockServices();
const records = routeRecords();
beforeAll(seedStaff);
afterAll(records.cleanup);

type Role = "admin" | "dev" | "user";
const load = (search = "", as: Role = "admin") => callLoader(merge.loader, `/customers/merge${search}`, { as });
const submit = (form: Record<string, string>, as: Role = "admin") => callAction(merge.action, "/customers/merge", { as, form });
const orgOf = async (id: string) => (await db.select().from(organizations).where(eq(organizations.id, id)))[0];

async function pair() {
  const survivor = await records.customer({ phone: "555-0001" });
  const merged = await records.customer({ phone: "555-0002" });
  const order = await records.order(merged.id);
  const query = `survivor=${survivor.organizationId}&merged=${merged.organizationId}`;
  const { preview } = await (await load(`?preview=organization&${query}`)).json();
  const form = {
    intent: "merge", survivorId: survivor.organizationId, mergedId: merged.organizationId,
    survivorUpdatedAt: preview.survivorUpdatedAt, mergedUpdatedAt: preview.mergedUpdatedAt,
  };
  return { survivor, merged, order, preview, form };
}

describe("merging customers", () => {
  it("does not let a User view or merge duplicates", async () => {
    const { merged, form } = await pair();
    expect((await load("", "user")).status).toBe(403);
    expect((await submit(form, "user")).status).toBe(403);
    expect((await orgOf(merged.organizationId)).isArchived).toBe(false);
  });

  it("moves the orders to the survivor and opens it; the old page leads there too", async () => {
    const { survivor, merged, order, preview, form } = await pair();
    expect(preview.counts.orders).toBe(1);
    const response = await submit(form, "dev");
    expect(response.headers.get("Location")).toBe(`/customers/${survivor.id}?merged=1`);
    const [moved] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(moved.customerAccountId).toBe(survivor.id);
    const old = await callLoader(detail.loader, `/customers/${merged.id}`, { as: "user", params: { customerId: merged.id } });
    expect(old.headers.get("Location")).toContain(`/customers/${survivor.id}?mergedFrom=`);
  });

  it("refuses when a record was edited after the preview", async () => {
    const { merged, form } = await pair();
    await db.update(organizations).set({ phone: "555-0003", updatedAt: new Date(Date.now() + 5000) }).where(eq(organizations.id, merged.organizationId));
    expect((await submit(form)).status).toBe(409);
    expect(await orgOf(merged.organizationId)).toMatchObject({ isArchived: false, phone: "555-0003" });
  });

  it.each([
    ["without the previewed times", { survivorUpdatedAt: "", mergedUpdatedAt: "" }],
    ["with an unknown action", { intent: "destroy" }],
    ["with an old integer id", { mergedId: "12" }],
  ])("refuses a merge %s", async (_what, change) => {
    const { merged, form } = await pair();
    expect((await submit({ ...form, ...change })).status).toBe(400);
    expect((await orgOf(merged.organizationId)).isArchived).toBe(false);
  });

  it("explains a preview of missing or invalid records", async () => {
    expect((await load("?preview=organization&survivor=1&merged=2")).status).toBe(400);
    const response = await load(`?preview=organization&survivor=${randomUUID()}&merged=${randomUUID()}`);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect((await response.json()).error).toEqual(expect.any(String));
  });

  it("lists both sides of a requested pair, and only the asked-for kind in the picker", async () => {
    const [customer, vendor] = [await records.customer(), await records.vendor()];
    const ids = async (scope: string) =>
      (await (await load(`?scope=${scope}&ids=${customer.id}`)).json()) as { candidateIds: string[]; customerRecords: Array<{ id: string }> };
    const customersOnly = await ids("customers");
    expect(customersOnly.candidateIds).toEqual([customer.id]);
    expect(customersOnly.customerRecords.map((row) => row.id)).toContain(customer.organizationId);
    expect(customersOnly.customerRecords.map((row) => row.id)).not.toContain(vendor.organizationId);
    const vendorsOnly = await ids("vendors");
    expect(vendorsOnly.customerRecords.map((row) => row.id)).toContain(vendor.organizationId);
    expect(vendorsOnly.customerRecords.map((row) => row.id)).not.toContain(customer.organizationId);
  });

  it.each([
    ["the customer page", (id: string) => `/customers/${id}`, 302],
    ["another site", () => "https://evil.example/customers/1", 200],
    ["a protocol-relative address", () => "//evil.example/", 200],
  ])("after merging contacts, returning to %s", async (_where, target, status) => {
    const customer = await records.customer({ contactName: "Ada" });
    const add = (name: string) => callAction(detail.action, `/customers/${customer.id}`, {
      as: "admin", params: { customerId: customer.id },
      form: { intent: "addContact", contactName: name, email: `${unique("c")}@example.com` },
    });
    await add("Ada L");
    const people = async () => (await (await callLoader(detail.loader, `/customers/${customer.id}`, {
      as: "admin", params: { customerId: customer.id },
    })).json()).contacts as Array<{ id: string; name: string }>;
    const [survivor, merged] = await people();
    const { preview } = await (await load(`?preview=contact&survivor=${survivor.id}&merged=${merged.id}`)).json();
    const returnTo = target(customer.id);
    const response = await submit({
      intent: "mergeContacts", survivorId: survivor.id, mergedId: merged.id, returnTo,
      survivorUpdatedAt: preview.survivorUpdatedAt, mergedUpdatedAt: preview.mergedUpdatedAt,
    });
    expect(response.status).toBe(status);
    expect(response.headers.get("Location")).toBe(status === 302 ? returnTo : null);
    expect((await people()).map((person) => person.id)).toEqual([survivor.id]);
  });
});
