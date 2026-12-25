// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AddressRecord, ContactRecord } from "~/lib/organizations/types";
import { fieldUnder, renderInApp, type Submission } from "~/test/components-harness";
import { AddressesSection } from "./AddressesSection";
import { ContactsSection } from "./ContactsSection";

const address = (id: string, changes: Partial<AddressRecord> = {}): AddressRecord => ({
  id, organizationId: "org", label: id, line1: "1 Main St", line2: null, city: "Gary", state: "IN", postalCode: "46401", country: "US", isDefaultShipping: false, ...changes,
});
const contact = (id: string, name: string, changes: Partial<ContactRecord> = {}): ContactRecord => ({
  id, linkId: `link-${id}`, name, title: null, email: `${id}@acme.test`, phone: null, discordId: null, role: null, isPrimary: false, emails: [`${id}@acme.test`], otherOrganizations: [], ...changes,
});
const plant = address("Plant", { isDefaultShipping: true });
const office = address("Office");
const depot = address("Depot");
const ann = contact("ann", "Ann", { isPrimary: true });
const bob = contact("bob", "Bob", { title: "Buyer", emails: ["bob@acme.test", "robert@old.test"], otherOrganizations: [{ id: "o2", name: "Beta" }] });

const confirm = vi.fn(() => true);
beforeEach(() => void vi.stubGlobal("confirm", confirm.mockReset().mockReturnValue(true)));
afterEach(() => vi.unstubAllGlobals());

type Respond = (s: Submission) => unknown;
const addresses = (props: Partial<ComponentProps<typeof AddressesSection>> = {}, respond: Respond = () => ({ ok: true })) =>
  setup(<AddressesSection addresses={[plant, office, depot]} billingAddressId="Office" accountLabel="Customer" {...props} />, { respond });
const contacts = (props: Partial<ComponentProps<typeof ContactsSection>> = {}, respond: Respond = () => ({ ok: true }), load?: (url: URL) => unknown) =>
  setup(<ContactsSection contacts={[ann, bob]} returnTo="/customers/1" {...props} />, { respond, load });

function setup(ui: Parameters<typeof renderInApp>[0], options: Parameters<typeof renderInApp>[1]) {
  const app = renderInApp(ui, options);
  const menu = (name: string) => app.user.click(screen.getByRole("button", { name: `Actions for ${name}` }));
  return {
    ...app,
    menu,
    click: (name: string) => app.user.click(screen.getByRole("button", { name })),
    choices: async (name: string) => {
      await menu(name);
      const items = within(screen.getByRole("button", { name: `Actions for ${name}` }).parentElement!).getAllByRole("button").slice(1);
      return items.map((item) => item.textContent);
    },
  };
}

describe("AddressesSection", () => {
  it("offers only the changes that make sense for each address", async () => {
    const page = addresses();
    expect(await page.choices("Plant")).toEqual(["Edit", "Set as billing", "Remove"]);
    expect(await page.choices("Office")).toEqual(["Edit", "Set default shipping"]);
    expect(await page.choices("Depot")).toEqual(["Edit", "Set default shipping", "Set as billing", "Remove"]);
  });

  it.each([
    ["Set default shipping", "setDefaultShipping"],
    ["Set as billing", "setBillingAddress"],
  ])("%s changes the chosen address", async (choice, intent) => {
    const page = addresses();
    await page.menu("Depot");
    await page.click(choice);
    await waitFor(() => expect(page.submissions.map((s) => s.fields)).toEqual([{ intent, addressId: "Depot" }]));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("asks before removing an address", async () => {
    const page = addresses();
    confirm.mockReturnValue(false);
    await page.menu("Depot");
    await page.click("Remove");
    expect(page.submissions).toHaveLength(0);
    confirm.mockReturnValue(true);
    await page.menu("Depot");
    await page.click("Remove");
    await waitFor(() => expect(page.submissions.map((s) => s.fields)).toEqual([{ intent: "archiveAddress", addressId: "Depot" }]));
  });

  it("saves an edit and closes the form", async () => {
    const page = addresses();
    await page.click("Edit Office");
    await page.user.clear(fieldUnder("City"));
    await page.user.type(fieldUnder("City"), "Muncie");
    await page.click("Save");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument());
    expect(page.submissions[0].fields).toMatchObject({ intent: "updateAddress", addressId: "Office", city: "Muncie", line1: "1 Main St" });
  });

  it("keeps a new address on screen when the server refuses it", async () => {
    const page = addresses({}, () => ({ error: "City is required" }));
    await page.click("Add");
    await page.user.type(fieldUnder("Address line 1"), "9 Dock Rd");
    await page.user.click(screen.getByRole("checkbox", { name: "Use for billing" }));
    await page.click("Add address");
    expect(await screen.findByRole("alert")).toHaveTextContent("City is required");
    expect(fieldUnder("Address line 1")).toHaveValue("9 Dock Rd");
    expect(page.submissions[0].fields).toMatchObject({ intent: "addAddress", line1: "9 Dock Rd", country: "US", useForBilling: "true" });
    expect(page.submissions[0].fields).not.toHaveProperty("makeDefaultShipping");
  });
});

describe("ContactsSection", () => {
  it("shows who someone is, with old emails and other organizations", () => {
    contacts();
    expect(screen.getByRole("button", { name: "Edit Bob" })).toHaveTextContent(
      /Bob.*Buyer.*bob@acme\.test.*Also known as: robert@old\.test.*Also at: Beta/,
    );
  });

  it("makes another contact primary", async () => {
    const page = contacts();
    expect(screen.getByRole("button", { name: "Primary contact · Ann" })).toBeDisabled();
    await page.click("Make Bob primary");
    await waitFor(() => expect(page.submissions.map((s) => s.fields)).toEqual([{ intent: "setPrimaryContact", contactId: "bob" }]));
  });

  it("asks before removing someone, and never removes the last contact", async () => {
    const page = contacts();
    confirm.mockReturnValue(false);
    await page.menu("Bob");
    await page.click("Remove");
    expect(confirm).toHaveBeenCalledWith("Remove Bob from this Organization?");
    expect(page.submissions).toHaveLength(0);
    confirm.mockReturnValue(true);
    await page.menu("Bob");
    await page.click("Remove");
    await waitFor(() => expect(page.submissions.map((s) => s.fields)).toEqual([{ intent: "removeContact", contactId: "bob" }]));
    page.unmount();
    expect(await contacts({ contacts: [ann] }).choices("Ann")).toEqual(["Edit"]);
  });

  it("offers no merge without the right, and no new contact when not allowed", async () => {
    const page = contacts({ allowAdd: false });
    expect(await page.choices("Bob")).toEqual(["Edit", "Make primary", "Remove"]);
    expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
  });

  it("adds a contact", async () => {
    const page = contacts();
    await page.click("Add");
    await page.user.type(fieldUnder("Name"), "Cy");
    await page.user.type(fieldUnder("Phone"), "3172244251");
    await page.click("Add contact");
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields).toMatchObject({ intent: "addContact", contactName: "Cy", phone: "+1 (317) 224-4251" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Add contact" })).not.toBeInTheDocument());
  });

  it.fails("BUG: opening and saving a contact rewrites a phone number from abroad", async () => {
    const page = contacts({ contacts: [contact("eva", "Eva", { phone: "+49 30 1234567" })] });
    await page.click("Edit Eva");
    await page.click("Save");
    await waitFor(() => expect(page.submissions).toHaveLength(1));
    expect(page.submissions[0].fields.phone.replace(/\D/g, "")).toBe("49301234567");
  });
});

describe("the actions menu", () => {
  it("is used with the keyboard: arrows wrap, Escape gives the focus back", async () => {
    const page = addresses();
    await page.menu("Depot");
    const item = (name: string) => screen.getByRole("button", { name });
    expect(item("Edit")).toHaveFocus();
    await page.user.keyboard("{ArrowUp}");
    expect(item("Remove")).toHaveFocus();
    await page.user.keyboard("{ArrowDown}{ArrowDown}");
    expect(item("Set default shipping")).toHaveFocus();
    await page.user.keyboard("{Escape}");
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    expect(item("Actions for Depot")).toHaveFocus();
    expect(item("Actions for Depot")).toHaveAttribute("aria-expanded", "false");
  });

  it("closes when something else is clicked", async () => {
    const page = addresses();
    await page.menu("Depot");
    await page.user.click(screen.getByRole("heading", { name: "Addresses" }));
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });
});

describe("merging contacts", () => {
  const preview = (survivorId: string, mergedId: string) => ({
    preview: {
      survivor: { id: survivorId, name: survivorId, emails: [] },
      merged: { id: mergedId, name: mergedId, emails: [] },
      retainedEmails: ["bob@acme.test"],
      joinsOrganizations: [{ id: "o2", name: "Beta" }],
      communications: 4,
      conflicts: [
        { field: "title", label: "Title", survivorValue: "Owner", mergedValue: "Buyer", requiresExplicitChoice: false, defaultChoice: "survivor" },
        { field: "discordId", label: "Discord", survivorValue: "111", mergedValue: "222", requiresExplicitChoice: true, defaultChoice: "survivor" },
      ],
      autoFills: [{ field: "phone", label: "Phone", value: "555" }],
      survivorUpdatedAt: "2026-03-01T00:00:00.000Z",
      mergedUpdatedAt: "2026-03-02T00:00:00.000Z",
    },
  });
  const load = (url: URL) => preview(url.searchParams.get("survivor")!, url.searchParams.get("merged")!);
  const start = async (respond?: Respond) => {
    const page = contacts({ canMerge: true }, respond, load);
    await page.menu("Bob");
    await page.click("Merge with…");
    await screen.findByText("Emails kept as aliases: bob@acme.test");
    return page;
  };
  const merge = () => screen.getByRole("button", { name: "Merge Contacts" });

  it("keeps the primary contact, says what will happen and waits for the required choice", async () => {
    const page = await start(() => new Promise(() => {}));
    expect(screen.getByRole("combobox", { name: "Keep" })).toHaveValue("ann");
    expect(screen.getByText("Also joins: Beta")).toBeVisible();
    expect(screen.getByText("4 logged communication(s) move to the kept Contact")).toBeVisible();
    expect(screen.getByRole("radio", { name: "Owner" })).toBeChecked();
    expect(merge()).toBeDisabled();
    await page.user.click(screen.getByRole("radio", { name: "222" }));
    await page.user.dblClick(merge());
    expect(merge()).toBeDisabled();
    expect(page.submissions).toHaveLength(1);
    expect(page.submissions[0]).toMatchObject({
      path: "/customers/merge",
      fields: {
        intent: "mergeContacts", survivorId: "ann", mergedId: "bob", returnTo: "/customers/1",
        survivorUpdatedAt: "2026-03-01T00:00:00.000Z", mergedUpdatedAt: "2026-03-02T00:00:00.000Z",
        "choice:title": "survivor", "choice:discordId": "merged",
      },
    });
  });

  it("asks again when the direction is swapped, and refuses to merge someone with themselves", async () => {
    const page = await start();
    await page.user.click(screen.getByRole("radio", { name: "222" }));
    await page.click("Keep the other one instead");
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Keep" })).toHaveValue("bob"));
    await waitFor(() => expect(screen.getByRole("radio", { name: "222" })).not.toBeChecked());
    expect(merge()).toBeDisabled();
    await page.user.selectOptions(screen.getByRole("combobox", { name: "Keep" }), "Ann (ann@acme.test)");
    expect(screen.getByText("Pick two different Contacts.")).toBeVisible();
    expect(merge()).toBeDisabled();
  });

  it("shows why a merge was refused", async () => {
    const page = await start(() => ({ error: "Ann changed in the meantime" }));
    await page.user.click(screen.getByRole("radio", { name: "111" }));
    await page.user.click(merge());
    expect(await screen.findByText("Ann changed in the meantime")).toBeVisible();
    expect(screen.getByRole("dialog", { name: "Merge Contacts" })).toBeInTheDocument();
  });
});
