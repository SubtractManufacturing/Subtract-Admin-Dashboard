import { describe, expect, it } from "vitest";

import { parseImportFile, validateCustomerRow, validateVendorRow } from "./bulk-import";

const parse = (text: string, format?: "csv" | "json") => parseImportFile(Buffer.from(text, "utf-8"), format);

describe("reading a CSV someone made in a spreadsheet", () => {
  it.each([
    ["Windows line endings", "displayName,email\r\nAcme,a@x.example\r\n"],
    ["a byte order mark", "\ufeffdisplayName,email\nAcme,a@x.example"],
    ["blank lines", "\n\ndisplayName,email\n\n  \nAcme,a@x.example\n\n"],
    ["spaces around cells", " displayName , email \n Acme , a@x.example "],
    ["headers with spaces, dashes and other case", "Display Name,E-Mail\nAcme,a@x.example"],
    ["quoted headers and cells", '"displayName","email"\n"Acme","a@x.example"'],
  ])("accepts %s", (_name, text) => {
    expect(parse(text)).toEqual({ format: "csv", rows: [{ displayName: "Acme", email: "a@x.example" }] });
  });

  it("keeps commas and doubled quotes inside quoted cells", () => {
    expect(parse('displayName,notes\n"Acme, Inc","say ""hi"", ok"').rows).toEqual([
      { displayName: "Acme, Inc", notes: 'say "hi", ok' },
    ]);
  });

  it("takes a quotation mark inside an unquoted cell as an inch sign", () => {
    expect(parse('displayName,notes\nAcme,5" pipe\nBolt,x').rows).toEqual([
      { displayName: "Acme", notes: '5" pipe' },
      { displayName: "Bolt", notes: "x" },
    ]);
  });

  it("refuses a file that ends inside a quoted cell instead of swallowing the rest of it", () => {
    expect(() => parse('displayName,notes\nAcme,"open\nBolt,x')).toThrow(/quotation marks after row 1/);
  });

  it("reads missing trailing cells as empty and ignores extra ones", () => {
    expect(parse("displayName,email,phone\nAcme\nBolt,b@x.example,555,extra").rows).toEqual([
      { displayName: "Acme", email: null, phone: null },
      { displayName: "Bolt", email: "b@x.example", phone: "555" },
    ]);
  });

  it("keeps leading zeros and plus signs of phone numbers and postal codes", () => {
    expect(parse("displayName,phone,billingPostalCode\nAcme,+15551234567,02139").rows[0]).toMatchObject({
      phone: "+15551234567",
      billingPostalCode: "02139",
    });
  });

  it("keeps columns it does not know", () => {
    expect(parse("displayName,Shoe Size\nAcme,9").rows).toEqual([{ displayName: "Acme", "Shoe Size": "9" }]);
  });

  it.each([
    ["true", true],
    ["1", true],
    ["yes", true],
    ["false", false],
    ["", false],
    ["no", false],
  ])("reads isArchived %j as %s", (cell, expected) => {
    expect(parse(`displayName,isArchived\nAcme,${cell}`).rows[0].isArchived).toBe(expected);
  });

  it.each(["", "\n\n", "displayName,email\n"])("finds no rows in %j", (text) => {
    expect(parse(text, "csv").rows).toEqual([]);
  });
});

describe("reading JSON", () => {
  it("takes an array or an export file, and detects JSON by itself", () => {
    expect(parse(' [{"displayName":"A"}]')).toEqual({ format: "json", rows: [{ displayName: "A" }] });
    expect(parse('{"version":1,"data":[{"displayName":"A"}]}').rows).toHaveLength(1);
  });

  it.each(['{"rows":[]}', '{"data":"x"}', "null"])("refuses %s", (text) => {
    expect(() => parse(text, "json")).toThrow(/JSON must be an array/);
  });

  it("refuses broken JSON", () => {
    expect(() => parse("[{", "json")).toThrow();
  });
});

describe("validating a row", () => {
  it.each([{}, { displayName: "" }, { displayName: "   " }, { displayName: null }, { companyName: "Acme" }])(
    "needs a display name: %j",
    (row) => {
      expect(validateCustomerRow(row, 4)).toEqual({ ok: false, error: "Row 5: displayName is required" });
      expect(validateVendorRow(row, 4).ok).toBe(false);
    },
  );

  it("trims cells, turns blanks into null and defaults the country", () => {
    const result = validateCustomerRow({ displayName: " Acme ", email: "  ", phone: 5551234, billingCountry: "CA" }, 0);
    expect(result).toMatchObject({
      ok: true,
      data: { displayName: "Acme", email: null, phone: "5551234", billingCountry: "CA", shippingCountry: "US" },
    });
  });

  it("takes only known columns, so a file cannot set ids or archive state", () => {
    const row = { displayName: "Acme", id: "x", organizationId: "y", isArchived: true, address: "a", notes: "n", discordId: "d" };
    const customer = validateCustomerRow(row, 0);
    const vendor = validateVendorRow(row, 0);
    if (!customer.ok || !vendor.ok) throw new Error("expected valid rows");
    for (const key of ["id", "organizationId", "isArchived"]) {
      expect(customer.data).not.toHaveProperty(key);
      expect(vendor.data).not.toHaveProperty(key);
    }
    expect(customer.data).not.toHaveProperty("notes");
    expect(vendor.data).toMatchObject({ address: "a", notes: "n", discordId: "d" });
  });
});
