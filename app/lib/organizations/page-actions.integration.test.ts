import "~/test/unlocked-stage";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";

import { createOrdersFixture } from "~/test/orders-fixture";
import { listOrganizationAddresses, listOrganizationContacts } from "./accounts.server";
import { handleOrganizationIntent, type OrganizationIntent } from "./page-actions.server";

const fixture = createOrdersFixture("orgpage");
afterAll(() => fixture.cleanup());

type Account = Parameters<typeof handleOrganizationIntent>[2];
async function run(account: Account, intent: OrganizationIntent, fields: Record<string, string> = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const response = await handleOrganizationIntent(intent, form, account, { userEmail: "staff@example.com" });
  return { status: response.status, body: await response.json() };
}
const contact = async (account: Account, name: string) =>
  (await listOrganizationContacts(account.organizationId)).find((c) => c.name === name);
const address = async (account: Account, line1: string) =>
  (await listOrganizationAddresses(account.organizationId)).find((a) => a.line1 === line1);

describe("contacts and addresses on a customer or vendor page", () => {
  it.each([
    ["updateContact", "Contact is required"],
    ["setPrimaryContact", "Contact is required"],
    ["removeContact", "Contact is required"],
    ["updateAddress", "Address is required"],
    ["setDefaultShipping", "Address is required"],
    ["archiveAddress", "Address is required"],
  ] as const)("%s without a valid id is refused and leaves no event", async (intent, error) => {
    const vendor = await fixture.vendor();
    const before = await fixture.events("vendor", vendor.id);
    expect(await run(vendor, intent)).toMatchObject({ status: 400, body: { error } });
    expect((await run(vendor, intent, { contactId: "12", addressId: "12" })).status).toBe(400);
    expect(await fixture.events("vendor", vendor.id)).toEqual(before);
  });

  it("an edit changes the fields it sends, clears blank ones and leaves the rest", async () => {
    const vendor = await fixture.vendor();
    await run(vendor, "addContact", { contactName: "Bo", title: "Owner", phone: "555-0100" });
    const bo = (await contact(vendor, "Bo"))!;
    await run(vendor, "updateContact", { contactId: bo.id, contactName: " Beau ", title: "  " });
    expect(await contact(vendor, "Beau")).toMatchObject({ id: bo.id, title: null, phone: "555-0100" });

    await run(vendor, "addAddress", { line1: "1 Dock Rd", line2: "Bay 4", city: "Reno" });
    const dock = (await address(vendor, "1 Dock Rd"))!;
    await run(vendor, "updateAddress", { addressId: dock.id, line2: "", city: "Sparks" });
    expect(await address(vendor, "1 Dock Rd")).toMatchObject({ id: dock.id, line2: null, city: "Sparks" });
  });

  it("puts each change on the account's timeline with who made it", async () => {
    const vendor = await fixture.vendor();
    await run(vendor, "addContact", { contactName: "Bo", makePrimary: "true" });
    const bo = (await contact(vendor, "Bo"))!;
    await run(vendor, "addAddress", { line1: "1 Dock Rd" });
    await run(vendor, "addAddress", { line1: "2 Dock Rd" });
    const [first, second] = [(await address(vendor, "1 Dock Rd"))!, (await address(vendor, "2 Dock Rd"))!];
    await run(vendor, "setDefaultShipping", { addressId: second.id });
    await run(vendor, "archiveAddress", { addressId: first.id });
    const events = (await fixture.events("vendor", vendor.id)).filter((e) => e.eventType.startsWith("organization_"));
    expect(events.map((e) => [e.eventType, e.title, (e.metadata as { subjectId: string }).subjectId])).toEqual([
      ["organization_add_contact", "Contact added", bo.id],
      ["organization_add_address", "Address added", first.id],
      ["organization_add_address", "Address added", second.id],
      ["organization_set_default_shipping", "Default shipping address changed", second.id],
      ["organization_archive_address", "Address removed", first.id],
    ]);
    expect(new Set(events.map((e) => e.userEmail))).toEqual(new Set(["staff@example.com"]));
    expect(await address(vendor, "1 Dock Rd")).toBeUndefined();
  });

  it("an unknown contact is a 404 with the reason, and logs nothing", async () => {
    const vendor = await fixture.vendor();
    const result = await run(vendor, "removeContact", { contactId: randomUUID() });
    expect(result).toMatchObject({ status: 404, body: { intent: "removeContact", error: expect.any(String) } });
    expect((await fixture.events("vendor", vendor.id)).map((e) => e.eventType)).not.toContain("organization_remove_contact");
  });
});
