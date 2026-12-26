/** Settings: your own profile and password, and the Customer and Vendor import. */
import "~/test/route-stage";
import { and, eq } from "drizzle-orm";
import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { BulkImportPreviewRow } from "~/lib/bulk-import";
import { getCustomer, getCustomers } from "~/lib/customers";
import { db } from "~/lib/db";
import { eventLogs } from "~/lib/db/schema";
import { getVendors } from "~/lib/vendors";
import * as settings from "~/routes/_protected.settings";
import { staffDirectory } from "~/test/auth-staff";
import { mockServices } from "~/test/mocks/server";
import { SUPABASE_TEST_URL, supabaseUser, type TestUser } from "~/test/mocks/users";
import { callAction } from "~/test/route-harness";
import { routeRecords, unique } from "~/test/route-records";

const services = mockServices();
const staff = staffDirectory(services);
const records = routeRecords();
let user: TestUser;
let admin: TestUser;
beforeAll(async () => {
  user = await staff.add();
  admin = await staff.add({ role: "Admin" });
});
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterAll(records.cleanup);

const save = (as: TestUser, form: Record<string, string | File>) =>
  callAction(settings.action, "/settings", { headers: staff.as(as), form });

describe("your profile", () => {
  /** What Supabase was asked to change. */
  const updates: unknown[] = [];
  beforeEach(() => {
    updates.length = 0;
    services.use(
      http.put(`${SUPABASE_TEST_URL}/auth/v1/user`, async ({ request }) => {
        updates.push(await request.clone().json());
        return HttpResponse.json(supabaseUser(user));
      }),
    );
  });

  it("changes the name", async () => {
    const response = await save(user, { intent: "updateProfile", name: "New Name", email: user.email });
    expect(await response.json()).toEqual({ success: true });
    expect(updates).toMatchObject([{ data: { name: "New Name", full_name: "New Name" } }]);
  });

  it("does not bother Supabase when nothing changed", async () => {
    const response = await save(user, { intent: "updateProfile", name: user.name, email: user.email });
    expect(await response.json()).toEqual({ success: true, message: "No changes to save" });
    expect(updates).toHaveLength(0);
  });

  it("cannot be used to change your role", async () => {
    await save(user, { intent: "updateProfile", name: "Boss", email: user.email, role: "Admin", status: "active" });
    expect(updates).toEqual([expect.not.objectContaining({ role: expect.anything(), app_metadata: expect.anything() })]);
    expect((await staff.row(user.id)).role).toBe("User");
  });

  it("shows why Supabase refused", async () => {
    services.use(
      http.put(`${SUPABASE_TEST_URL}/auth/v1/user`, () => HttpResponse.json({ msg: "name too long" }, { status: 422 })),
    );
    const response = await save(user, { intent: "updateProfile", name: "x", email: user.email });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Failed to update profile: name too long" });
  });

  it("sends a changed email to Supabase, which mails the promised confirmation", async () => {
    const response = await save(user, {
      intent: "updateProfile", name: user.name, email: "moved@staff.example", currentPassword: user.password,
    });
    expect((await response.json()).message).toMatch(/confirmation email has been sent/);
    expect(updates).toEqual([expect.objectContaining({ email: "moved@staff.example" })]);
  });
});

describe("your email", () => {
  const change = (form: Record<string, string>) =>
    save(user, { intent: "updateProfile", name: user.name, email: "moved@staff.example", ...form });

  it.each([
    ["no password", {}, /Enter your current password/],
    ["a wrong password", { currentPassword: "guess" }, /current password is not correct/],
    ["an unusable address", { currentPassword: "guess", email: "moved" }, /valid email/],
  ])("does not change with %s, so a borrowed session cannot take the account over", async (_name, form, error) => {
    const response = await change(form);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(error);
    expect(services.calls("supabase", "updateUser")).toHaveLength(0);
  });

  it("does not promise a confirmation email when Supabase refused the address", async () => {
    services.use(
      http.put(`${SUPABASE_TEST_URL}/auth/v1/user`, () =>
        HttpResponse.json({ msg: "A user with this email address has already been registered" }, { status: 422 }),
      ),
    );
    const response = await change({ currentPassword: user.password });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/already been registered/);
  });
});

describe("your password", () => {
  it("sends the reset link to your own address, whatever the form says", async () => {
    const response = await save(user, { intent: "resetPassword", email: admin.email });
    expect(await response.json()).toMatchObject({ success: true });
    const [call] = services.calls("supabase", "recover");
    expect(call.body).toMatchObject({ email: user.email });
    expect(new URL(call.url).searchParams.get("redirect_to")).toBe("http://localhost:3000/auth/callback?type=recovery");
  });

  it("does not claim the email went out when Supabase refused", async () => {
    services.use(
      http.post(`${SUPABASE_TEST_URL}/auth/v1/recover`, () => HttpResponse.json({ msg: "rate limit" }, { status: 429 })),
    );
    expect((await save(user, { intent: "resetPassword" })).status).toBe(400);
  });
});

describe("importing customers and vendors", () => {
  const parse = (as: TestUser, content: string, entityType = "customers", name = "import.csv") =>
    save(as, { intent: "bulkImportParse", entityType, file: new File([content], name) });
  const confirm = (as: TestUser, rows: unknown[], actions: Record<string, string> = {}, entityType = "customers") =>
    save(as, { intent: "bulkImportConfirm", entityType, rows: JSON.stringify(rows), actions: JSON.stringify(actions) });
  const customerNamed = async (name: string) =>
    (await getCustomers()).filter(({ displayName, companyName }) => [displayName, companyName].includes(name));

  it("previews what is new, what exists and what is broken, and writes nothing yet", async () => {
    const existing = await records.customer({ contactName: "Ada Byron", email: `${unique("ada")}@acme.example` });
    const name = unique("Fresh, Inc");
    const response = await parse(admin, [
      "Display Name,Company Name,Email",
      `"${name}","${name}",`,
      `Ada Byron,,${existing.email?.toUpperCase()}`,
      ",No Name Co,",
    ].join("\n"));
    const { preview } = (await response.json()) as { preview: BulkImportPreviewRow[] };
    expect(preview).toMatchObject([
      { rowIndex: 0, match: "new", data: { displayName: name } },
      { rowIndex: 1, match: "existing", existingId: existing.id },
      { rowIndex: 2, error: "Row 3: displayName is required" },
    ]);
    expect(await customerNamed(name)).toHaveLength(0);
  });

  it("creates the new rows, reports the bad ones, and logs who imported them", async () => {
    const [first, second] = [unique("Import A"), unique("Import B")];
    const response = await confirm(admin, [
      { rowIndex: 0, match: "new", data: { displayName: first, companyName: first } },
      { rowIndex: 1, match: "new", data: { displayName: " " } },
      { rowIndex: 2, match: "new", data: { displayName: second, companyName: second } },
    ]);
    expect(await response.json()).toEqual({
      created: 2, updated: 0, skipped: 0, errors: [{ row: 1, message: "Row 2: displayName is required" }],
    });
    for (const name of [first, second]) {
      const [created] = await customerNamed(name);
      records.adopt(created);
      const events = await db.select().from(eventLogs).where(eq(eventLogs.entityId, created.id));
      expect(events).toMatchObject([{ eventType: "customer_created", userId: admin.id }]);
    }
  });

  it("imports vendors as vendors", async () => {
    const name = unique("Vendor Import");
    await confirm(admin, [{ rowIndex: 0, match: "new", data: { displayName: name, companyName: name } }], {}, "vendors");
    const created = (await getVendors()).find(({ companyName }) => companyName === name);
    expect(created).toBeDefined();
    records.adopt(created!);
    expect(await customerNamed(name)).toHaveLength(0);
  });

  describe("a row that already exists", () => {
    const phone = "555-0100";
    async function reimport(action: string | undefined, data: Record<string, unknown>) {
      const company = unique("Existing");
      const customer = await records.customer({
        name: company, contactName: "Ada Byron", email: `${unique("ada")}@acme.example`, phone,
        billingAddressLine1: "1 King St", billingCity: "Toronto", billingCountry: "CA", paymentTerms: "Net 30",
      });
      const response = await confirm(
        admin,
        [{ rowIndex: 4, match: "existing", existingId: customer.id, data: { displayName: "Ada Byron", companyName: company, email: customer.email, ...data } }],
        action ? { 4: action } : {},
      );
      return { result: await response.json(), customer: (await getCustomer(customer.id))! };
    }

    it("is left alone unless something was chosen", async () => {
      for (const action of [undefined, "skip"]) {
        const { result, customer } = await reimport(action, { paymentTerms: "Net 60" });
        expect(result).toMatchObject({ skipped: 1, updated: 0 });
        expect(customer.paymentTerms).toBe("Net 30");
      }
    });

    it("keeps values the file leaves empty when modified", async () => {
      const { result, customer } = await reimport("modify", { paymentTerms: "Net 60", phone: "" });
      expect(result).toMatchObject({ updated: 1, errors: [] });
      expect(customer).toMatchObject({ paymentTerms: "Net 60", phone });
    });

    it("clears values the file leaves empty when overridden", async () => {
      const { customer } = await reimport("override", { paymentTerms: "Net 60" });
      expect(customer).toMatchObject({ paymentTerms: "Net 60", phone: null });
    });

    it("keeps the country when modified from a file without one", async () => {
      const { customer } = await reimport("modify", { paymentTerms: "Net 60" });
      expect(customer).toMatchObject({ billingCity: "Toronto", billingCountry: "CA" });
    });
  });

  it("is refused to role User, for the preview and for the import itself", async () => {
    const name = unique("Sneaky");
    expect((await parse(user, `Display Name\n${name}`)).status).toBe(400);
    expect((await confirm(user, [{ rowIndex: 0, match: "new", data: { displayName: name, companyName: name } }])).status).toBe(400);
    expect(await customerNamed(name)).toHaveLength(0);
  });

  it.each<[string, () => Promise<Response>]>([
    ["a file that is not what it says", () => parse(admin, "{ broken")],
    ["an unknown kind of record", () => parse(admin, "Display Name\nX", "users")],
    ["an unknown kind of record at the last step", () => confirm(admin, [], {}, "users")],
    ["an unreadable list", () => save(admin, { intent: "bulkImportConfirm", entityType: "customers", rows: "[", actions: "{}" })],
    ["an unknown action", () => save(admin, { intent: "makeMeDev" })],
  ])("answers 400 to %s", async (_name, run) => {
    const response = await run();
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBeTruthy();
  });

  it("leaves a trace of a failed import", async () => {
    const importer = await staff.add({ role: "Admin" });
    await parse(importer, "{ broken");
    const events = await db
      .select({ type: eventLogs.eventType })
      .from(eventLogs)
      .where(and(eq(eventLogs.userId, importer.id), eq(eventLogs.entityId, "bulk_import")));
    expect(events.map(({ type }) => type).sort()).toEqual(["bulk_import_error", "bulk_import_started"]);
  });
});
