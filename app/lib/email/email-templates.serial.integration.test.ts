/**
 * Email configuration in real rows: operational settings, template lookup per
 * context, and the bulk import that can rewrite every template at once.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { emailTemplates } from "~/lib/db/schema";
import { ownEmailConfig } from "~/test/email-fixtures";
import {
  importEmailTemplatesFromPayload,
  parseEmailTemplatesImportJson,
} from "./email-templates-bulk-import.server";
import {
  findConflictingTemplateForContextKey,
  getEmailMergeFieldsMap,
  getEmailSettings,
  getEmailTemplateWithIdentity,
  resolveEmailTemplateForContext,
} from "./templates.server";

const config = ownEmailConfig();
const tag = `imp-${randomUUID().slice(0, 8)}`;
const slug = (name: string) => `${tag}-${name}`;

afterEach(async () => {
  await db.delete(emailTemplates).where(like(emailTemplates.slug, `${tag}-%`));
});

describe("operational settings", () => {
  it("is safe with nothing configured: no delay, no override, no approval", async () => {
    expect(await getEmailSettings()).toEqual({
      outboundDelayMinutes: 0,
      recipientOverride: null,
      outboundGlobalBcc: null,
      emailListMaxAgeHours: 0,
      approvalRequired: false,
      approvalRoleSlugs: [],
    });
  });

  it.each([
    ["outbound_delay_minutes", "15", { outboundDelayMinutes: 15 }],
    ["outbound_delay_minutes", "soon", { outboundDelayMinutes: 0 }],
    ["recipient_override", "", { recipientOverride: null }],
    ["outbound_global_bcc", "  archive@subtract.example ", { outboundGlobalBcc: "archive@subtract.example" }],
    ["outbound_global_bcc", "   ", { outboundGlobalBcc: null }],
    ["outbound_approval_required", "true", { approvalRequired: true }],
    ["outbound_approval_required", "yes", { approvalRequired: false }],
    ["outbound_approval_role_slugs", '["Admin", 7, "Dev"]', { approvalRoleSlugs: ["Admin", "Dev"] }],
    ["outbound_approval_role_slugs", "Admin", { approvalRoleSlugs: [] }],
    ["outbound_approval_role_slugs", '{"Admin":true}', { approvalRoleSlugs: [] }],
    ["email_list_max_age_hours", "48", { emailListMaxAgeHours: 48 }],
    ["email_list_max_age_hours", "-3", { emailListMaxAgeHours: 0 }],
    ["email_list_max_age_hours", "9999999", { emailListMaxAgeHours: 100_000 }],
  ] as const)("reads %s = %j", async (key, value, expected) => {
    await config.setSetting(key, value);
    expect(await getEmailSettings()).toMatchObject(expected);
  });

  it("keeps merge snippets apart from operational settings", async () => {
    await config.setSnippet("default_signature", "The team");
    await config.setSetting("recipient_override", "qa@subtract.example");
    expect(await getEmailMergeFieldsMap()).toEqual({ default_signature: "The team" });
  });
});

describe("finding the template for a context", () => {
  it("returns the assigned template with its sender", async () => {
    const template = await config.createTemplate("quote_send");
    const resolved = await resolveEmailTemplateForContext("quote_send");
    expect(resolved?.template.id).toBe(template.id);
    expect(resolved?.identity.id).toBe(template.emailIdentityId);
    expect(await resolveEmailTemplateForContext("order_confirmation")).toBeNull();
  });

  it("does not send from an archived template or an archived sender", async () => {
    await config.createTemplate("quote_send", { isArchived: true });
    const retired = await config.createIdentity({ isArchived: true });
    await config.createTemplate("order_confirmation", { emailIdentityId: retired.id });
    expect(await resolveEmailTemplateForContext("quote_send")).toBeNull();
    expect(await resolveEmailTemplateForContext("order_confirmation")).toBeNull();
  });

  it.each([
    ["quote-send", "styled-quote"],
    ["a-layout-we-removed", null],
  ])("layout %s resolves to %s", async (layoutSlug, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await config.createTemplate("quote_send", { layoutSlug });
    expect((await resolveEmailTemplateForContext("quote_send"))?.layoutSlug ?? null).toBe(expected);
  });

  it("names the other active template that already owns a context", async () => {
    const owner = await config.createTemplate("quote_send");
    expect(await findConflictingTemplateForContextKey("quote_send")).toMatchObject({ slug: owner.slug });
    expect(await findConflictingTemplateForContextKey("quote_send", owner.id)).toBeNull();
    expect((await getEmailTemplateWithIdentity(owner.slug))?.template.id).toBe(owner.id);
    expect(await getEmailTemplateWithIdentity("no-such-template")).toBeNull();
  });
});

describe("bulk import", () => {
  const run = (templates: unknown, extra: Record<string, unknown> = {}, exampleEmailLayoutsEnabled = false) =>
    importEmailTemplatesFromPayload({ templates, ...extra }, { updatedBy: "importer", exampleEmailLayoutsEnabled });
  const stored = async (name: string) =>
    (await db.select().from(emailTemplates).where(eq(emailTemplates.slug, slug(name))))[0];

  async function row(name: string, overrides: Record<string, unknown> = {}) {
    const identity = await config.createIdentity();
    return {
      slug: slug(name),
      name: `Template ${name}`,
      layoutSlug: "branded-markdown",
      subjectTemplate: "Hello",
      fromEmail: identity.fromEmail.toUpperCase(),
      bodyCopy: { body: "Hi {{customerName}}" },
      ...overrides,
    };
  }

  it("creates new templates and updates the ones that exist", async () => {
    const first = await row("a", { contextKey: "quote_auto_created", toTemplate: "{{submissionEmail}}" });
    await expect(run([first, await row("b")])).resolves.toEqual({ ok: true, importedCount: 2 });
    expect(await stored("a")).toMatchObject({
      contextKey: "quote_auto_created",
      toTemplate: "{{submissionEmail}}",
      updatedBy: "importer",
    });
    expect((await stored("b")).toTemplate).toBe("{{customerEmail}}");

    // A file without toTemplate must not redirect the emails to somebody else.
    await expect(run([{ ...first, toTemplate: undefined, subjectTemplate: "Changed" }])).resolves.toMatchObject({ ok: true });
    expect(await stored("a")).toMatchObject({ subjectTemplate: "Changed", toTemplate: "{{submissionEmail}}" });
  });

  it("brings an archived template back instead of failing on its slug", async () => {
    await config.createTemplate(null, { slug: slug("old"), isArchived: true, toTemplate: "{{submissionEmail}}" });
    await expect(run([await row("old", { name: "Back again" })])).resolves.toEqual({ ok: true, importedCount: 1 });
    expect(await stored("old")).toMatchObject({ isArchived: false, name: "Back again", toTemplate: "{{submissionEmail}}" });
  });

  it("requires the quote PDF on a quote_send template unless the file says otherwise", async () => {
    await run([await row("send", { contextKey: "quote_send" })]);
    expect((await stored("send")).requiredAttachmentDocumentKinds).toEqual(["quote"]);
    await run([await row("send", { contextKey: "quote_send", requiredAttachmentDocumentKinds: [] })]);
    expect((await stored("send")).requiredAttachmentDocumentKinds).toEqual([]);
    await run([await row("send", { contextKey: "quote_send", requiredAttachmentDocumentKinds: ["quote", "quote", "purchase_order"] })]);
    expect((await stored("send")).requiredAttachmentDocumentKinds).toEqual(["quote", "purchase_order"]);
  });

  it.each([
    ["an invalid slug", { slug: "Not A Slug!" }, /invalid slug/],
    ["a missing name", { name: " " }, /name, subjectTemplate/],
    ["a missing subject", { subjectTemplate: undefined }, /subjectTemplate/],
    ["a non-text slug", { slug: 7 }, /must be strings/],
    ["no layout", { layoutSlug: "" }, /layoutSlug is required/],
    ["an unknown layout", { layoutSlug: "fancy" }, /unknown layout "fancy"/],
    ["an example layout that is not enabled", { layoutSlug: "example-kitchen-sink" }, /not available/],
    ["an unknown context", { contextKey: "nope" }, /invalid context key/],
    ["a non-text context", { contextKey: 3 }, /must be a string or null/],
    ["no sender", { fromEmail: "" }, /fromEmail is required/],
    ["an unknown sender", { fromEmail: "stranger@evil.example" }, /no active sender identity/],
    ["body copy that is not an object", { bodyCopy: "Hi" }, /bodyCopy must be an object/],
    ["an unknown body slot", { bodyCopy: { headline: "x" } }, /Unknown slot "headline"/],
    ["an unknown document kind", { requiredAttachmentDocumentKinds: ["passport"] }, /invalid requiredAttachmentDocumentKinds/],
    ["document kinds that are not a list", { requiredAttachmentDocumentKinds: "quote" }, /must be an array/],
  ])("rejects the whole file for %s", async (_case, overrides, message) => {
    const good = await row("good");
    const result = await run([good, await row("bad", overrides)]);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(message) });
    expect(await stored("good")).toBeUndefined();
  });

  it.each([
    ["another schema version", [], { schemaVersion: 2 }, /Unsupported schemaVersion/],
    ["templates that are not a list", {}, {}, /templates array/],
    ["an entry that is not an object", ["x"], {}, /index 0: expected an object/],
  ])("rejects %s", async (_case, templates, extra, message) => {
    expect(await run(templates, extra)).toMatchObject({ ok: false, error: expect.stringMatching(message) });
  });

  it("rejects duplicate slugs, ignoring case", async () => {
    const one = await row("same");
    expect(await run([one, { ...one, slug: one.slug.toUpperCase() }])).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Duplicate slug/),
    });
  });

  it("does not let two active templates own one context, also counting templates outside the file", async () => {
    const owner = await config.createTemplate("quote_send");
    expect(await run([await row("rival", { contextKey: "quote_send" })])).toMatchObject({
      ok: false,
      error: expect.stringContaining(owner.slug),
    });
    expect(await stored("rival")).toBeUndefined();
  });

  it("moves a context when the file releases it from the old template first", async () => {
    await run([await row("a", { contextKey: "quote_send" })]);
    await expect(
      run([await row("a", { contextKey: null }), await row("b", { contextKey: "quote_send" })]),
    ).resolves.toMatchObject({ ok: true });
    expect((await stored("a")).contextKey).toBeNull();
    expect((await stored("b")).contextKey).toBe("quote_send");
  });

  it.fails("BUG: moving a context to a template that sorts before its old owner crashes the import", async () => {
    await run([await row("b", { contextKey: "quote_send" })]);
    await expect(
      run([await row("b", { contextKey: null }), await row("a", { contextKey: "quote_send" })]),
    ).resolves.toEqual({ ok: true, importedCount: 2 });
  });

  it.fails("BUG: a context still held by an archived template crashes the import instead of explaining the conflict", async () => {
    await config.createTemplate("quote_send", { isArchived: true });
    await expect(run([await row("fresh", { contextKey: "quote_send" })])).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/conflict/),
    });
  });

  it("changes nothing at all when one row cannot be written", async () => {
    await config.createTemplate("quote_send", { isArchived: true });
    const rows = [await row("a"), await row("b", { contextKey: "quote_send" })];
    await run(rows).catch(() => {});
    const written = await db.select().from(emailTemplates).where(inArray(emailTemplates.slug, rows.map((r) => r.slug)));
    expect(written).toEqual([]);
  });

  it.each([
    ["{not json", /not valid JSON/],
    ["[]", /must be a JSON object/],
    ["null", /must be a JSON object/],
  ])("explains an unreadable file %j", (text, message) => {
    expect(parseEmailTemplatesImportJson(text)).toMatchObject({ ok: false, error: expect.stringMatching(message) });
  });

  it("accepts an exported file", () => {
    expect(parseEmailTemplatesImportJson('{"schemaVersion":1,"templates":[]}')).toEqual({
      ok: true,
      payload: { schemaVersion: 1, templates: [] },
    });
  });
});
