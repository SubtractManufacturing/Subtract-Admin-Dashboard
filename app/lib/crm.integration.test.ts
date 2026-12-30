import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";

import { createCustomerCommunication, listCustomerCommunications, type CommunicationMethod } from "./crm";
import { db } from "./db";
import { organizationCommunications } from "./db/schema";
import { addContact, archiveAccount, removeContact } from "./organizations/accounts.server";
import { createOrdersFixture } from "~/test/orders-fixture";

const fixture = createOrdersFixture("crm");
afterAll(() => fixture.cleanup());

describe("logging a communication", () => {
  it("stores the trimmed note on the organization and logs a preview on the customer", async () => {
    const author = await fixture.user({ name: "Ada" });
    const customer = await fixture.customer({ contactName: "Jane" });
    const note = `Asked about lead time. ${"x".repeat(200)}`;
    const created = await createCustomerCommunication(
      { customerId: customer.id, contactId: customer.primaryContactId, method: "call", note: `  ${note}\n`, createdBy: author.id },
      { userId: author.id, userEmail: author.email },
    );
    expect(created).toMatchObject({ organizationId: customer.organizationId, note, createdBy: author.id });
    expect((await listCustomerCommunications({ organizationId: customer.organizationId })).items).toEqual([
      expect.objectContaining({
        customerAccountId: customer.id,
        customerDisplayName: customer.displayName,
        contactName: "Jane",
        authorName: "Ada",
        method: "call",
      }),
    ]);
    expect(await fixture.events("customer", customer.id)).toEqual([
      expect.objectContaining({
        eventType: "crm_communication_logged",
        userEmail: author.email,
        description: `Call with ${customer.displayName}`,
        metadata: expect.objectContaining({ communicationId: created.id, notePreview: note.slice(0, 100) }),
      }),
    ]);
  });

  it("refuses bad input and unknown or archived customers, and stores nothing", async () => {
    const author = await fixture.user();
    const customer = await fixture.customer();
    const other = await fixture.customer({ contactName: "Elsewhere" });
    const vendor = await fixture.vendor();
    const valid = { customerId: customer.id, method: "email" as CommunicationMethod, note: "hi", createdBy: author.id };

    const cases: Array<[Partial<typeof valid> & { contactId?: string }, RegExp]> = [
      [{ note: "  \n" }, /Note is required/],
      [{ method: "pigeon" as CommunicationMethod }, /Invalid communication method/],
      [{ customerId: randomUUID() }, /Customer not found/],
      [{ customerId: vendor.id }, /Customer not found/],
      [{ contactId: other.primaryContactId! }, /Contact not found on this Customer/],
    ];
    for (const [change, message] of cases) {
      await expect(createCustomerCommunication({ ...valid, ...change })).rejects.toThrow(message);
    }
    await archiveAccount(customer.id);
    await expect(createCustomerCommunication(valid)).rejects.toThrow(/Customer not found/);
    expect((await listCustomerCommunications({ organizationId: customer.organizationId })).totalCount).toBe(0);
    expect(await fixture.events("customer", customer.id)).toEqual([]);
  });

  it("refuses a contact who was removed from the customer", async () => {
    const author = await fixture.user();
    const customer = await fixture.customer({ contactName: "Jane" });
    const leaver = await addContact(customer.organizationId, { name: "Leaver" });
    await removeContact(customer.organizationId, leaver);
    await expect(
      createCustomerCommunication({ customerId: customer.id, contactId: leaver, method: "email", note: "hi", createdBy: author.id }),
    ).rejects.toThrow(/Contact not found/);
  });
});

describe("the communication list", () => {
  it("pages newest first, clamps out-of-range pages and skips archived entries", async () => {
    const author = await fixture.user();
    const customer = await fixture.customer();
    const { organizationId } = customer;
    await db.insert(organizationCommunications).values(
      [1, 2, 3, 4, 5].map((day) => ({
        organizationId,
        method: "email" as const,
        note: `n${day}`,
        createdBy: author.id,
        createdAt: new Date(Date.UTC(2026, 0, day)),
        isArchived: day === 5,
      })),
    );
    const page = async (number: number) => {
      const result = await listCustomerCommunications({ organizationId, page: number, pageSize: 3 });
      return [result.page, result.totalPages, result.totalCount, result.items.map((i) => i.note).join()];
    };
    expect(await page(1)).toEqual([1, 2, 4, "n4,n3,n2"]);
    expect(await page(2)).toEqual([2, 2, 4, "n1"]);
    expect(await page(99)).toEqual([2, 2, 4, "n1"]);
    expect(await page(-1)).toEqual([1, 2, 4, "n4,n3,n2"]);
    await db.delete(organizationCommunications).where(eq(organizationCommunications.organizationId, organizationId));
    expect(await page(1)).toEqual([1, 1, 0, ""]);
  });
});
