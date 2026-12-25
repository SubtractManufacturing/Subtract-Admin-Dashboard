import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "~/lib/db";
import { accounts, organizationCommunications, organizations } from "~/lib/db/schema";
import * as crm from "~/routes/_protected.crm._index";
import * as customerDetail from "~/routes/_protected.customers.$customerId";
import * as detail from "~/routes/_protected.vendors.$vendorId";
import * as list from "~/routes/_protected.vendors._index";
import { mockServices } from "~/test/mocks/server";
import { STAFF_USERS } from "~/test/mocks/users";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";
import { fetchSigned, routeRecords, storedText, unique } from "~/test/route-records";

mockServices();
const records = routeRecords();
beforeAll(seedStaff);
afterAll(records.cleanup);

type Form = Record<string, string | Blob>;
const open = (id: string) => callLoader(detail.loader, `/vendors/${id}`, { as: "user", params: { vendorId: id } });
const page = async (id: string) => (await open(id)).json();
const post = (id: string, form: Form, as: "admin" | "user" = "user") =>
  callAction(detail.action, `/vendors/${id}`, { as, params: { vendorId: id }, form });
const submit = (form: Form) => callAction(list.action, "/vendors", { as: "user", form });
const loadList = async () => (await callLoader(list.loader, "/vendors", { as: "user" })).json();

async function adoptFrom(response: Response) {
  const id = response.headers.get("Location")!.split("/").pop()!;
  const [account] = await db.select().from(accounts).where(eq(accounts.id, id));
  records.adopt(account);
  return account;
}

const profile = () => ({
  email: `${unique("shop")}@example.com`, phone: "555-0100", contactName: "Vic Vendor",
  discordId: "vic#1", notes: "5-axis", address: "1 Shop St",
});

describe("vendor list", () => {
  it("creates a business vendor with every field and opens it", async () => {
    const companyName = unique("Shop");
    const form = { companyName, ...profile() };
    const response = await submit({ intent: "create", ...form });
    const vendor = await adoptFrom(response);
    expect(response.headers.get("Location")).toBe(`/vendors/${vendor.id}`);
    expect((await page(vendor.id)).vendor).toMatchObject({ kind: "business", displayName: companyName, ...form });
  });

  it("makes a vendor out of an active customer, sharing its details", async () => {
    const customer = await records.customer({ email: `${unique("both")}@example.com` });
    expect((await loadList()).candidates.map((row: { id: string }) => row.id)).toContain(customer.id);
    const response = await submit({ intent: "createFromCustomer", customerId: customer.id });
    const vendor = await adoptFrom(response);
    expect(vendor).toMatchObject({ type: "vendor", organizationId: customer.organizationId });
    const data = await page(vendor.id);
    expect(data.vendor.displayName).toBe(customer.displayName);
    expect(data.customerAccountId).toBe(customer.id);
  });

  it("refuses to make a vendor twice, from an archived customer, or from nothing", async () => {
    const [both, archived] = [await records.customer(), await records.customer()];
    await submit({ intent: "createFromCustomer", customerId: both.id });
    await db.update(accounts).set({ isArchived: true }).where(eq(accounts.id, archived.id));
    const statuses = [];
    for (const customerId of [both.id, archived.id, randomUUID(), "12", ""]) {
      statuses.push((await submit({ intent: "createFromCustomer", customerId })).status);
    }
    expect(statuses).toEqual([409, 409, 409, 409, 400]);
    expect(await db.select().from(accounts).where(eq(accounts.organizationId, both.organizationId))).toHaveLength(2);
    expect(await db.select().from(accounts).where(eq(accounts.organizationId, archived.organizationId))).toHaveLength(1);
  });

  it("quick edit saves the changed fields", async () => {
    const vendor = await records.vendor(profile());
    const name = unique("Renamed");
    const changed = { contactName: "Val", email: "val@example.com", phone: "", address: "2 Shop St", notes: "lathe", discordId: "val#2" };
    await submit({ intent: "update", id: vendor.id, displayName: name, companyName: name, ...changed });
    expect((await page(vendor.id)).vendor).toMatchObject({ kind: "business", displayName: name, ...changed, phone: null });
  });

  it.fails("BUG: changing only the Display Name of a business vendor in quick edit is silently dropped", async () => {
    const vendor = await records.vendor(profile());
    const name = unique("Renamed");
    const response = await submit({ intent: "update", id: vendor.id, companyName: vendor.displayName, ...profile(), displayName: name });
    expect(response.headers.get("Location")).toBe("/vendors");
    expect((await page(vendor.id)).vendor.displayName).toBe(name);
  });

  it("archives a vendor and drops it from the list", async () => {
    const vendor = await records.vendor();
    await submit({ intent: "delete", id: vendor.id });
    expect((await loadList()).vendors.map((row: { id: string }) => row.id)).not.toContain(vendor.id);
    expect((await page(vendor.id)).vendor.isArchived).toBe(true);
  });

  it.each(["update", "delete"])("reports an error for %s on a vendor that does not exist", async (intent) => {
    expect((await submit({ intent, id: randomUUID(), displayName: "Ghost" })).status).toBe(400);
  });
});

describe("opening a vendor", () => {
  it("sends old integer links and merged-away vendors to the right page", async () => {
    const [survivor, merged] = [await records.vendor(), await records.vendor()];
    const legacyId = 1_500_000_000 + Math.floor(Math.random() * 400_000_000);
    await db.update(accounts).set({ legacyVendorId: legacyId, isArchived: true }).where(eq(accounts.id, merged.id));
    await db.update(organizations)
      .set({ isArchived: true, mergedIntoOrganizationId: survivor.organizationId })
      .where(eq(organizations.id, merged.organizationId));
    expect((await open(String(legacyId))).headers.get("Location")).toMatch(/^\/vendors\//);
    expect((await open(merged.id)).headers.get("Location")).toBe(`/vendors/${survivor.id}`);
  });

  it.each(["2147483646", "not-an-id", "00000000-0000-4000-8000-00000000dead"])("answers 404 for %s", async (id) => {
    expect((await open(id)).status).toBe(404);
  });

  it("does not open a customer account as a vendor, and lists only the vendor's own orders", async () => {
    const [customer, vendor] = [await records.customer(), await records.vendor()];
    expect((await open(customer.id)).status).toBe(404);
    const order = await records.order(customer.id, { vendorAccountId: vendor.id });
    await records.order(customer.id);
    expect((await page(vendor.id)).orders.map((row: { id: number }) => row.id)).toEqual([order.id]);
  });
});

describe("vendor page actions", () => {
  it("saving one card leaves the vendor's other details alone", async () => {
    const before = profile();
    const vendor = await records.vendor(before);
    await post(vendor.id, { intent: "updateVendor", phone: "555-0999" });
    expect((await page(vendor.id)).vendor).toMatchObject({ ...before, phone: "555-0999" });
  });

  it("adds a customer account to the same organization, once", async () => {
    const vendor = await records.vendor();
    const response = await post(vendor.id, { intent: "addCustomerAccount" });
    const customer = await adoptFrom(response);
    expect(customer).toMatchObject({ type: "customer", organizationId: vendor.organizationId });
    const again = await post(vendor.id, { intent: "addCustomerAccount" });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await db.select().from(accounts).where(eq(accounts.organizationId, vendor.organizationId))).toHaveLength(2);
  });

  it("uploads, downloads and deletes a file", async () => {
    const vendor = await records.vendor();
    await post(vendor.id, { file: new File(["w9"], "w9.pdf", { type: "application/pdf" }) });
    const [shown] = (await page(vendor.id)).vendor.attachments;
    const { downloadUrl } = await (await post(vendor.id, { intent: "downloadAttachment", attachmentId: shown.id })).json();
    expect(await fetchSigned(downloadUrl)).toBe("w9");
    await post(vendor.id, { intent: "deleteAttachment", attachmentId: shown.id });
    expect(await storedText(shown.s3Key)).toBeNull();
    expect((await page(vendor.id)).vendor.attachments).toEqual([]);
  });

  it("does not delete another vendor's file", async () => {
    const [mine, other] = [await records.vendor(), await records.vendor()];
    const attachment = await records.attachment({ text: "theirs", organizationId: other.organizationId });
    expect((await post(mine.id, { intent: "deleteAttachment", attachmentId: attachment.id }, "admin")).status).toBe(404);
    expect(await storedText(attachment.s3Key)).toBe("theirs");
  });

  it.fails("BUG: a file over 10MB crashes the vendor page instead of saying it is too large", async () => {
    const vendor = await records.vendor();
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.pdf");
    expect(await post(vendor.id, { file: big }).then((response) => response.status, () => 500)).toBe(400);
  });

  it("keeps notes on the vendor they were written on", async () => {
    const [mine, other] = [await records.vendor(), await records.vendor()];
    await post(mine.id, { intent: "createNote", content: "Good on time", createdBy: "Ada" });
    expect((await page(mine.id)).notes.map((note: { content: string }) => note.content)).toEqual(["Good on time"]);
    expect((await page(other.id)).notes).toEqual([]);
  });

  it("archives and returns to the vendor list", async () => {
    const vendor = await records.vendor();
    expect((await post(vendor.id, { intent: "archiveVendor" })).headers.get("Location")).toBe("/vendors");
    expect((await page(vendor.id)).vendor.isArchived).toBe(true);
  });
});

describe("CRM log", () => {
  const log = (form: Record<string, string>) => callAction(crm.action, "/crm", { as: "user", form: { intent: "create", ...form } });
  const load = async (search: string) => (await callLoader(crm.loader, `/crm${search}`, { as: "user" })).json();
  const entriesOf = (organizationId: string) =>
    db.select().from(organizationCommunications).where(eq(organizationCommunications.organizationId, organizationId));

  it("records a call against the customer and contact, signed by the person who logged it", async () => {
    const customer = await records.customer({ contactName: "Ada" });
    const [contact] = (await (await callLoader(customerDetail.loader, `/customers/${customer.id}`, {
      as: "user", params: { customerId: customer.id },
    })).json()).contacts;
    const response = await log({ customerId: customer.id, contactId: contact.id, method: "call", note: "  Wants a requote  " });
    expect(await response.json()).toEqual({ success: true });
    const { items } = await load(`?customerId=${customer.id}`);
    expect(items).toMatchObject([{
      note: "Wants a requote", method: "call", contactName: "Ada", customerAccountId: customer.id,
      createdBy: STAFF_USERS.find((user) => user.role === "User")!.id,
    }]);
  });

  it("filters by customer and pages newest first, clamping pages out of range", async () => {
    const [mine, other] = [await records.customer(), await records.customer()];
    const rows = Array.from({ length: 23 }, (_, index) => ({
      organizationId: mine.organizationId, method: "email" as const, note: `n${index}`,
      createdBy: STAFF_USERS[0].id, createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    }));
    await db.insert(organizationCommunications).values(rows);
    await log({ customerId: other.id, method: "email", note: "other" });

    const first = await load(`?customerId=${mine.id}`);
    expect(first).toMatchObject({ totalCount: 23, page: 1 });
    expect(first.items[0].note).toBe("n22");
    const last = await load(`?customerId=${mine.id}&page=999`);
    expect(last.page).toBe(first.totalPages);
    expect(last.items.at(-1).note).toBe("n0");
    expect((await load(`?customerId=${mine.id}&page=-4`)).page).toBe(1);
  });

  it.each([
    ["no customer", { customerId: "" }],
    ["an old integer customer id", { customerId: "12" }],
    ["a customer that does not exist", { customerId: randomUUID() }],
    ["an unknown method", { method: "pigeon" }],
    ["a blank note", { note: "   " }],
    ["another customer's contact", { contactId: "theirs" }],
  ])("refuses an entry with %s", async (_what, change: Record<string, string>) => {
    const [mine, other] = [await records.customer(), await records.customer({ contactName: "Else" })];
    const [theirs] = (await (await callLoader(customerDetail.loader, `/customers/${other.id}`, {
      as: "user", params: { customerId: other.id },
    })).json()).contacts;
    const form: Record<string, string> = { customerId: mine.id, method: "email", note: "Hi", ...change };
    if (change.contactId) form.contactId = theirs.id;
    expect((await log(form)).status).toBe(400);
    expect(await entriesOf(mine.organizationId)).toEqual([]);
  });
});
