import { describe, it, expect } from "vitest";
import {
  planContacts,
  contactMatches,
  decisions,
  suggestGroups,
  type GroupRow,
} from "./groups";

function member(id: number, overrides: Partial<GroupRow> = {}): GroupRow {
  return {
    key: "customer:" + id,
    type: "customer",
    id,
    fingerprint: "",
    displayName: "River",
    name: "River",
    kind: "business",
    companyName: null,
    contactName: null,
    person: null,
    title: null,
    email: null,
    phone: null,
    aliases: [],
    shipping: null,
    billing: null,
    terms: null,
    discordId: null,
    notes: null,
    legacyAddress: null,
    ...overrides,
  };
}

describe("group suggestions", () => {
  it("uses mapped names when the raw contact contains only whitespace", () => {
    const rows = [member(1, { contactName: "  ", person: "Ada Lee" }), member(2, { person: "Ada Lee" })];
    for (const suggest of [suggestGroups, contactMatches])
      expect(suggest(rows)[0].reasons).toEqual(["Contact · ada lee"]);
  });

  it("explains normalized signals, orders stronger matches first and never groups records on blanks", () => {
    const rows = [
      member(1, {
        aliases: ["shared@gmail.com", "jen@river.example"],
        phone: "(555) 123",
        contactName: "Ana  Lee",
        companyName: "River, Inc.",
      }),
      member(2, {
        aliases: ["shared@gmail.com"],
        phone: "555-123",
        contactName: "ana lee",
        companyName: "River Inc",
      }),
      member(3, { aliases: ["pat@river.example", "sales@river.example"] }),
      member(4),
    ];
    const pairs = suggestGroups(rows);
    expect(pairs.map((p) => p.keys)).toEqual([
      ["customer:1", "customer:3"],
      ["customer:1", "customer:2"],
    ]);
    expect(pairs[0].reasons).toEqual(["Domain · river.example"]);
    expect(pairs[1].reasons).toEqual([
      "Company · river inc",
      "Contact · ana lee",
      "Phone · 555123",
      "Email · shared@gmail.com",
    ]);
  });
});

describe("field decisions", () => {
  it("keeps identical contacts distinct and compares structured address fields", () => {
    const rows = [member(1), member(2)];
    const address = {
      label: "Shipping",
      line1: "Dock",
      line2: null,
      city: null,
      state: null,
      postalCode: null,
      country: "US",
      isDefaultShipping: true,
    };
    rows[0].shipping = address;
    rows[1].shipping = { ...address, line1: null, line2: "Dock" };
    const shipping = decisions(rows, rows[0].key, {}).find(o => o.field === "shipping")!;
    expect(shipping.options.map(o => o.text)).toEqual([
      "Line 1: Dock · Country: US", "Line 2: Dock · Country: US",
    ]);
    expect(
      decisions(rows, rows[0].key, {})
        .filter((o) => !o.selected)
        .map((o) => o.field),
    ).toEqual(["primary", "shipping"]);
  });
  it("allows per-role terms and billing without changing which account survives", () => {
    const one = member(1, { terms: "Net 15" });
    const two = member(2, { terms: "Net 30" });
    const shop = member(3, {
      type: "vendor",
      key: "vendor:3",
      terms: "Due on receipt",
    });
    const options = decisions([one, two, shop], one.key, {
      customerAccount: two.key,
      customerTerms: two.key,
      customerBilling: two.key,
    });
    expect(
      Object.fromEntries(options.map((o) => [o.field, o.selected])),
    ).toMatchObject({
      customerAccount: one.key,
      customerTerms: two.key,
      customerBilling: two.key,
      vendorAccount: shop.key,
      vendorTerms: shop.key,
    });
  });
});

describe("Contact consolidation", () => {
  const a = member(1, {
    person: "Alex",
    email: "a@example.org",
    aliases: ["a@example.org", "old@example.org"],
    phone: "555-1234",
  });
  const b = member(2, {
    type: "vendor",
    key: "vendor:2",
    person: "Alex",
    email: "b@example.org",
    aliases: ["b@example.org", "old@example.org"],
    phone: "5551234",
    title: "Owner",
  });
  const c = member(3, { person: "Lee", aliases: ["lee@example.org"] });
  const rows = [a, b, c];
  const into = { [b.key]: a.key };
  it("suggests matches using mapped names, aliases and phones, excluding shared domains", () => {
    expect(contactMatches(rows).map((p) => p.reasons)).toEqual([
      ["Contact · alex", "Phone · 5551234", "Email · old@example.org"],
    ]);
    expect(planContacts(rows, { into: {}, fields: {} }).groups).toHaveLength(3);
  });
  it("preserves all addresses, resolves fields independently and keeps unrelated people separate", () => {
    const p = planContacts(rows, {
      into,
      fields: { [a.key]: { email: b.key, phone: a.key } },
    });
    expect(p.valid && p.complete).toBe(true);
    expect(p.groups.map((g) => g.person)).toEqual([
      {
        ...a,
        email: b.email,
        title: "Owner",
        aliases: ["a@example.org", "b@example.org", "old@example.org"],
      },
      c,
    ]);
  });
  it("rejects chains, cycles, missing members and cross-person field sources", () => {
    for (const bad of [
      { ...into, [a.key]: c.key },
      { ...into, [a.key]: b.key },
      { [a.key]: "customer:99" },
    ])
      expect(planContacts(rows, { into: bad, fields: {} }).valid).toBe(false);
    expect(
      planContacts(rows, { into, fields: { [a.key]: { person: c.key } } })
        .valid,
    ).toBe(false);
  });
});
