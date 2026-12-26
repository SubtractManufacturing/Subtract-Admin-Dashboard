import "~/test/route-stage";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getImportPreview, parseImportFile, type BulkImportPreviewRow } from "./bulk-import";
import { getCustomer } from "./customers";
import { db } from "./db";
import { accounts, organizations } from "./db/schema";
import { archiveAccount } from "./organizations/accounts.server";
import { getVendor } from "./vendors";
import { action } from "~/routes/_protected.settings";
import { mockServices } from "~/test/mocks/server";
import { createOrdersFixture } from "~/test/orders-fixture";
import { callAction, seedStaff } from "~/test/route-harness";

const fixture = createOrdersFixture("imp");
mockServices();
beforeAll(seedStaff);
afterAll(async () => {
  const created = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(sql`${organizations.name} like ${`%${fixture.tag}%`}`);
  fixture.track.organizationIds.push(...created.map((row) => row.id));
  await fixture.cleanup();
});

const read = (csv: string) => parseImportFile(Buffer.from(csv, "utf-8"), "csv").rows;

/** What Settings > Bulk import does with the rows and choices staff confirmed. */
async function confirm(
  entityType: "customers" | "vendors",
  preview: BulkImportPreviewRow[],
  actions: Record<string, string> = {},
) {
  const response = await callAction(action, "/settings", {
    as: "admin",
    form: { intent: "bulkImportConfirm", entityType, rows: JSON.stringify(preview), actions: JSON.stringify(actions) },
  });
  return response.json();
}

describe("the import preview", () => {
  it("tells new rows from existing ones, by email first, then by name", async () => {
    const email = `buyer-${fixture.tag}@acme.example`;
    const byEmail = await fixture.customer({ contactName: "Jane", email });
    const byName = await fixture.customer({ name: `Known Co ${fixture.tag}`, kind: "business" });
    const gone = await fixture.customer({ name: `Gone Co ${fixture.tag}`, kind: "business" });
    await archiveAccount(gone.id);
    await fixture.vendor({ name: `Vendor Co ${fixture.tag}`, kind: "business" });

    const preview = await getImportPreview(
      read(
        [
          "displayName,companyName,email",
          `Someone,,${email.toUpperCase()}`,
          `Jane,KNOWN CO ${fixture.tag},`,
          `KNOWN CO ${fixture.tag},Different ${fixture.tag},${email}`,
          `Gone Co ${fixture.tag},,`,
          `Vendor Co ${fixture.tag},,`,
          `Fresh ${fixture.tag},,`,
          ",Nameless,",
        ].join("\n"),
      ),
      "customers",
    );
    expect(preview.map((row) => [row.rowIndex, row.match, row.existingId, row.error])).toEqual([
      [0, "existing", byEmail.id, undefined],
      [1, "existing", byName.id, undefined],
      [2, "existing", byEmail.id, undefined],
      [3, "new", undefined, undefined],
      [4, "new", undefined, undefined],
      [5, "new", undefined, undefined],
      [6, "new", undefined, "Row 7: displayName is required"],
    ]);
  });

  it("matches vendors only against vendors", async () => {
    const name = `Both ${fixture.tag}`;
    await fixture.customer({ name, kind: "business" });
    const row = [{ displayName: name }];
    expect((await getImportPreview(row, "vendors"))[0].match).toBe("new");
    const vendor = await fixture.vendor({ name, kind: "business" });
    expect((await getImportPreview(row, "vendors"))[0]).toMatchObject({ match: "existing", existingId: vendor.id });
  });
});

describe("confirming an import", () => {
  it("creates good rows, reports bad ones and leaves unconfirmed matches alone", async () => {
    const existing = await fixture.customer({ name: `Old ${fixture.tag}`, kind: "business", phone: "111" });
    const preview = await getImportPreview(
      read(`displayName,companyName,phone\nNew ${fixture.tag},New ${fixture.tag},222\n,x,\nOld ${fixture.tag},,999`),
      "customers",
    );
    expect(await confirm("customers", preview)).toEqual({
      created: 1,
      updated: 0,
      skipped: 1,
      errors: [{ row: 1, message: "Row 2: displayName is required" }],
    });
    expect((await getCustomer(existing.id))?.phone).toBe("111");
    const [created] = await getImportPreview([{ displayName: `New ${fixture.tag}` }], "customers");
    expect(await getCustomer(created.existingId!)).toMatchObject({ phone: "222", companyName: `New ${fixture.tag}` });
  });

  it("'modify' fills in given cells and keeps the rest; 'override' clears blanks", async () => {
    const name = `Shop ${fixture.tag}`;
    const vendor = await fixture.vendor({
      name, kind: "business", contactName: "Pat", phone: "111", paymentTerms: "Net 30", notes: "old note",
    });
    const preview = await getImportPreview(
      read(`displayName,companyName,phone,paymentTerms,notes\n${name},${name},222,,`),
      "vendors",
    );
    expect(await confirm("vendors", preview, { "0": "modify" })).toMatchObject({ updated: 1, errors: [] });
    expect(await getVendor(vendor.id)).toMatchObject({ phone: "222", paymentTerms: "Net 30", notes: "old note", contactName: "Pat" });

    expect(await confirm("vendors", preview, { "0": "override" })).toMatchObject({ updated: 1, errors: [] });
    expect(await getVendor(vendor.id)).toMatchObject({ phone: "222", paymentTerms: null, notes: null });
  });

  it("'modify' without a country column keeps a Canadian address in Canada", async () => {
    const name = `Maple ${fixture.tag}`;
    const customer = await fixture.customer({
      name, kind: "business", billingAddressLine1: "1 King St", billingCity: "Toronto", billingCountry: "CA",
    });
    const preview = await getImportPreview(read(`displayName,companyName,phone\n${name},${name},222`), "customers");
    expect(await confirm("customers", preview, { "0": "modify" })).toMatchObject({ updated: 1, errors: [] });
    const saved = await getCustomer(customer.id);
    expect(saved).toMatchObject({ phone: "222", billingCity: "Toronto" });
    expect(saved?.billingCountry).toBe("CA");
  });

  it("the same company twice in one file becomes one customer, and staff are told", async () => {
    const name = `Twin ${fixture.tag}`;
    const preview = await getImportPreview(
      read(`displayName,companyName,email\n${name},${name},twin-${fixture.tag}@x.example\n${name},${name},twin-${fixture.tag}@x.example`),
      "customers",
    );
    expect(await confirm("customers", preview)).toMatchObject({
      created: 1, errors: [{ row: 1, message: expect.stringContaining("earlier row") }],
    });
    const rows = await db
      .select({ id: accounts.id })
      .from(accounts)
      .innerJoin(organizations, sql`${organizations.id} = ${accounts.organizationId}`)
      .where(sql`${organizations.name} = ${name}`);
    expect(rows).toHaveLength(1);
  });
});
