import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "~/lib/db";
import {
  accounts,
  addresses,
  contacts,
  customerAttachments,
  customers as legacyCustomers,
  eventLogs,
  notes,
  organizationAttachments,
  organizationContacts,
  organizations,
  parts,
} from "~/lib/db/schema";
import * as detail from "~/routes/_protected.customers.$customerId";
import * as list from "~/routes/_protected.customers._index";
import * as download from "~/routes/_protected.download.$";
import { mockServices } from "~/test/mocks/server";
import { TEST_USERS } from "~/test/mocks/users";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";
import { fetchSigned, routeRecords, storedText, storeText, unique } from "~/test/route-records";

mockServices();
const records = routeRecords();
beforeAll(seedStaff);
afterAll(records.cleanup);

/** Fixed, because it appears in test names. */
const MISSING = "00000000-0000-4000-8000-00000000dead";

type Role = "admin" | "dev" | "user";
type Form = Record<string, string | Blob>;

const file = (text: string, name: string, type = "application/octet-stream") => new File([text], name, { type });
const open = (id: string, search = "", as: Role = "user") =>
  callLoader(detail.loader, `/customers/${id}${search}`, { as, params: { customerId: id } });
const post = (id: string, form: Form, as: Role = "user") =>
  callAction(detail.action, `/customers/${id}`, { as, params: { customerId: id }, form });
const page = async (id: string) => (await open(id)).json();
const partsOf = (id: string) => db.select().from(parts).where(eq(parts.customerAccountId, id));

const fullProfile = () => ({
  email: `${unique("buyer")}@example.com`,
  phone: "555-0100",
  contactName: "Ada Buyer",
  billingAddressLine1: "1 Bill St",
  billingCity: "Austin",
  shippingAddressLine1: "2 Ship Rd",
  shippingCity: "Dallas",
});

describe("customer list", () => {
  const load = async (search = "") => {
    const response = await callLoader(list.loader, `/customers${search}`, { as: "user" });
    return response.json() as Promise<{ sortBy: string; customers: Array<{ id: string; displayName: string }> }>;
  };

  it("leaves archived customers and vendors out", async () => {
    const [active, archived, vendor] = [await records.customer(), await records.customer(), await records.vendor()];
    await db.update(accounts).set({ isArchived: true }).where(eq(accounts.id, archived.id));
    const ids = (await load()).customers.map((customer) => customer.id);
    expect(ids).toContain(active.id);
    expect(ids).not.toContain(archived.id);
    expect(ids).not.toContain(vendor.id);
  });

  it("orders by name, latest order and latest quote", async () => {
    const tag = unique("Sort");
    const a = await records.customer({ name: `${tag} A` });
    const b = await records.customer({ name: `${tag} B` });
    const c = await records.customer({ name: `${tag} C` });
    await records.order(b.id, { createdAt: new Date("2026-01-03") });
    await records.order(c.id, { createdAt: new Date("2026-01-02") });
    await records.order(a.id, { createdAt: new Date("2026-01-01") });
    await records.quote(c.id, { createdAt: new Date("2026-01-03") });
    await records.quote(a.id, { createdAt: new Date("2026-01-02") });
    await records.quote(b.id, { createdAt: new Date("2026-01-01") });

    const order = async (sort: string) =>
      (await load(`?sort=${sort}`)).customers
        .filter((customer) => customer.displayName.startsWith(tag))
        .map((customer) => customer.displayName.slice(-1))
        .join("");
    expect(await order("name")).toBe("ABC");
    expect(await order("recentOrders")).toBe("BCA");
    expect(await order("recentQuotes")).toBe("CAB");
  });

  it("falls back to the default order for an unknown sort", async () => {
    expect((await load("?sort=drop+table")).sortBy).toBe("default");
  });
});

describe("customer list actions", () => {
  const submit = (form: Form) => callAction(list.action, "/customers", { as: "user", form });

  it("creates a business with its contact and opens it", async () => {
    const name = unique("Acme");
    const email = `${unique("ada")}@example.com`;
    const response = await submit({ intent: "create", companyName: name, contactName: "Ada", email, phone: "555-0101" });
    expect(response.status).toBe(302);
    const id = response.headers.get("Location")!.replace("/customers/", "");
    const [account] = await db.select().from(accounts).where(eq(accounts.id, id));
    records.adopt(account);

    const { customer, contacts: people } = await page(id);
    expect(customer).toMatchObject({ kind: "business", displayName: name, email, phone: "555-0101" });
    expect(people).toMatchObject([{ name: "Ada", email, isPrimary: true }]);
  });

  it("creates an individual under the contact's name", async () => {
    const name = unique("Grace");
    const response = await submit({ intent: "create", companyName: "", contactName: name });
    const id = response.headers.get("Location")!.replace("/customers/", "");
    const [account] = await db.select().from(accounts).where(eq(accounts.id, id));
    records.adopt(account);
    expect((await page(id)).customer).toMatchObject({ kind: "individual", displayName: name });
  });

  it("quick edit changes the name, email and phone and keeps everything else", async () => {
    const customer = await records.customer(fullProfile());
    const name = unique("Renamed");
    const response = await submit({ intent: "update", id: customer.id, displayName: name, email: "new@example.com", phone: "555-0199" });
    expect(response.headers.get("Location")).toBe("/customers");
    expect((await page(customer.id)).customer).toMatchObject({
      kind: "business",
      displayName: name,
      email: "new@example.com",
      phone: "555-0199",
      contactName: "Ada Buyer",
      billingAddressLine1: "1 Bill St",
      shippingCity: "Dallas",
    });
  });

  it("archives a customer without deleting its orders", async () => {
    const customer = await records.customer();
    const order = await records.order(customer.id);
    expect((await submit({ intent: "delete", id: customer.id })).headers.get("Location")).toBe("/customers");
    const { customer: archived, orders } = await page(customer.id);
    expect(archived.isArchived).toBe(true);
    expect(orders.map((row: { id: number }) => row.id)).toEqual([order.id]);
  });

  it.each(["update", "delete"])("reports an error for %s on a customer that does not exist", async (intent) => {
    const response = await submit({ intent, id: randomUUID(), displayName: "Ghost" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/not found/i);
  });
});

describe("opening a customer", () => {
  it("sends an old integer link to the customer's current address", async () => {
    const customer = await records.customer();
    const legacyId = 1_500_000_000 + Math.floor(Math.random() * 400_000_000);
    await db.update(accounts).set({ legacyCustomerId: legacyId }).where(eq(accounts.id, customer.id));
    const response = await open(String(legacyId));
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`/customers/${customer.id}`);
  });

  it.each(["2147483646", "not-an-id", "12abc", MISSING])("answers 404 for %s", async (id) => {
    expect((await open(id)).status).toBe(404);
  });

  it("answers 404 for an integer id too large for the database", async () => {
    const status = await open("99999999999").then((response) => response.status, () => 500);
    expect(status).toBe(404);
  });

  it("does not open a vendor account as a customer", async () => {
    expect((await open((await records.vendor()).id)).status).toBe(404);
  });

  it("sends a merged-away customer to its survivor and says which one it came from", async () => {
    const survivor = await records.customer();
    const merged = await records.customer({ name: "Old & Co" });
    await db.update(accounts).set({ isArchived: true }).where(eq(accounts.id, merged.id));
    await db
      .update(organizations)
      .set({ isArchived: true, mergedIntoOrganizationId: survivor.organizationId })
      .where(eq(organizations.id, merged.organizationId));
    const response = await open(merged.id);
    expect(response.headers.get("Location")).toBe(`/customers/${survivor.id}?mergedFrom=Old%20%26%20Co`);
    expect((await (await open(survivor.id, "?mergedFrom=Old%20%26%20Co")).json()).mergedFrom).toBe("Old & Co");
  });

  it("shows only this customer's orders, quotes, parts and notes", async () => {
    const [mine, other] = [await records.customer(), await records.customer()];
    const order = await records.order(mine.id);
    const quote = await records.quote(mine.id);
    const part = await records.part(mine.id);
    await records.order(other.id);
    await records.quote(other.id);
    await records.part(other.id);
    await post(mine.id, { intent: "createNote", content: "Mine", createdBy: "me" });
    await post(other.id, { intent: "createNote", content: "Theirs", createdBy: "me" });

    const data = await page(mine.id);
    expect(data.orders.map((row: { id: number }) => row.id)).toEqual([order.id]);
    expect(data.quotes.map((row: { id: number }) => row.id)).toEqual([quote.id]);
    expect(data.parts.map((row: { id: string }) => row.id)).toEqual([part.id]);
    expect(data.notes.map((row: { content: string }) => row.content)).toEqual(["Mine"]);
  });
});

describe("editing the profile", () => {
  it.each([
    ["contact details", { email: "changed@example.com", phone: "555-0999" }],
    ["billing address", { billingAddressLine1: "9 New St", billingCity: "Waco" }],
    ["shipping address", { shippingAddressLine1: "8 Dock Rd" }],
    ["payment terms", { paymentTerms: "Net 45" }],
  ])("saving the %s card leaves the other cards alone", async (_card, change) => {
    const before = { ...fullProfile(), paymentTerms: "Net 30" };
    const customer = await records.customer(before);
    const response = await post(customer.id, { intent: "updateCustomer", ...change });
    expect(response.status).toBe(200);
    expect((await page(customer.id)).customer).toMatchObject({ ...before, ...change });
  });

  it("clears a field posted empty", async () => {
    const customer = await records.customer(fullProfile());
    await post(customer.id, { intent: "updateCustomer", phone: "" });
    const saved = (await page(customer.id)).customer;
    expect(saved.phone).toBeNull();
    expect(saved.contactName).toBe("Ada Buyer");
  });

  it("archives from the detail page and returns to the list", async () => {
    const customer = await records.customer();
    expect((await post(customer.id, { intent: "archiveCustomer" })).headers.get("Location")).toBe("/customers");
    const [row] = await db.select().from(accounts).where(eq(accounts.id, customer.id));
    expect(row.isArchived).toBe(true);
  });

  it.each([
    [{ intent: "selfDestruct" }, 400],
    [{ intent: "addVendorAccount" }, 409],
    [{ intent: "deletePart" }, 400],
    [{ intent: "deleteAttachment" }, 400],
    [{ intent: "downloadAttachment", attachmentId: MISSING }, 404],
    [{ intent: "createNote", content: "" , createdBy: "me" }, 400],
    [{ intent: "updateNote", noteId: "x", content: "" }, 400],
    [{ intent: "deleteNote" }, 400],
  ])("refuses %j with %i", async (form, status) => {
    const customer = await records.customer();
    expect((await post(customer.id, form)).status).toBe(status);
  });

  it("answers 404 when acting on a customer that does not exist", async () => {
    expect((await post(randomUUID(), { intent: "archiveCustomer" })).status).toBe(404);
  });
});

describe("contacts and addresses", () => {
  const peopleOf = async (id: string) =>
    (await page(id)).contacts as Array<{ id: string; name: string; isPrimary: boolean }>;

  it("adds a contact, makes it primary, and removes the old one", async () => {
    const customer = await records.customer(fullProfile());
    const added = await post(customer.id, { intent: "addContact", contactName: "Bob", email: `${unique("bob")}@example.com` });
    expect(added.status).toBe(200);
    const [ada, bob] = ["Ada Buyer", "Bob"].map(
      (name) => async () => (await peopleOf(customer.id)).find((person) => person.name === name),
    );
    expect(await bob()).toMatchObject({ isPrimary: false });

    await post(customer.id, { intent: "setPrimaryContact", contactId: (await bob())!.id });
    expect(await ada()).toMatchObject({ isPrimary: false });
    expect((await page(customer.id)).customer.contactName).toBe("Bob");

    await post(customer.id, { intent: "removeContact", contactId: (await ada())!.id });
    expect((await peopleOf(customer.id)).map((person) => person.name)).toEqual(["Bob"]);
  });

  it("refuses to remove the only contact", async () => {
    const customer = await records.customer(fullProfile());
    const [ada] = await peopleOf(customer.id);
    const response = await post(customer.id, { intent: "removeContact", contactId: ada.id });
    expect(response.status).toBe(409);
    expect(await peopleOf(customer.id)).toHaveLength(1);
  });

  it("does not let one customer's page change another customer's contact", async () => {
    const [mine, other] = [await records.customer(fullProfile()), await records.customer(fullProfile())];
    const [theirs] = await peopleOf(other.id);
    const response = await post(mine.id, { intent: "updateContact", contactId: theirs.id, contactName: "Hijacked" });
    expect(response.status).toBe(404);
    const [row] = await db.select().from(contacts).where(eq(contacts.id, theirs.id));
    expect(row.name).toBe("Ada Buyer");
  });

  it("does not add a second contact to an individual", async () => {
    const person = await records.customer({ kind: "individual", contactName: "Solo" });
    expect((await post(person.id, { intent: "addContact", contactName: "Second" })).status).toBe(409);
    const links = await db.select().from(organizationContacts).where(eq(organizationContacts.organizationId, person.organizationId));
    expect(links).toHaveLength(1);
  });

  it("adds an address used for billing and default shipping in one step", async () => {
    const customer = await records.customer(fullProfile());
    const response = await post(customer.id, {
      intent: "addAddress", label: "HQ", line1: "7 New Way", city: "Reno", makeDefaultShipping: "true", useForBilling: "true",
    });
    expect(response.status).toBe(200);
    expect((await page(customer.id)).customer).toMatchObject({
      billingAddressLine1: "7 New Way",
      shippingAddressLine1: "7 New Way",
    });
  });

  it("keeps the billing address until another one is chosen", async () => {
    const customer = await records.customer(fullProfile());
    const { addresses: rows, customer: record } = await page(customer.id);
    const refused = await post(customer.id, { intent: "archiveAddress", addressId: record.billingAddressId });
    expect(refused.status).toBe(409);

    const shipping = rows.find((row: { isDefaultShipping: boolean }) => row.isDefaultShipping);
    await post(customer.id, { intent: "setBillingAddress", addressId: shipping.id });
    expect((await post(customer.id, { intent: "archiveAddress", addressId: record.billingAddressId })).status).toBe(200);
    expect((await page(customer.id)).customer.billingAddressLine1).toBe("2 Ship Rd");
  });

  it("does not let one customer bill to another customer's address", async () => {
    const [mine, other] = [await records.customer(fullProfile()), await records.customer(fullProfile())];
    const [theirs] = await db.select().from(addresses).where(eq(addresses.organizationId, other.organizationId));
    expect((await post(mine.id, { intent: "setBillingAddress", addressId: theirs.id })).status).toBe(404);
    expect((await page(mine.id)).customer.billingAddressLine1).toBe("1 Bill St");
  });
});

describe("notes", () => {
  it("adds, edits and removes a note", async () => {
    const customer = await records.customer();
    const { note } = await (await post(customer.id, { intent: "createNote", content: "Call back", createdBy: "Ada" })).json();
    await post(customer.id, { intent: "updateNote", noteId: note.id, content: "Called" });
    const listed = await (await post(customer.id, { intent: "getNotes" })).json();
    expect(listed.notes.map((row: { content: string }) => row.content)).toEqual(["Called"]);
    // Signed by whoever is signed in, whatever the form says.
    expect(note.createdBy).toBe(TEST_USERS.user.id);

    await post(customer.id, { intent: "deleteNote", noteId: note.id });
    expect((await page(customer.id)).notes).toEqual([]);
    const [row] = await db.select().from(notes).where(eq(notes.id, note.id));
    expect(row).toMatchObject({ content: "Called", isArchived: true });
  });
});

describe("customer files", () => {
  const upload = (id: string, content: File, extra: Form = {}) => post(id, { file: content, _noRedirect: "1", ...extra });

  it("stores the uploaded file, lists it and records who added it", async () => {
    const customer = await records.customer();
    const response = await upload(customer.id, file("terms", "NDA signed.pdf", "application/pdf"));
    const { attachmentId } = await response.json();
    const attachment = await records.find(attachmentId);
    expect(attachment).toMatchObject({ fileName: "NDA signed.pdf", contentType: "application/pdf", fileSize: 5 });
    expect(await storedText(attachment!.s3Key)).toBe("terms");
    expect((await page(customer.id)).customer.attachments.map((row: { id: string }) => row.id)).toEqual([attachmentId]);

    const { downloadUrl } = await (await post(customer.id, { intent: "downloadAttachment", attachmentId })).json();
    expect(await fetchSigned(downloadUrl)).toBe("terms");
    const linked = await db
      .select()
      .from(eventLogs)
      .where(and(eq(eventLogs.entityId, customer.id), eq(eventLogs.eventType, "attachment_linked")));
    expect(linked).toMatchObject([{ userEmail: "user@staff.example" }]);
  });

  it("keeps two uploads with the same name apart", async () => {
    const customer = await records.customer();
    const ids = [];
    for (const text of ["first", "second"]) {
      ids.push((await (await upload(customer.id, file(text, "po.pdf"))).json()).attachmentId);
    }
    const stored = await Promise.all(ids.map(async (id) => storedText((await records.find(id))!.s3Key)));
    expect(stored).toEqual(["first", "second"]);
  });

  it("refuses a form without a file", async () => {
    const customer = await records.customer();
    const response = await callAction(detail.action, `/customers/${customer.id}`, {
      as: "user", params: { customerId: customer.id }, form: { other: new Blob(["x"]) },
    });
    expect(response.status).toBe(400);
  });

  it("refuses a file over 10MB", async () => {
    const customer = await records.customer();
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.pdf");
    const status = await upload(customer.id, big).then((response) => response.status, () => 500);
    expect(status).toBe(400);
  });

  it("deletes the file from the customer and from storage", async () => {
    const customer = await records.customer();
    const attachment = await records.attachment({ text: "old", organizationId: customer.organizationId });
    const response = await post(customer.id, { intent: "deleteAttachment", attachmentId: attachment.id });
    expect(response.headers.get("Location")).toBe(`/customers/${customer.id}`);
    expect(await records.find(attachment.id)).toBeNull();
    expect(await storedText(attachment.s3Key)).toBeNull();
    const [deleted] = await db.select().from(eventLogs)
      .where(and(eq(eventLogs.entityId, attachment.id), eq(eventLogs.eventType, "attachment_deleted")));
    expect(deleted.userEmail).toBe("user@staff.example");
  });

  it("only unlinks a file the pre-merge tables still point at, so no history loses its file", async () => {
    const customer = await records.customer();
    const attachment = await records.attachment({ text: "2023 NDA", organizationId: customer.organizationId });
    const [legacy] = await db.insert(legacyCustomers).values({ displayName: unique("Legacy") }).returning();
    await db.insert(customerAttachments).values({ customerId: legacy.id, attachmentId: attachment.id });
    try {
      expect((await post(customer.id, { intent: "deleteAttachment", attachmentId: attachment.id })).status).toBe(302);
      expect((await page(customer.id)).customer.attachments).toEqual([]);
      expect(await storedText(attachment.s3Key)).toBe("2023 NDA");
      expect(await records.find(attachment.id)).not.toBeNull();
    } finally {
      await db.delete(customerAttachments).where(eq(customerAttachments.customerId, legacy.id));
      await db.delete(legacyCustomers).where(eq(legacyCustomers.id, legacy.id));
    }
  });

  it("does not delete a file that belongs to another customer", async () => {
    const [mine, other] = [await records.customer(), await records.customer()];
    const attachment = await records.attachment({ text: "theirs", organizationId: other.organizationId });
    expect((await post(mine.id, { intent: "deleteAttachment", attachmentId: attachment.id }, "admin")).status).toBe(404);
    expect(await storedText(attachment.s3Key)).toBe("theirs");
  });

  it.each([["user", false], ["dev", true], ["admin", true]] as const)(
    "a protected file deleted by %s: removed is %s",
    async (role, removed) => {
      const customer = await records.customer();
      const attachment = await records.attachment({ text: "audit copy", isProtected: true, organizationId: customer.organizationId });
      await post(customer.id, { intent: "deleteAttachment", attachmentId: attachment.id }, role);
      expect(await storedText(attachment.s3Key)).toBe(removed ? null : "audit copy");
      const links = await db.select().from(organizationAttachments).where(eq(organizationAttachments.attachmentId, attachment.id));
      expect(links).toHaveLength(removed ? 0 : 1);
    },
  );
});

describe("customer parts", () => {
  const thumb = () => file("png-bytes", "thumb.png", "image/png");

  it("creates a part with its model, mesh and thumbnail", async () => {
    const customer = await records.customer();
    const response = await post(customer.id, {
      intent: "createPart", partName: "Housing", material: "6061", tolerance: "0.1", finishing: "Anodize", notes: "rush",
      modelFile: file("solid", "housing.step"), meshFile: file("mesh", "housing.stl"), thumbnailFile: thumb(),
    });
    expect(response.headers.get("Location")).toBe(`/customers/${customer.id}`);
    const [part] = await partsOf(customer.id);
    expect(part).toMatchObject({ partName: "Housing", material: "6061", tolerance: "0.1", finishing: "Anodize", notes: "rush" });
    expect(await storedText(part.partFileUrl!.replace("/attachments/s3/", ""))).toBe("solid");
    expect(await storedText(part.partMeshUrl!.replace("/attachments/s3/", ""))).toBe("mesh");
    const [shown] = (await page(customer.id)).parts;
    expect(await fetchSigned(shown.thumbnailUrl)).toBe("png-bytes");
  });

  it("refuses a part without a name and stores nothing", async () => {
    const customer = await records.customer();
    expect((await post(customer.id, { intent: "createPart", partName: "", modelFile: file("x", "x.step") })).status).toBe(400);
    expect(await partsOf(customer.id)).toEqual([]);
  });

  it("edits a part without losing its files", async () => {
    const customer = await records.customer();
    const part = await records.part(customer.id, { partFileUrl: "a.step", partMeshUrl: "a.glb", thumbnailUrl: "a.png", material: "Steel" });
    await post(customer.id, { intent: "updatePart", partId: part.id, partName: "Renamed", material: "Titanium", thumbnailFile: file("", "") });
    const [saved] = await partsOf(customer.id);
    expect(saved).toMatchObject({
      partName: "Renamed", material: "Titanium", partFileUrl: "a.step", partMeshUrl: "a.glb", thumbnailUrl: "a.png",
    });
  });

  it("removes a thumbnail and its stored file", async () => {
    const customer = await records.customer();
    const key = await storeText(`part-thumbnails/${randomUUID()}.png`, "old");
    const part = await records.part(customer.id, { thumbnailUrl: key });
    await post(customer.id, { intent: "updatePart", partId: part.id, partName: "P", deleteThumbnail: "true", thumbnailFile: file("", "") });
    expect((await partsOf(customer.id))[0].thumbnailUrl).toBeNull();
    expect(await storedText(key)).toBeNull();
  });

  it("archives a part instead of deleting it", async () => {
    const customer = await records.customer();
    const part = await records.part(customer.id);
    await post(customer.id, { intent: "deletePart", partId: part.id });
    expect((await partsOf(customer.id))[0].isArchived).toBe(true);
    expect((await page(customer.id)).parts).toEqual([]);
  });

  it("shows a thumbnail replaced from the customer page", async () => {
    const customer = await records.customer();
    const part = await records.part(customer.id);
    await post(customer.id, { intent: "updatePart", partId: part.id, partName: "P", thumbnailFile: thumb() });
    const [shown] = (await page(customer.id)).parts;
    expect(await fetchSigned(shown.thumbnailUrl)).toBe("png-bytes");
  });

  it.each([["part", "modelFile", "housing.step"], ["mesh", "meshFile", "housing.stl"]])(
    "downloads the %s file uploaded on the customer page",
    async (type, field, name) => {
      const customer = await records.customer();
      await post(customer.id, { intent: "createPart", partName: "Housing", [field]: file("contents", name) });
      const [part] = await partsOf(customer.id);
      const response = await callLoader(download.loader, `/download/${type}/${part.id}`, {
        as: "user", params: { "*": `${type}/${part.id}` },
      });
      // The mesh route answers with a signed link.
      const text = type === "mesh" ? await fetchSigned((await response.json()).url) : await response.text();
      expect(text).toBe("contents");
    },
  );

  it.each([["part", "partFileUrl"], ["mesh", "partMeshUrl"]])(
    "still downloads a %s file stored as /attachments/s3/<key>",
    async (type, column) => {
      const customer = await records.customer();
      const key = await storeText(`orders/${randomUUID()}/1700-housing.step`, "contents");
      const part = await records.part(customer.id, { [column]: `/attachments/s3/${key}` });
      const response = await callLoader(download.loader, `/download/${type}/${part.id}`, {
        as: "user", params: { "*": `${type}/${part.id}` },
      });
      const text = type === "mesh" ? await fetchSigned((await response.json()).url) : await response.text();
      expect(text).toBe("contents");
    },
  );

  it("only lets Admin and Dev use the part asset repair tools", async () => {
    const customer = await records.customer();
    const part = await records.part(customer.id, { partMeshUrl: "m.glb", thumbnailUrl: "t.png" });
    const form = { intent: "partAssetAdmin", operation: "clearMeshAndThumbnail", partId: part.id };
    expect((await post(customer.id, form, "user")).status).toBe(403);
    expect((await partsOf(customer.id))[0].thumbnailUrl).toBe("t.png");
    const allowed = await post(customer.id, form, "admin");
    expect(allowed.status).toBe(200);
    expect((await partsOf(customer.id))[0]).toMatchObject({ thumbnailUrl: null, partMeshUrl: null });
  });
});
