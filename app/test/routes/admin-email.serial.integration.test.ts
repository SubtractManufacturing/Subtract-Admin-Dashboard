/** Admin > Email: sending rules, snippets, sender identities and templates. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.POSTMARK_SERVER_TOKEN = "test-postmark-token";
  process.env.EMAIL_DOMAIN = "subtract.example, second.example";
});

import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";

import { db } from "~/lib/db";
import { emailIdentities, emailTemplates } from "~/lib/db/schema";
import { getEmailMergeFieldsMap, getEmailSettings } from "~/lib/email/templates.server";
import * as adminEmail from "~/routes/_protected.admin.email";
import { staffDirectory } from "~/test/auth-staff";
import { ownEmailConfig } from "~/test/email-fixtures";
import { mockServices } from "~/test/mocks/server";
import type { TestUser } from "~/test/mocks/users";
import { callAction, callLoader } from "~/test/route-harness";

const services = mockServices();
const staff = staffDirectory(services);
const config = ownEmailConfig();
const run = randomUUID().slice(0, 8);
let admin: TestUser;
let otherDefaults: number[] = [];

beforeAll(async () => {
  admin = await staff.add({ role: "Admin" });
  otherDefaults = (
    await db.select({ id: emailIdentities.id }).from(emailIdentities).where(eq(emailIdentities.isDefault, true))
  ).map(({ id }) => id);
});
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterAll(async () => {
  await db.delete(emailTemplates).where(like(emailTemplates.slug, `%${run}%`));
  await db.delete(emailIdentities).where(like(emailIdentities.fromEmail, `%${run}%`));
  if (otherDefaults.length) {
    await db.update(emailIdentities).set({ isDefault: true }).where(inArray(emailIdentities.id, otherDefaults));
  }
});

const save = (form: Record<string, string | string[] | File>) =>
  callAction(adminEmail.action, "/admin/email", { headers: staff.as(admin), form });
const page = async () => (await callLoader(adminEmail.loader, "/admin/email", { headers: staff.as(admin) })).json();
const errorOf = async (response: Response) => [response.status, (await response.json()).error];
const identity = async (id: number) => (await db.select().from(emailIdentities).where(eq(emailIdentities.id, id)))[0];
const template = async (slug: string) => (await db.select().from(emailTemplates).where(eq(emailTemplates.slug, slug)))[0];

describe("sending rules", () => {
  const valid = {
    intent: "saveSettings", outboundDelayMinutes: "15", approvalRequired: "on", approvalRoleSlug: ["Admin", "Dev"],
    emailListMaxAgeHours: "48", recipientOverride: " sandbox@subtract.example ", globalBccArchive: "archive@subtract.example",
  };

  it("are saved and used by the sender", async () => {
    expect((await save(valid)).status).toBe(200);
    expect(await getEmailSettings()).toEqual({
      outboundDelayMinutes: 15, approvalRequired: true, approvalRoleSlugs: ["Admin", "Dev"], emailListMaxAgeHours: 48,
      recipientOverride: "sandbox@subtract.example", outboundGlobalBcc: "archive@subtract.example",
    });
    expect((await page()).settings).toMatchObject({ outboundDelayMinutes: "15", approvalRequired: true });
  });

  it.each<[string, Record<string, string | string[]>]>([
    ["approval nobody can give", { approvalRoleSlug: [] }],
    ["a negative delay", { outboundDelayMinutes: "-1" }],
    ["a delay over a day", { outboundDelayMinutes: "1441" }],
    ["a delay that is no number", { outboundDelayMinutes: "soon" }],
    ["an override that is no address", { recipientOverride: "sandbox" }],
    ["two archive addresses", { globalBccArchive: "a@subtract.example, b@subtract.example" }],
    ["a list age that is no number", { emailListMaxAgeHours: "two days" }],
  ])("refuse %s and keep the old values", async (_name, change) => {
    await save(valid);
    expect((await save({ ...valid, ...change })).status).toBe(400);
    expect(await getEmailSettings()).toMatchObject({
      outboundDelayMinutes: 15, approvalRequired: true, recipientOverride: "sandbox@subtract.example",
    });
  });
});

describe("snippets", () => {
  const create = (key: string, value = "text") => save({ intent: "createSnippet", key, value });

  it("are created under a tidy name, changed, renamed and removed", async () => {
    await create("Sign Off", "Best, Sam");
    expect(await getEmailMergeFieldsMap()).toEqual({ sign_off: "Best, Sam" });
    await save({ intent: "updateSnippet", originalKey: "sign_off", key: "sign_off", value: "Cheers" });
    await save({ intent: "updateSnippet", originalKey: "sign_off", key: "closing", value: "Cheers" });
    expect(await getEmailMergeFieldsMap()).toEqual({ closing: "Cheers" });
    await save({ intent: "deleteSnippet", key: "closing" });
    expect(await getEmailMergeFieldsMap()).toEqual({});
  });

  it("cannot take over or remove a sending rule", async () => {
    await config.setSetting("recipient_override", "sandbox@subtract.example");
    for (const response of [
      await create("recipient_override", "customer@acme.example"),
      await save({ intent: "updateSnippet", originalKey: "recipient_override", key: "recipient_override", value: "x" }),
    ]) expect(response.status).toBeGreaterThanOrEqual(400);
    await save({ intent: "deleteSnippet", key: "recipient_override" });
    await create("mine");
    expect((await save({ intent: "updateSnippet", originalKey: "mine", key: "outbound_global_bcc", value: "x" })).status).toBe(400);
    expect(await getEmailSettings()).toMatchObject({ recipientOverride: "sandbox@subtract.example", outboundGlobalBcc: null });
  });

  it("cannot be renamed or removed while a template uses them", async () => {
    await create("sign_off", "Best");
    await config.createTemplate(null, { name: "Follow-up", bodyCopy: { body: "Thanks. {{sign_off}}" } });
    const changes: Array<Record<string, string>> = [
      { intent: "updateSnippet", originalKey: "sign_off", key: "closing", value: "Best" },
      { intent: "deleteSnippet", key: "sign_off" },
    ];
    for (const form of changes) {
      const [status, error] = await errorOf(await save(form));
      expect(status).toBe(400);
      expect(error).toContain("Still referenced in: Follow-up");
    }
    expect((await save({ intent: "updateSnippet", originalKey: "sign_off", key: "sign_off", value: "Bye" })).status).toBe(200);
    expect(await getEmailMergeFieldsMap()).toEqual({ sign_off: "Bye" });
  });

  it.each([
    ["a name without letters", { intent: "createSnippet", key: "123 !", value: "" }, 400],
    ["an empty rename", { intent: "updateSnippet", originalKey: "x", key: "", value: "" }, 400],
    ["changing one that is gone", { intent: "updateSnippet", originalKey: "gone", key: "gone", value: "" }, 404],
    ["renaming one that is gone", { intent: "updateSnippet", originalKey: "gone", key: "back", value: "" }, 404],
    ["removing nothing", { intent: "deleteSnippet", key: " " }, 400],
  ])("refuse %s", async (_name, form, status) => {
    expect((await save(form)).status).toBe(status);
  });

  it("say so when a snippet name is taken", async () => {
    await create("sign_off", "first");
    await expect(create("sign_off", "second").then(errorOf)).resolves.toEqual([400, "A snippet with this name already exists."]);
  });
});

describe("sender identities", () => {
  const create = (name: string, extra: Record<string, string> = {}) =>
    save({ intent: "createIdentity", fromEmail: `${name}-${run}@subtract.example`, fromDisplayName: "", replyToEmail: "", ...extra });
  const named = async (name: string) =>
    (await db.select().from(emailIdentities).where(eq(emailIdentities.fromEmail, `${name}-${run}@subtract.example`)))[0];

  it("may only send from, and take replies at, our own domains", async () => {
    const spoof = `spoof-${run}@acme.example`;
    expect((await create("x", { fromEmail: spoof })).status).toBe(400);
    expect((await create("x", { fromEmail: `a@subtract.example@acme.example` })).status).toBe(400);
    expect((await create("x", { fromEmail: "" })).status).toBe(400);
    expect((await create("reply", { replyToEmail: "me@gmail.example" })).status).toBe(400);
    const own = await config.createIdentity();
    expect((await save({ intent: "updateIdentity", id: String(own.id), fromEmail: spoof })).status).toBe(400);
    expect((await identity(own.id)).fromEmail).toBe(own.fromEmail);
    expect((await create("reply", { replyToEmail: "me@second.example" })).status).toBe(200);
    expect(await named("reply")).toMatchObject({ replyToEmail: "me@second.example", updatedBy: admin.email });
  });

  it("have one default at a time", async () => {
    await create("first", { setDefault: "on" });
    await create("second", { setDefault: "on" });
    expect([(await named("first")).isDefault, (await named("second")).isDefault]).toEqual([false, true]);
    await save({ intent: "setDefaultIdentity", id: String((await named("first")).id) });
    expect([(await named("first")).isDefault, (await named("second")).isDefault]).toEqual([true, false]);
  });

  it("keep the current default when an archived sender is chosen", async () => {
    await create("kept", { setDefault: "on" });
    const archived = await config.createIdentity({ isArchived: true });
    await save({ intent: "setDefaultIdentity", id: String(archived.id) });
    expect((await named("kept")).isDefault).toBe(true);
  });

  it("cannot be archived while a template sends from them", async () => {
    const used = await config.createIdentity();
    const row = await config.createTemplate(null, { emailIdentityId: used.id });
    expect((await save({ intent: "archiveIdentity", id: String(used.id) })).status).toBe(400);
    expect((await identity(used.id)).isArchived).toBe(false);
    await save({ intent: "archiveTemplate", id: String(row.id) });
    expect((await save({ intent: "archiveIdentity", id: String(used.id) })).status).toBe(200);
    expect((await identity(used.id)).isArchived).toBe(true);
    expect((await save({ intent: "updateIdentity", id: String(used.id), fromEmail: used.fromEmail })).status).toBe(404);
  });

  it.each(["updateIdentity", "setDefaultIdentity", "archiveIdentity", "archiveTemplate"])("%s needs a record", async (intent) => {
    expect((await save({ intent, id: "abc", fromEmail: "a@subtract.example" })).status).toBe(400);
  });
});

describe("templates", () => {
  const form = (identityId: number, extra: Record<string, string> = {}) => ({
    intent: "createTemplate", name: `Welcome ${run}`, layoutSlug: "branded-markdown", contextKey: "",
    emailIdentityId: String(identityId), subjectTemplate: "Hello {{customerName}}", toTemplate: "{{customerEmail}}",
    "slot.body": "Hi {{customerName}}", ...extra,
  });

  it("are created with a slug from the name, and changed without moving it", async () => {
    const { id } = await config.createIdentity();
    expect((await save(form(id))).status).toBe(200);
    const created = await template(`welcome-${run}`);
    expect(created).toMatchObject({ subjectTemplate: "Hello {{customerName}}", bodyCopy: { body: "Hi {{customerName}}" }, emailIdentityId: id });
    await save(form(id, { intent: "updateTemplate", id: String(created.id), name: "Renamed", subjectTemplate: "Hey" }));
    expect(await template(`welcome-${run}`)).toMatchObject({ id: created.id, name: "Renamed", subjectTemplate: "Hey" });
  });

  it("serve one purpose each, until the owner is archived", async () => {
    const { id } = await config.createIdentity();
    const owner = await config.createTemplate("quote_send", { name: "Owner", emailIdentityId: id });
    const [status, error] = await errorOf(await save(form(id, { slug: `rival-${run}`, contextKey: "quote_send" })));
    expect(status).toBe(400);
    expect(error).toContain('already assigned to "Owner"');
    await save({ intent: "archiveTemplate", id: String(owner.id) });
    expect((await save(form(id, { slug: `rival-${run}`, contextKey: "quote_send" }))).status).toBe(200);
    expect(await template(`rival-${run}`)).toMatchObject({ contextKey: "quote_send" });
  });

  it("refuse incomplete or unknown choices", async () => {
    const { id } = await config.createIdentity();
    const archived = await config.createIdentity({ isArchived: true });
    for (const [name, change] of Object.entries<Record<string, string>>({
      "no name": { name: "" },
      "no subject": { subjectTemplate: " " },
      "a name without letters": { name: "!!!" },
      "an unknown layout": { layoutSlug: "newsletter" },
      "an example layout": { layoutSlug: "example-kitchen-sink" },
      "an unknown purpose": { contextKey: "spam" },
      "no sender": { emailIdentityId: "" },
      "an archived sender": { emailIdentityId: String(archived.id) },
      "a button that runs a script": { layoutSlug: "styled-quote", "slot.cta.buttonLabel": "Pay", "slot.cta.link": "javascript:alert(1)" },
      "an update of nothing": { intent: "updateTemplate" },
    })) {
      expect((await save(form(id, { slug: "", ...change }))).status, name).toBe(400);
    }
    expect((await save(form(id, { intent: "updateTemplate", id: "2147483000" }))).status).toBe(404);
    expect(await db.select().from(emailTemplates).where(eq(emailTemplates.emailIdentityId, id))).toHaveLength(0);
  });

  it("say so when a template name is taken", async () => {
    const { id } = await config.createIdentity();
    await config.createTemplate(null, { slug: `taken-${run}`, emailIdentityId: id });
    await expect(save(form(id, { slug: `taken-${run}` })).then(errorOf)).resolves.toEqual([400, "Slug or context key already exists."]);
  });

  it("explain that an archived template still holds the purpose", async () => {
    const { id } = await config.createIdentity();
    await config.createTemplate("quote_send", { name: "Old quote", isArchived: true, emailIdentityId: id });
    const [status, error] = await errorOf(await save(form(id, { slug: `heir-${run}`, contextKey: "quote_send" })));
    expect(status).toBe(400);
    expect(error).toContain('still held by the archived template "Old quote"');
  });

  it("are tried out on your own inbox, never on the address in the form or the override", async () => {
    await config.setSetting("recipient_override", "sandbox@subtract.example");
    const sender = await config.createIdentity();
    const response = await save(
      form(sender.id, { intent: "testTemplateDraft", toTemplate: "buyer@acme.example", "slot.body": "Hi {{customerName}} <script>alert(1)</script>" }),
    );
    expect(await response.json()).toEqual({ success: true, testTemplateSent: true });
    const [{ body }] = services.calls("postmark", "send") as Array<{ body: Record<string, string> }>;
    expect(body).toMatchObject({ To: admin.email, Subject: "[Template preview] Hello [customerName]" });
    expect(body.From).toContain(sender.fromEmail);
    expect(body.HtmlBody).toContain("Hi [customerName]");
    expect(body.HtmlBody).not.toContain("<script");
  });

  it("are not tried out without a layout, a subject or a live sender", async () => {
    const archived = await config.createIdentity({ isArchived: true });
    const sender = await config.createIdentity();
    for (const draft of [
      form(archived.id), form(sender.id, { layoutSlug: "x" }), form(sender.id, { subjectTemplate: "" }), form(sender.id, { emailIdentityId: "" }),
    ]) expect((await save({ ...draft, intent: "testTemplateDraft" })).status).toBe(400);
    expect(services.calls("postmark")).toHaveLength(0);
  });
});

describe("importing templates", () => {
  const row = (slug: string, fromEmail: string, extra: Record<string, unknown> = {}) => ({
    slug: `${slug}-${run}`, name: slug, layoutSlug: "branded-markdown", subjectTemplate: "Hi", fromEmail, bodyCopy: { body: "Text" }, ...extra,
  });
  const load = (templates: unknown, extra: Record<string, unknown> = {}) =>
    save({ intent: "importEmailTemplates", payload: JSON.stringify({ schemaVersion: 1, templates, ...extra }) });

  it("adds new ones and replaces those with the same slug", async () => {
    const { id, fromEmail } = await config.createIdentity();
    await config.createTemplate(null, { slug: `old-${run}`, emailIdentityId: id, toTemplate: "ops@subtract.example" });
    const response = await load([row("old", fromEmail), row("new", fromEmail.toUpperCase(), { contextKey: "quote_send" })]);
    expect(await response.json()).toEqual({ success: true, importedCount: 2 });
    expect(await template(`old-${run}`)).toMatchObject({ name: "old", toTemplate: "ops@subtract.example", bodyCopy: { body: "Text" } });
    expect(await template(`new-${run}`)).toMatchObject({ contextKey: "quote_send", requiredAttachmentDocumentKinds: ["quote"] });
  });

  it("accepts the exported file itself", async () => {
    const { fromEmail } = await config.createIdentity();
    const file = new File([JSON.stringify({ templates: [row("upload", fromEmail)] })], "templates.json");
    expect((await save({ intent: "importEmailTemplates", file })).status).toBe(200);
  });

  it("is all or nothing", async () => {
    const { fromEmail } = await config.createIdentity();
    const good = row("half", fromEmail);
    for (const [name, bad] of Object.entries({
      "same slug twice": good,
      "unknown sender": row("bad", "nobody@subtract.example"),
      "bad slug": { ...row("bad", fromEmail), slug: "Not A Slug" },
      "unknown layout": row("bad", fromEmail, { layoutSlug: "newsletter" }),
      "example layout": row("bad", fromEmail, { layoutSlug: "example-kitchen-sink" }),
      "unknown purpose": row("bad", fromEmail, { contextKey: "spam" }),
      "button that runs a script": row("bad", fromEmail, {
        layoutSlug: "styled-quote", bodyCopy: { cta: { buttonLabel: "Pay", link: "javascript:alert(1)" } },
      }),
      "unknown attachment kind": row("bad", fromEmail, { requiredAttachmentDocumentKinds: ["passport"] }),
      "no object": "text",
    })) {
      expect((await load([good, bad])).status, name).toBe(400);
    }
    expect((await load([row("a", fromEmail, { contextKey: "quote_send" }), row("b", fromEmail, { contextKey: "quote_send" })])).status).toBe(400);
    expect((await load([good], { schemaVersion: 2 })).status).toBe(400);
    for (const payload of ["", "{", "[]"]) expect((await save({ intent: "importEmailTemplates", payload })).status).toBe(400);
    expect(await template(`half-${run}`)).toBeUndefined();
  });
});

it("is closed while outbound email is switched off", async () => {
  await config.setOutboundEnabled(false);
  const response = await save({ intent: "createSnippet", key: "late", value: "x" });
  expect(response.headers.get("Location")).toBe("/admin");
  expect(await getEmailMergeFieldsMap()).toEqual({});
  const open = await callLoader(adminEmail.loader, "/admin/email", { headers: staff.as(admin) });
  expect(open.headers.get("Location")).toBe("/admin");
});
