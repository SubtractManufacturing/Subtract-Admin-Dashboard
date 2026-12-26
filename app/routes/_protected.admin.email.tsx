import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { EllipsisVertical } from "lucide-react";
import {
  json,
  redirect,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import { useFetcher, useLoaderData } from "@remix-run/react";
import { and, desc, eq, ne } from "drizzle-orm";
import { matchSorter } from "match-sorter";
import Button from "~/components/admin/Button";
import { EmailMergeTokensReferenceModal } from "~/components/admin/EmailMergeTokensReferenceModal";
import { EmailTemplatesToolbarMenu } from "~/components/admin/EmailTemplatesToolbarMenu";
import AdminPageHeader from "~/components/admin/PageHeader";
import { IconButton } from "~/components/shared/IconButton";
import Modal from "~/components/shared/Modal";
import { requireAuth, withAuthHeaders } from "~/lib/auth.server";
import { db } from "~/lib/db";
import {
  attachmentDocumentKindEnum,
  emailIdentities,
  emailSettings,
  emailTemplates,
  USER_ROLES,
  type EmailIdentity,
  type EmailTemplate,
} from "~/lib/db/schema";
import { isUniqueViolation } from "~/lib/db/unique-violation";
import { ATTACHMENT_DOCUMENT_KIND_LABELS } from "~/lib/email/attachment-document-kind-labels";
import { parseRequiredAttachmentDocumentKindsFromForm } from "~/lib/email/required-attachment-kinds.server";
import {
  EMAIL_CONTEXTS,
  isEmailContextKey,
  type EmailContextKey,
} from "~/lib/email/email-context-registry";
import {
  getAllowedEmailDomains,
  isEmailDomainAllowed,
} from "~/lib/email/email-domains.server";
import { normalizeEmailSnippetKeyInput } from "~/lib/email/email-merge-snippet-key-normalizer";
import { templatesReferencingSnippetKey } from "~/lib/email/email-merge-snippet-template-references";
import { RESERVED_MERGE_TOKEN_KEYS } from "~/lib/email/resolve";
import { findConflictingTemplateForContextKey } from "~/lib/email/templates.server";
import {
  isExampleEmailLayoutsEnabled,
  isOutboundEmailEnabled,
} from "~/lib/featureFlags";
import {
  coerceLegacyEmailLayoutSlug,
  getDefaultBodyCopyForLayout,
  getLayoutDefinition,
  getSelectableEmailLayoutSlugs,
  isRegisteredEmailLayoutSlug,
  isSelectableEmailLayoutSlug,
  parseBodyCopyForLayout,
  type TemplateSlug,
} from "~/emails/registry";
import { bodyCopyFromFormData } from "~/lib/email/parse-template-body.server";
import {
  importEmailTemplatesFromPayload,
  parseEmailTemplatesImportJson,
} from "~/lib/email/email-templates-bulk-import.server";
import { sendDraftTemplateTestEmail } from "~/lib/email/send-draft-template-test-email.server";
import { parseOutboundListMaxAgeHoursInput } from "~/lib/email/parse-outbound-list-max-age-hours-input";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const EMAIL_LAYOUT_LABELS: Record<TemplateSlug, string> = {
  "styled-quote": "Styled quote",
  "example-kitchen-sink": "Kitchen sink (example)",
  "simple-markdown": "Simple Markdown message",
  "branded-markdown": "Branded Markdown message",
};

/** Post body must target this route so fetchers do not hit a parent `action` by mistake. */
const ADMIN_EMAIL_ACTION = "/admin/email";

type EmailSnippetRow = { key: string; value: string };

/** Snippet keys cannot use reserved operational setting names. */
const RESERVED_SNIPPET_KEYS = new Set([
  "outbound_delay_minutes",
  "recipient_override",
  "outbound_global_bcc",
  "email_list_max_age_hours",
  "outbound_approval_required",
  "outbound_approval_role_slugs",
]);

/**
 * Non-blocking UI hint: shown when an admin names a snippet with a key that
 * the resolver already owns. Driven from the catalog so it never drifts.
 * See docs/email-template-merge-tokens.md for the full reserved token list.
 */
const SNIPPET_CONTEXT_COLLISION_KEYS = RESERVED_MERGE_TOKEN_KEYS;

const SNIPPET_KEY_RE = /^[a-zA-Z]\w*$/;

function normalizeContextKey(
  raw: FormDataEntryValue | null,
): EmailContextKey | null {
  const value = (raw as string | null)?.trim() ?? "";
  if (!value) return null;
  return isEmailContextKey(value) ? value : null;
}

function contextConflictMessage(conflict: {
  name: string;
  slug: string;
  isArchived: boolean;
}) {
  if (conflict.isArchived) {
    return `This context is still held by the archived template "${conflict.name}" (${conflict.slug}). Import a template file that contains "${conflict.slug}" without a context to release it, or choose None.`;
  }
  return `This context is already assigned to "${conflict.name}" (${conflict.slug}). Remove it there first, or choose None.`;
}

export async function loader({ request }: LoaderFunctionArgs) {
  const { userDetails, headers } = await requireAuth(request);
  if (userDetails.role !== "Admin" && userDetails.role !== "Dev") {
    return withAuthHeaders(redirect("/"), headers);
  }

  if (!(await isOutboundEmailEnabled())) {
    return withAuthHeaders(redirect("/admin"), headers);
  }

  const [
    settingsRows,
    snippetsRows,
    identities,
    templates,
    exampleEmailLayoutsEnabled,
  ] = await Promise.all([
    db
      .select()
      .from(emailSettings)
      .where(eq(emailSettings.kind, "operational")),
    db.select().from(emailSettings).where(eq(emailSettings.kind, "merge")),
    db.select().from(emailIdentities).orderBy(desc(emailIdentities.id)),
    db
      .select()
      .from(emailTemplates)
      .where(eq(emailTemplates.isArchived, false)),
    isExampleEmailLayoutsEnabled(),
  ]);

  const settingsMap = new Map<string, string>();
  for (const row of settingsRows) {
    if (row.value !== null) settingsMap.set(row.key, row.value);
  }

  const snippets: EmailSnippetRow[] = snippetsRows.map((row) => ({
    key: row.key,
    value: row.value ?? "",
  }));

  return withAuthHeaders(
    json({
      settings: {
        outboundDelayMinutes: settingsMap.get("outbound_delay_minutes") || "0",
        recipientOverride: settingsMap.get("recipient_override") || "",
        globalBccArchive: settingsMap.get("outbound_global_bcc") || "",
        emailListMaxAgeHours:
          settingsMap.get("email_list_max_age_hours") ?? "0",
        approvalRequired:
          settingsMap.get("outbound_approval_required") === "true",
        approvalRoleSlugs: (() => {
          try {
            return JSON.parse(
              settingsMap.get("outbound_approval_role_slugs") ?? "[]",
            ) as string[];
          } catch {
            return [] as string[];
          }
        })(),
      },
      snippets,
      identities,
      templates,
      allowedDomains: getAllowedEmailDomains(),
      exampleEmailLayoutsEnabled,
    }),
    headers,
  );
}

export async function action({ request }: ActionFunctionArgs) {
  const { userDetails, headers } = await requireAuth(request);
  if (userDetails.role !== "Admin" && userDetails.role !== "Dev") {
    return withAuthHeaders(redirect("/"), headers);
  }
  if (!(await isOutboundEmailEnabled())) {
    return withAuthHeaders(redirect("/admin"), headers);
  }

  const updatedBy = userDetails.email ?? userDetails.name ?? "admin";
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "saveSettings") {
    const delay = parseInt(
      (formData.get("outboundDelayMinutes") as string) ?? "0",
      10,
    );
    if (isNaN(delay) || delay < 0 || delay > 1440) {
      return withAuthHeaders(
        json(
          { error: "Delay must be between 0 and 1440 minutes." },
          { status: 400 },
        ),
        headers,
      );
    }

    const approvalRequired = formData.get("approvalRequired") === "on";
    const approvalRoleSlugValues = formData.getAll(
      "approvalRoleSlug",
    ) as string[];

    if (approvalRequired && approvalRoleSlugValues.length === 0) {
      return withAuthHeaders(
        json(
          {
            error:
              "Select at least one approver role before enabling approval.",
          },
          { status: 400 },
        ),
        headers,
      );
    }

    const listHoursRaw =
      (formData.get("emailListMaxAgeHours") as string) ?? "0";
    const listHoursParsed = parseOutboundListMaxAgeHoursInput(listHoursRaw);
    if (!listHoursParsed.ok) {
      return withAuthHeaders(
        json({ error: listHoursParsed.error }, { status: 400 }),
        headers,
      );
    }
    const listHours = listHoursParsed.hours;

    const recipientOverride = (
      (formData.get("recipientOverride") as string) ?? ""
    ).trim();
    const globalBccArchive = (
      (formData.get("globalBccArchive") as string) ?? ""
    ).trim();
    const emailLooksValid = (v: string) =>
      v === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
    if (
      !emailLooksValid(recipientOverride) ||
      !emailLooksValid(globalBccArchive)
    ) {
      return withAuthHeaders(
        json(
          { error: "Enter valid email addresses or leave the fields blank." },
          { status: 400 },
        ),
        headers,
      );
    }

    const updates = [
      { key: "outbound_delay_minutes", value: String(delay) },
      {
        key: "recipient_override",
        value: recipientOverride,
      },
      {
        key: "outbound_global_bcc",
        value: globalBccArchive,
      },
      {
        key: "email_list_max_age_hours",
        value: String(listHours),
      },
      {
        key: "outbound_approval_required",
        value: approvalRequired ? "true" : "false",
      },
      {
        key: "outbound_approval_role_slugs",
        value: JSON.stringify(approvalRoleSlugValues),
      },
    ];

    await Promise.all(
      updates.map((u) =>
        db
          .insert(emailSettings)
          .values({
            key: u.key,
            value: u.value,
            updatedBy,
            kind: "operational",
          })
          .onConflictDoUpdate({
            target: emailSettings.key,
            set: {
              value: u.value,
              updatedAt: new Date(),
              updatedBy,
              kind: "operational",
            },
          }),
      ),
    );
    return withAuthHeaders(json({ success: true }), headers);
  }

  if (intent === "createSnippet") {
    const key = normalizeEmailSnippetKeyInput(
      (formData.get("key") as string) ?? "",
    );
    const value = (formData.get("value") as string) ?? "";
    if (!SNIPPET_KEY_RE.test(key)) {
      return withAuthHeaders(
        json(
          {
            error:
              "Snippet name must start with a letter and contain only letters, numbers, or underscores.",
          },
          { status: 400 },
        ),
        headers,
      );
    }
    if (RESERVED_SNIPPET_KEYS.has(key)) {
      return withAuthHeaders(
        json({ error: "That snippet name is reserved." }, { status: 400 }),
        headers,
      );
    }
    try {
      await db.insert(emailSettings).values({
        key,
        value,
        updatedBy,
        kind: "merge",
      });
    } catch (err: unknown) {
      if (isUniqueViolation(err)) {
        return withAuthHeaders(
          json(
            { error: "A snippet with this name already exists." },
            { status: 400 },
          ),
          headers,
        );
      }
      throw err;
    }
    return withAuthHeaders(json({ success: true }), headers);
  }

  if (intent === "updateSnippet") {
    const originalKey = ((formData.get("originalKey") as string) ?? "").trim();
    const newKey = normalizeEmailSnippetKeyInput(
      (formData.get("key") as string) ?? "",
    );
    const value = (formData.get("value") as string) ?? "";
    if (!originalKey || !newKey) {
      return withAuthHeaders(
        json({ error: "Snippet name is required." }, { status: 400 }),
        headers,
      );
    }

    if (newKey !== originalKey) {
      const activeTemplates = await db
        .select()
        .from(emailTemplates)
        .where(eq(emailTemplates.isArchived, false));
      const referenced = templatesReferencingSnippetKey(
        activeTemplates,
        originalKey,
      );
      if (referenced.length > 0) {
        return withAuthHeaders(
          json(
            {
              error: `Cannot rename. Still referenced in: ${referenced.map((t) => t.name).join(", ")}. Remove {{${originalKey}}} from those templates first.`,
            },
            { status: 400 },
          ),
          headers,
        );
      }
      if (!SNIPPET_KEY_RE.test(newKey)) {
        return withAuthHeaders(
          json(
            {
              error:
                "Snippet name must start with a letter and contain only letters, numbers, or underscores.",
            },
            { status: 400 },
          ),
          headers,
        );
      }
      if (RESERVED_SNIPPET_KEYS.has(newKey)) {
        return withAuthHeaders(
          json({ error: "That snippet name is reserved." }, { status: 400 }),
          headers,
        );
      }
      try {
        const updated = await db
          .update(emailSettings)
          .set({
            key: newKey,
            value,
            updatedAt: new Date(),
            updatedBy,
          })
          .where(
            and(
              eq(emailSettings.key, originalKey),
              eq(emailSettings.kind, "merge"),
            ),
          )
          .returning({ id: emailSettings.id });
        if (updated.length === 0) {
          return withAuthHeaders(
            json({ error: "Snippet not found." }, { status: 404 }),
            headers,
          );
        }
      } catch (err: unknown) {
        if (isUniqueViolation(err)) {
          return withAuthHeaders(
            json(
              { error: "A snippet with this name already exists." },
              { status: 400 },
            ),
            headers,
          );
        }
        throw err;
      }
      return withAuthHeaders(json({ success: true }), headers);
    }

    const updated = await db
      .update(emailSettings)
      .set({ value, updatedAt: new Date(), updatedBy })
      .where(
        and(
          eq(emailSettings.key, originalKey),
          eq(emailSettings.kind, "merge"),
        ),
      )
      .returning({ id: emailSettings.id });
    if (updated.length === 0) {
      return withAuthHeaders(
        json({ error: "Snippet not found." }, { status: 404 }),
        headers,
      );
    }
    return withAuthHeaders(json({ success: true }), headers);
  }

  if (intent === "deleteSnippet") {
    const key = ((formData.get("key") as string) ?? "").trim();
    if (!key) {
      return withAuthHeaders(
        json({ error: "Snippet name is required." }, { status: 400 }),
        headers,
      );
    }
    const activeTemplates = await db
      .select()
      .from(emailTemplates)
      .where(eq(emailTemplates.isArchived, false));
    const referenced = templatesReferencingSnippetKey(activeTemplates, key);
    if (referenced.length > 0) {
      return withAuthHeaders(
        json(
          {
            error: `Cannot delete. Still referenced in: ${referenced.map((t) => t.name).join(", ")}. Remove {{${key}}} from those templates first.`,
          },
          { status: 400 },
        ),
        headers,
      );
    }
    await db
      .delete(emailSettings)
      .where(and(eq(emailSettings.key, key), eq(emailSettings.kind, "merge")));
    return withAuthHeaders(json({ success: true }), headers);
  }

  if (intent === "createIdentity" || intent === "updateIdentity") {
    const id =
      intent === "updateIdentity"
        ? parseInt(formData.get("id") as string, 10)
        : null;
    const fromEmail = (formData.get("fromEmail") as string)
      ?.trim()
      .toLowerCase();
    const fromDisplayName =
      ((formData.get("fromDisplayName") as string) ?? "").trim() || null;
    const replyToEmail =
      ((formData.get("replyToEmail") as string) ?? "").trim() || null;

    if (!fromEmail) {
      return withAuthHeaders(
        json({ error: "From email is required." }, { status: 400 }),
        headers,
      );
    }
    if (!isEmailDomainAllowed(fromEmail)) {
      return withAuthHeaders(
        json(
          { error: "From email domain must be in EMAIL_DOMAIN allowlist." },
          { status: 400 },
        ),
        headers,
      );
    }
    if (replyToEmail && !isEmailDomainAllowed(replyToEmail)) {
      return withAuthHeaders(
        json(
          { error: "Reply-To domain must be in EMAIL_DOMAIN allowlist." },
          { status: 400 },
        ),
        headers,
      );
    }

    if (intent === "createIdentity") {
      const setDefault = formData.get("setDefault") === "on";
      try {
        await db.transaction(async (tx) => {
          if (setDefault) {
            await tx
              .update(emailIdentities)
              .set({ isDefault: false, updatedAt: new Date(), updatedBy })
              .where(eq(emailIdentities.isArchived, false));
          }
          await tx.insert(emailIdentities).values({
            fromEmail,
            fromDisplayName,
            replyToEmail,
            isDefault: setDefault,
            updatedBy,
          });
        });
      } catch (err: unknown) {
        if (isUniqueViolation(err)) {
          return withAuthHeaders(
            json(
              {
                error:
                  "A sender identity with this from-address already exists (or another unique constraint was violated).",
              },
              { status: 400 },
            ),
            headers,
          );
        }
        console.error("[admin email] createIdentity failed", err);
        return withAuthHeaders(
          json(
            {
              error:
                "Could not save sender identity. Check server logs for details, or try again in a few seconds.",
            },
            { status: 500 },
          ),
          headers,
        );
      }
    } else {
      if (!id || isNaN(id)) {
        return withAuthHeaders(
          json({ error: "Invalid identity." }, { status: 400 }),
          headers,
        );
      }
      try {
        const updated = await db
          .update(emailIdentities)
          .set({
            fromEmail,
            fromDisplayName,
            replyToEmail,
            updatedAt: new Date(),
            updatedBy,
          })
          .where(
            and(
              eq(emailIdentities.id, id),
              eq(emailIdentities.isArchived, false),
            ),
          )
          .returning({ id: emailIdentities.id });
        if (updated.length === 0) {
          return withAuthHeaders(
            json(
              { error: "That sender identity is archived or was removed." },
              { status: 404 },
            ),
            headers,
          );
        }
      } catch (err: unknown) {
        if (isUniqueViolation(err)) {
          return withAuthHeaders(
            json(
              {
                error:
                  "Another identity already uses this from-address, or a unique field conflicts.",
              },
              { status: 400 },
            ),
            headers,
          );
        }
        console.error("[admin email] updateIdentity failed", err);
        return withAuthHeaders(
          json(
            {
              error:
                "Could not update sender identity. Check server logs for details, or try again in a few seconds.",
            },
            { status: 500 },
          ),
          headers,
        );
      }
    }
    return withAuthHeaders(json({ success: true }), headers);
  }

  if (intent === "setDefaultIdentity") {
    const id = parseInt(formData.get("id") as string, 10);
    if (isNaN(id)) {
      return withAuthHeaders(
        json({ error: "Invalid identity." }, { status: 400 }),
        headers,
      );
    }

    const found = await db.transaction(async (tx) => {
      const updated = await tx
        .update(emailIdentities)
        .set({ isDefault: true, updatedAt: new Date(), updatedBy })
        .where(
          and(
            eq(emailIdentities.id, id),
            eq(emailIdentities.isArchived, false),
          ),
        )
        .returning({ id: emailIdentities.id });
      if (updated.length === 0) return false;
      await tx
        .update(emailIdentities)
        .set({ isDefault: false, updatedAt: new Date(), updatedBy })
        .where(
          and(
            ne(emailIdentities.id, id),
            eq(emailIdentities.isArchived, false),
          ),
        );
      return true;
    });
    if (!found) {
      return withAuthHeaders(
        json(
          { error: "That sender identity is archived or was removed." },
          { status: 404 },
        ),
        headers,
      );
    }
    return withAuthHeaders(json({ success: true }), headers);
  }

  if (intent === "archiveIdentity") {
    const id = parseInt(formData.get("id") as string, 10);
    if (isNaN(id)) {
      return withAuthHeaders(
        json({ error: "Invalid identity." }, { status: 400 }),
        headers,
      );
    }

    const [inUse] = await db
      .select({ id: emailTemplates.id })
      .from(emailTemplates)
      .where(
        and(
          eq(emailTemplates.emailIdentityId, id),
          eq(emailTemplates.isArchived, false),
        ),
      )
      .limit(1);
    if (inUse) {
      return withAuthHeaders(
        json(
          {
            error:
              "Cannot archive this identity because active templates use it.",
          },
          { status: 400 },
        ),
        headers,
      );
    }

    await db
      .update(emailIdentities)
      .set({
        isArchived: true,
        isDefault: false,
        updatedAt: new Date(),
        updatedBy,
      })
      .where(eq(emailIdentities.id, id));
    return withAuthHeaders(json({ success: true }), headers);
  }

  if (intent === "testTemplateDraft") {
    const layoutSlug = (formData.get("layoutSlug") as string)?.trim();
    const emailIdentityId = parseInt(
      formData.get("emailIdentityId") as string,
      10,
    );

    const layoutSlugCanonical = coerceLegacyEmailLayoutSlug(layoutSlug);
    if (!isRegisteredEmailLayoutSlug(layoutSlugCanonical)) {
      return withAuthHeaders(
        json({ error: "Invalid layout slug." }, { status: 400 }),
        headers,
      );
    }

    if (isNaN(emailIdentityId)) {
      return withAuthHeaders(
        json({ error: "Select a sender identity." }, { status: 400 }),
        headers,
      );
    }

    const [identity] = await db
      .select()
      .from(emailIdentities)
      .where(
        and(
          eq(emailIdentities.id, emailIdentityId),
          eq(emailIdentities.isArchived, false),
        ),
      )
      .limit(1);
    if (!identity) {
      return withAuthHeaders(
        json(
          { error: "Selected sender identity is invalid." },
          { status: 400 },
        ),
        headers,
      );
    }

    const recipientEmail = userDetails.email?.trim() ?? "";
    if (process.env.NODE_ENV === "development") {
      console.info("[admin/email] Template test send started");
    }
    const result = await sendDraftTemplateTestEmail({
      formData,
      recipientEmail,
      identity,
      actorSource: {
        email: userDetails.email?.trim() || "",
        name: userDetails.name,
      },
    });
    if (process.env.NODE_ENV === "development") {
      console.info(
        `[admin/email] Template test send finished: ${result.ok ? "ok" : result.error}`,
      );
    }
    if (!result.ok) {
      return withAuthHeaders(
        json({ error: result.error }, { status: result.status }),
        headers,
      );
    }
    return withAuthHeaders(
      json({ success: true as const, testTemplateSent: true as const }),
      headers,
    );
  }

  if (intent === "createTemplate" || intent === "updateTemplate") {
    const id =
      intent === "updateTemplate"
        ? parseInt(formData.get("id") as string, 10)
        : null;
    const name = (formData.get("name") as string)?.trim();
    let slug = (formData.get("slug") as string)?.trim().toLowerCase();
    const layoutSlugRaw =
      (formData.get("layoutSlug") as string)?.trim() ?? "";
    const layoutSlug = coerceLegacyEmailLayoutSlug(layoutSlugRaw);
    const contextKeyRaw = formData.get("contextKey");
    const contextKey = normalizeContextKey(contextKeyRaw);
    const emailIdentityId = parseInt(
      formData.get("emailIdentityId") as string,
      10,
    );
    const subjectTemplate = (formData.get("subjectTemplate") as string)?.trim();
    const toTemplateRaw = (formData.get("toTemplate") as string)?.trim();
    const { normalizeToTemplateString } =
      await import("~/lib/email/resolve-to-address.server");
    const toTemplate = normalizeToTemplateString(toTemplateRaw ?? "");
    const exampleEmailLayoutsEnabled = await isExampleEmailLayoutsEnabled();

    if (intent === "createTemplate" && !slug && name) {
      slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
    }

    if ((contextKeyRaw as string)?.trim() && !contextKey) {
      return withAuthHeaders(
        json({ error: "Invalid context key." }, { status: 400 }),
        headers,
      );
    }
    if (!name || !subjectTemplate || !toTemplate) {
      return withAuthHeaders(
        json(
          { error: "Template name, subject, and To template are required." },
          { status: 400 },
        ),
        headers,
      );
    }
    if (!isRegisteredEmailLayoutSlug(layoutSlug)) {
      return withAuthHeaders(
        json({ error: "Invalid layout slug." }, { status: 400 }),
        headers,
      );
    }

    if (intent === "createTemplate") {
      if (!slug || !SLUG_RE.test(slug)) {
        return withAuthHeaders(
          json(
            {
              error:
                "Template name must contain at least one letter or number.",
            },
            { status: 400 },
          ),
          headers,
        );
      }
    } else if (!id || isNaN(id)) {
      return withAuthHeaders(
        json({ error: "Invalid template." }, { status: 400 }),
        headers,
      );
    }

    let existingLayoutSlug: string | null = null;
    if (intent === "updateTemplate") {
      const [existingRow] = await db
        .select({ layoutSlug: emailTemplates.layoutSlug })
        .from(emailTemplates)
        .where(
          and(eq(emailTemplates.id, id!), eq(emailTemplates.isArchived, false)),
        )
        .limit(1);
      if (!existingRow) {
        return withAuthHeaders(
          json({ error: "Template not found." }, { status: 404 }),
          headers,
        );
      }
      existingLayoutSlug = existingRow.layoutSlug;
    }

    if (intent === "createTemplate") {
      if (
        !isSelectableEmailLayoutSlug(layoutSlug, exampleEmailLayoutsEnabled)
      ) {
        return withAuthHeaders(
          json(
            { error: "This layout is not available for new templates." },
            { status: 400 },
          ),
          headers,
        );
      }
    } else if (
      !isSelectableEmailLayoutSlug(layoutSlug, exampleEmailLayoutsEnabled) &&
      layoutSlug !== existingLayoutSlug
    ) {
      return withAuthHeaders(
        json(
          { error: "This layout is not available for this template." },
          { status: 400 },
        ),
        headers,
      );
    }

    if (isNaN(emailIdentityId)) {
      return withAuthHeaders(
        json({ error: "Select a sender identity." }, { status: 400 }),
        headers,
      );
    }

    if (contextKey) {
      const conflict = await findConflictingTemplateForContextKey(
        contextKey,
        id ?? undefined,
      );
      if (conflict) {
        return withAuthHeaders(
          json({ error: contextConflictMessage(conflict) }, { status: 400 }),
          headers,
        );
      }
    }

    const [identity] = await db
      .select()
      .from(emailIdentities)
      .where(
        and(
          eq(emailIdentities.id, emailIdentityId),
          eq(emailIdentities.isArchived, false),
        ),
      )
      .limit(1);
    if (!identity) {
      return withAuthHeaders(
        json(
          { error: "Selected sender identity is invalid." },
          { status: 400 },
        ),
        headers,
      );
    }

    const layoutDef = getLayoutDefinition(layoutSlug);
    const rawBody = bodyCopyFromFormData(formData, layoutDef);
    const bodyParsed = parseBodyCopyForLayout(layoutSlug, rawBody);
    if (!bodyParsed.ok) {
      const mergedErrors = { ...bodyParsed.errors };
      const message =
        mergedErrors._root ??
        Object.values(mergedErrors)[0] ??
        "Invalid template body fields.";
      delete mergedErrors._root;
      return withAuthHeaders(
        json(
          {
            error: message,
            slotErrors: mergedErrors,
          },
          { status: 400 },
        ),
        headers,
      );
    }
    const bodyCopy = bodyParsed.data;
    const requiredAttachmentDocumentKinds =
      parseRequiredAttachmentDocumentKindsFromForm(formData);

    try {
      if (intent === "createTemplate") {
        await db.insert(emailTemplates).values({
          slug: slug!,
          name,
          layoutSlug,
          contextKey,
          emailIdentityId,
          subjectTemplate,
          toTemplate,
          bodyCopy,
          requiredAttachmentDocumentKinds,
          updatedBy,
        });
      } else {
        await db
          .update(emailTemplates)
          .set({
            name,
            layoutSlug,
            contextKey,
            emailIdentityId,
            subjectTemplate,
            toTemplate,
            bodyCopy,
            requiredAttachmentDocumentKinds,
            updatedAt: new Date(),
            updatedBy,
          })
          .where(
            and(
              eq(emailTemplates.id, id!),
              eq(emailTemplates.isArchived, false),
            ),
          );
      }
    } catch (error) {
      if (isUniqueViolation(error)) {
        return withAuthHeaders(
          json(
            { error: "Slug or context key already exists." },
            { status: 400 },
          ),
          headers,
        );
      }
      throw error;
    }
    return withAuthHeaders(json({ success: true }), headers);
  }

  if (intent === "archiveTemplate") {
    const id = parseInt(formData.get("id") as string, 10);
    if (isNaN(id)) {
      return withAuthHeaders(
        json({ error: "Invalid template." }, { status: 400 }),
        headers,
      );
    }

    await db
      .update(emailTemplates)
      .set({
        isArchived: true,
        contextKey: null,
        updatedAt: new Date(),
        updatedBy,
      })
      .where(eq(emailTemplates.id, id));
    return withAuthHeaders(json({ success: true }), headers);
  }

  if (intent === "importEmailTemplates") {
    // Prefer plain `payload` string: `useFetcher` + `?_data=` can drop multipart file
    // parts before they reach the action; reading the file in the client avoids that.
    const payloadField = formData.get("payload");
    let text: string | null =
      typeof payloadField === "string" && payloadField.length > 0
        ? payloadField
        : null;

    if (text === null) {
      const file = formData.get("file");
      const isUploadPart =
        file instanceof Blob ||
        (typeof file === "object" &&
          file !== null &&
          typeof (file as Blob).size === "number" &&
          typeof (file as Blob).text === "function");
      if (isUploadPart && (file as Blob).size > 0) {
        text = await (file as Blob).text();
      }
    }

    if (text === null || text.trim() === "") {
      return withAuthHeaders(
        json(
          { error: "Choose a non-empty JSON file to import." },
          { status: 400 },
        ),
        headers,
      );
    }
    const parsed = parseEmailTemplatesImportJson(text);
    if (!parsed.ok) {
      return withAuthHeaders(
        json({ error: parsed.error }, { status: 400 }),
        headers,
      );
    }
    const exampleEmailLayoutsEnabled = await isExampleEmailLayoutsEnabled();
    const result = await importEmailTemplatesFromPayload(parsed.payload, {
      updatedBy,
      exampleEmailLayoutsEnabled,
    });
    if (!result.ok) {
      return withAuthHeaders(
        json({ error: result.error }, { status: result.status ?? 400 }),
        headers,
      );
    }
    return withAuthHeaders(
      json({
        success: true as const,
        importedCount: result.importedCount,
      }),
      headers,
    );
  }

  return withAuthHeaders(
    json({ error: "Invalid action." }, { status: 400 }),
    headers,
  );
}

export default function AdminEmail() {
  const {
    settings,
    snippets,
    identities,
    templates,
    allowedDomains,
    exampleEmailLayoutsEnabled,
  } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<{
    success?: boolean;
    error?: string;
    slotErrors?: Record<string, string>;
  }>();
  const templateImportFetcher = useFetcher<{
    success?: boolean;
    error?: string;
    importedCount?: number;
  }>();
  const testTemplateFetcher = useFetcher<{
    success?: boolean;
    error?: string;
    testTemplateSent?: boolean;
  }>();
  const templateFormRef = useRef<HTMLFormElement>(null);
  const templateTestAwaitingResult = useRef(false);
  const templateImportFileRef = useRef<HTMLInputElement>(null);
  const [templateTestFeedback, setTemplateTestFeedback] = useState<
    { kind: "ok"; text: string } | { kind: "err"; text: string } | null
  >(null);
  /** True while the action runs (POST). */
  const fetcherIsSubmitting = fetcher.state === "submitting";
  /** True while loaders revalidate after a successful mutation (not the HTTP POST itself). */
  const fetcherIsRevalidating = fetcher.state === "loading";
  /** Block competing actions until the full fetcher cycle completes. */
  const fetcherIsBusy = fetcher.state !== "idle";
  const templateImportBusy = templateImportFetcher.state !== "idle";
  const testTemplateBusy = testTemplateFetcher.state !== "idle";

  const [approvalRequired, setApprovalRequired] = useState(
    settings.approvalRequired,
  );
  useEffect(() => {
    setApprovalRequired(settings.approvalRequired);
  }, [settings.approvalRequired]);

  function saveProgressLabel(idle: string) {
    if (fetcherIsSubmitting) return "Saving...";
    if (fetcherIsRevalidating) return "Updating…";
    return idle;
  }

  const [templateSearch, setTemplateSearch] = useState("");
  const [identityModalOpen, setIdentityModalOpen] = useState(false);
  const [editingIdentity, setEditingIdentity] = useState<EmailIdentity | null>(
    null,
  );
  const [snippetModalOpen, setSnippetModalOpen] = useState(false);
  const [editingSnippet, setEditingSnippet] = useState<{
    key: string;
    value: string;
  } | null>(null);
  const [draftSnippetKey, setDraftSnippetKey] = useState("");
  const [draftEditSnippetKey, setDraftEditSnippetKey] = useState("");
  const [lockedSnippetHintOpen, setLockedSnippetHintOpen] = useState(false);
  const [templateModalOpen, setTemplateModalOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<EmailTemplate | null>(
    null,
  );
  const [templateLayoutSlug, setTemplateLayoutSlug] =
    useState<TemplateSlug>("styled-quote");
  const [mergeTokensReferenceOpen, setMergeTokensReferenceOpen] =
    useState(false);
  const [emailTemplatesToolbarMenuOpen, setEmailTemplatesToolbarMenuOpen] =
    useState(false);
  const emailTemplatesMenuTriggerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) {
      setIdentityModalOpen(false);
      setEditingIdentity(null);
      setSnippetModalOpen(false);
      setEditingSnippet(null);
      setTemplateModalOpen(false);
      setEditingTemplate(null);
    }
  }, [fetcher.state, fetcher.data]);

  useEffect(() => {
    if (testTemplateFetcher.state !== "idle") {
      return;
    }
    if (!templateTestAwaitingResult.current) {
      return;
    }
    templateTestAwaitingResult.current = false;
    if (testTemplateFetcher.data?.error) {
      setTemplateTestFeedback({
        kind: "err",
        text: testTemplateFetcher.data.error,
      });
      return;
    }
    if (testTemplateFetcher.data?.testTemplateSent) {
      setTemplateTestFeedback({
        kind: "ok",
        text: "Test email sent. Check your inbox.",
      });
    }
  }, [testTemplateFetcher.state, testTemplateFetcher.data]);

  useEffect(() => {
    if (!templateModalOpen) {
      setTemplateTestFeedback(null);
      templateTestAwaitingResult.current = false;
    }
  }, [templateModalOpen]);

  useEffect(() => {
    if (!templateModalOpen) {
      return;
    }
    const raw = editingTemplate?.layoutSlug ?? "styled-quote";
    const coerced = coerceLegacyEmailLayoutSlug(raw);
    const slug = isRegisteredEmailLayoutSlug(coerced) ? coerced : "styled-quote";
    setTemplateLayoutSlug(slug);
  }, [templateModalOpen, editingTemplate]);

  useEffect(() => {
    if (!snippetModalOpen) {
      setLockedSnippetHintOpen(false);
      return;
    }
    if (!editingSnippet) {
      setDraftSnippetKey("");
      setLockedSnippetHintOpen(false);
      return;
    }
    setLockedSnippetHintOpen(false);
    if (
      templatesReferencingSnippetKey(templates, editingSnippet.key).length === 0
    ) {
      setDraftEditSnippetKey(editingSnippet.key);
    }
  }, [snippetModalOpen, editingSnippet, templates]);

  const templatesReferencingEditingSnippet = editingSnippet
    ? templatesReferencingSnippetKey(templates, editingSnippet.key)
    : [];
  const snippetRenameLocked = templatesReferencingEditingSnippet.length > 0;
  const snippetKeyForCollisionHint = editingSnippet
    ? snippetRenameLocked
      ? editingSnippet.key
      : draftEditSnippetKey
    : draftSnippetKey;

  const activeIdentities = identities.filter(
    (i: EmailIdentity) => !i.isArchived,
  );
  const filteredTemplates = templateSearch.trim()
    ? matchSorter(templates, templateSearch, {
        keys: ["name", "slug", "layoutSlug", "contextKey", "subjectTemplate"],
      })
    : templates;
  const templateSlotInitial = useMemo(() => {
    if (!templateModalOpen) {
      return null;
    }
    const slug = templateLayoutSlug;
    if (
      editingTemplate &&
      isRegisteredEmailLayoutSlug(
        coerceLegacyEmailLayoutSlug(editingTemplate.layoutSlug),
      ) &&
      coerceLegacyEmailLayoutSlug(editingTemplate.layoutSlug) === slug
    ) {
      const parsed = parseBodyCopyForLayout(
        coerceLegacyEmailLayoutSlug(editingTemplate.layoutSlug),
        editingTemplate.bodyCopy ?? {},
      );
      if (parsed.ok) {
        return parsed.data as Record<string, unknown>;
      }
    }
    return getDefaultBodyCopyForLayout(slug) as Record<string, unknown>;
  }, [templateModalOpen, templateLayoutSlug, editingTemplate]);

  const templateLayoutOptions = useMemo((): TemplateSlug[] => {
    const base = [...getSelectableEmailLayoutSlugs(exampleEmailLayoutsEnabled)];
    const cur = editingTemplate?.layoutSlug
      ? coerceLegacyEmailLayoutSlug(editingTemplate.layoutSlug)
      : undefined;
    if (cur && isRegisteredEmailLayoutSlug(cur) && !base.includes(cur)) {
      return [cur, ...base];
    }
    return base;
  }, [editingTemplate, exampleEmailLayoutsEnabled]);

  const templateLayoutDefinition = useMemo(
    () => getLayoutDefinition(templateLayoutSlug),
    [templateLayoutSlug],
  );

  const pencilIcon = (
    <svg
      className="w-[18px] h-[18px]"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
      />
    </svg>
  );

  const trashIcon = (
    <svg
      className="w-[18px] h-[18px]"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
      />
    </svg>
  );

  const plusIcon = (
    <svg
      className="h-[18px] w-[18px]"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
      aria-hidden
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M12 4v16m8-8H4"
      />
    </svg>
  );

  /** Distinct from primary app CTAs: outlined control for section “add” actions. */
  const addSectionIconButtonClass =
    "shrink-0 rounded-lg border border-gray-200 bg-white shadow-sm text-gray-700 hover:bg-gray-50 hover:border-gray-300 dark:border-slate-600 dark:bg-slate-900 dark:text-gray-200 dark:hover:bg-slate-800 dark:hover:border-slate-500";

  function handleArchiveIdentity(id: number) {
    if (!confirm("Are you sure you want to archive this sender identity?"))
      return;
    const formData = new FormData();
    formData.set("intent", "archiveIdentity");
    formData.set("id", String(id));
    fetcher.submit(formData, { method: "post", action: ADMIN_EMAIL_ACTION });
  }

  function handleSetDefault(id: number) {
    const formData = new FormData();
    formData.set("intent", "setDefaultIdentity");
    formData.set("id", String(id));
    fetcher.submit(formData, { method: "post", action: ADMIN_EMAIL_ACTION });
  }

  function handleArchiveTemplate(id: number) {
    if (!confirm("Are you sure you want to archive this template?")) return;
    const formData = new FormData();
    formData.set("intent", "archiveTemplate");
    formData.set("id", String(id));
    fetcher.submit(formData, { method: "post", action: ADMIN_EMAIL_ACTION });
  }

  function handleExportEmailTemplates() {
    const exported: Array<{
      slug: string;
      name: string;
      layoutSlug: string;
      contextKey: string | null;
      fromEmail: string;
      subjectTemplate: string;
      bodyCopy: unknown;
      requiredAttachmentDocumentKinds: string[];
    }> = [];

    for (const t of templates) {
      const identity = identities.find(
        (i: EmailIdentity) => i.id === t.emailIdentityId,
      );
      if (!identity || identity.isArchived) {
        window.alert(
          `Cannot export: template "${t.slug}" uses a missing or archived sender identity.`,
        );
        return;
      }
      exported.push({
        slug: t.slug,
        name: t.name,
        layoutSlug: t.layoutSlug,
        contextKey: t.contextKey,
        fromEmail: identity.fromEmail,
        subjectTemplate: t.subjectTemplate,
        bodyCopy: t.bodyCopy,
        requiredAttachmentDocumentKinds:
          t.requiredAttachmentDocumentKinds ?? [],
      });
    }

    const payload = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      templates: exported,
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const d = new Date();
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    a.href = url;
    a.download = `email-templates-${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function openTemplateImportPicker() {
    templateImportFileRef.current?.click();
  }

  function handleTemplateImportFileChange(
    event: ChangeEvent<HTMLInputElement>,
  ) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    void (async () => {
      const text = await file.text();
      if (text.trim() === "") return;

      const formData = new FormData();
      formData.set("intent", "importEmailTemplates");
      formData.set("payload", text);
      templateImportFetcher.submit(formData, {
        method: "post",
        action: ADMIN_EMAIL_ACTION,
      });
    })();
  }

  const anyModalOpen =
    identityModalOpen ||
    snippetModalOpen ||
    templateModalOpen ||
    mergeTokensReferenceOpen;

  function handleDeleteSnippet(key: string) {
    if (
      !confirm(
        `Delete snippet "${key}"? This cannot be undone if no templates reference {{${key}}}.`,
      )
    ) {
      return;
    }
    const formData = new FormData();
    formData.set("intent", "deleteSnippet");
    formData.set("key", key);
    fetcher.submit(formData, { method: "post", action: ADMIN_EMAIL_ACTION });
  }

  const inputClass =
    "w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-gray-400 focus:outline-none focus:ring-1 focus:ring-gray-400 dark:border-slate-600 dark:bg-slate-900 dark:text-white dark:placeholder:text-gray-500 dark:focus:border-blue-500 dark:focus:ring-blue-500";

  const labelClass =
    "block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5";

  const helperClass = "mt-1 text-xs text-gray-400 dark:text-gray-500";

  const thClass =
    "px-4 py-3 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400";

  const errorBanner = fetcher.data?.error ? (
    <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200">
      {fetcher.data.error}
    </div>
  ) : null;

  return (
    <div className="max-w-[1920px] mx-auto">
      <AdminPageHeader
        breadcrumbs={[{ label: "Admin", href: "/admin" }, { label: "Email" }]}
      />

      <div className="px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
        <div className="mb-8">
          <h1 className="text-2xl font-semibold text-gray-900 dark:text-gray-100 transition-colors duration-150">
            Email Configuration
          </h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Configure global delivery settings, sender identities, and email
            templates.
          </p>
        </div>

        {!anyModalOpen && errorBanner && (
          <div className="mb-6">{errorBanner}</div>
        )}

        <div className="space-y-8">
          {/* ── Global Settings ── */}
          <div className="rounded-xl border border-gray-200 bg-white p-5 sm:p-6 dark:border-slate-700 dark:bg-slate-800">
            <div className="mb-5">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
                Global Settings
              </h2>
            </div>
            <fetcher.Form
              method="post"
              action={ADMIN_EMAIL_ACTION}
              className="space-y-5"
            >
              <input type="hidden" name="intent" value="saveSettings" />
              <div className="grid gap-5 sm:grid-cols-2">
                <div>
                  <label className={labelClass}>Outbound Delay (minutes)</label>
                  <input
                    type="number"
                    name="outboundDelayMinutes"
                    defaultValue={settings.outboundDelayMinutes}
                    min={0}
                    max={1440}
                    className={inputClass}
                  />
                  <p className={helperClass}>
                    Delay before emails are sent. 0 = immediate.
                  </p>
                </div>
                <div>
                  <label className={labelClass}>Outbound list — max age</label>
                  <input
                    type="text"
                    name="emailListMaxAgeHours"
                    defaultValue={settings.emailListMaxAgeHours}
                    placeholder="e.g. 96, 4d, 1w"
                    autoComplete="off"
                    className={inputClass}
                  />
                  <p className={helperClass}>
                    Hours, or suffix{" "}
                    <code className="rounded bg-gray-100 px-1 text-xs dark:bg-slate-700">
                      d
                    </code>{" "}
                    (days) or{" "}
                    <code className="rounded bg-gray-100 px-1 text-xs dark:bg-slate-700">
                      w
                    </code>{" "}
                    (weeks). Examples: 96, 4d, 1w. On /emails, only sends from
                    this window are listed. 0 = no limit.
                  </p>
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className={labelClass}>Test recipient override</label>
                  <input
                    type="email"
                    name="recipientOverride"
                    defaultValue={settings.recipientOverride}
                    placeholder="Optional — send all To: here"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>
                    Global BCC (archive copy)
                  </label>
                  <input
                    type="email"
                    name="globalBccArchive"
                    defaultValue={settings.globalBccArchive}
                    placeholder="Optional — hidden copy of every send"
                    className={inputClass}
                  />
                </div>
              </div>
              <p className={`${helperClass} -mt-1`}>
                Override replaces the visible recipient for testing. Global BCC
                adds a hidden copy without changing who receives the message.
              </p>
              <div className="space-y-3 border-t border-gray-200 pt-5 dark:border-gray-600">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-6">
                  <div className="shrink-0 sm:max-w-xs">
                    <div className="flex items-center gap-3">
                      <input
                        type="checkbox"
                        id="approvalRequired"
                        name="approvalRequired"
                        checked={approvalRequired}
                        onChange={(e) => setApprovalRequired(e.target.checked)}
                        className="h-4 w-4 rounded border-gray-300 text-[#840606] focus:ring-[#840606] dark:border-slate-600"
                      />
                      <label
                        htmlFor="approvalRequired"
                        className="text-sm font-medium text-gray-900 dark:text-gray-100"
                      >
                        Require approval before sending
                      </label>
                    </div>
                    <p className={`${helperClass} mt-1 pl-7`}>
                      Approvers use the outbound email list to approve, reject,
                      or request a preview.
                    </p>
                  </div>
                  <div
                    className={`min-w-0 flex-1 ${approvalRequired ? "" : "hidden"}`}
                  >
                    <label className={labelClass}>Approver roles</label>
                    <details className="relative group">
                      <summary
                        className={`${inputClass} cursor-pointer list-none flex items-center justify-between gap-2 marker:content-none [&::-webkit-details-marker]:hidden`}
                      >
                        <span className="truncate text-left">
                          {settings.approvalRoleSlugs.length > 0
                            ? settings.approvalRoleSlugs.join(", ")
                            : "Select roles…"}
                        </span>
                        <svg
                          className="h-4 w-4 shrink-0 text-gray-400"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                          aria-hidden
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M19 9l-7 7-7-7"
                          />
                        </svg>
                      </summary>
                      <div className="absolute z-20 mt-1 w-full min-w-0 max-h-48 overflow-y-auto rounded-md border border-gray-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-800">
                        {USER_ROLES.map((role) => (
                          <label
                            key={role}
                            className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm hover:bg-gray-50 dark:hover:bg-slate-700"
                          >
                            <input
                              type="checkbox"
                              name="approvalRoleSlug"
                              value={role}
                              defaultChecked={settings.approvalRoleSlugs.includes(
                                role,
                              )}
                              className="h-4 w-4 rounded border-gray-300 text-[#840606] focus:ring-[#840606] dark:border-slate-600"
                            />
                            <span className="text-gray-800 dark:text-gray-200">
                              {role}
                            </span>
                          </label>
                        ))}
                      </div>
                    </details>
                    <p className={helperClass}>
                      These roles can approve, reject, or email themselves a
                      copy from the list.
                    </p>
                  </div>
                </div>
              </div>
              <div className="flex justify-end border-t border-gray-200 pt-4 dark:border-gray-600">
                <Button
                  type="submit"
                  variant="primary"
                  disabled={fetcherIsBusy}
                >
                  {saveProgressLabel("Save Settings")}
                </Button>
              </div>
            </fetcher.Form>
          </div>

          {/* ── Snippets (merge fields) ── */}
          <div className="rounded-xl border border-gray-200 bg-white p-5 sm:p-6 dark:border-slate-700 dark:bg-slate-800">
            <div className="mb-5 flex items-start justify-between gap-3">
              <div className="min-w-0 pr-2">
                <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
                  Snippets
                </h2>
                <p className={helperClass}>
                  Short reusable pieces of text. Use{" "}
                  <code className="rounded bg-gray-100 px-1 text-xs dark:bg-slate-700">
                    {"{{snippetName}}"}
                  </code>{" "}
                  in any template subject or body.
                </p>
              </div>
              <IconButton
                type="button"
                icon={plusIcon}
                variant="default"
                className={addSectionIconButtonClass}
                title="Add snippet"
                aria-label="Add snippet"
                onClick={() => {
                  setEditingSnippet(null);
                  setSnippetModalOpen(true);
                }}
              />
            </div>

            {snippets.length === 0 ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">
                No snippets yet. Add one for signatures, footers, or other
                reusable lines.
              </p>
            ) : (
              <div className="-mx-5 sm:-mx-6 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 dark:border-gray-600">
                      <th className={`${thClass} pl-5 sm:pl-6`}>Name</th>
                      <th className={thClass}>Preview</th>
                      <th className={`${thClass} text-right pr-5 sm:pr-6`}>
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {snippets.map((s: EmailSnippetRow) => (
                      <tr
                        key={s.key}
                        className="group transition-colors hover:bg-gray-50 dark:hover:bg-slate-700/40"
                      >
                        <td className="px-4 py-3 pl-5 sm:pl-6 font-mono text-sm font-medium text-gray-900 dark:text-gray-100">
                          {s.key}
                        </td>
                        <td className="max-w-md truncate px-4 py-3 text-gray-600 dark:text-gray-300">
                          {s.value || "(empty)"}
                        </td>
                        <td className="px-4 py-3 pr-5 sm:pr-6">
                          <div className="flex items-center justify-end gap-1">
                            <IconButton
                              icon={pencilIcon}
                              variant="default"
                              title="Edit snippet"
                              onClick={() => {
                                setEditingSnippet({
                                  key: s.key,
                                  value: s.value,
                                });
                                setSnippetModalOpen(true);
                              }}
                            />
                            <IconButton
                              icon={trashIcon}
                              variant="danger"
                              title="Delete snippet"
                              onClick={() => handleDeleteSnippet(s.key)}
                              disabled={fetcherIsBusy}
                            />
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* ── Sender Identities ── */}
          <div className="rounded-xl border border-gray-200 bg-white p-5 sm:p-6 dark:border-slate-700 dark:bg-slate-800">
            <div className="mb-5 flex items-start justify-between gap-3">
              <h2 className="min-w-0 pr-2 text-lg font-semibold text-gray-900 dark:text-white">
                Sender Identities
              </h2>
              <IconButton
                type="button"
                icon={plusIcon}
                variant="default"
                className={addSectionIconButtonClass}
                title="Add sender identity"
                aria-label="Add sender identity"
                onClick={() => {
                  setEditingIdentity(null);
                  setIdentityModalOpen(true);
                }}
              />
            </div>

            {allowedDomains.length > 0 && (
              <div className="mb-5 flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
                <span className="font-medium">Allowed domains:</span>
                <div className="flex flex-wrap gap-1.5">
                  {allowedDomains.map((domain: string) => (
                    <span
                      key={domain}
                      className="inline-flex rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                    >
                      {domain}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {activeIdentities.length === 0 ? (
              <div className="py-12 text-center">
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  No sender identities configured yet.
                </p>
                <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">
                  Add one to start sending emails.
                </p>
              </div>
            ) : (
              <div className="-mx-5 sm:-mx-6 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 dark:border-gray-600">
                      <th className={`${thClass} pl-5 sm:pl-6`}>From Email</th>
                      <th className={thClass}>Display Name</th>
                      <th className={thClass}>Reply-To</th>
                      <th className={thClass}>Status</th>
                      <th className={`${thClass} text-right pr-5 sm:pr-6`}>
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {activeIdentities.map((identity: EmailIdentity) => (
                      <tr
                        key={identity.id}
                        className="group transition-colors hover:bg-gray-50 dark:hover:bg-slate-700/40"
                      >
                        <td className="px-4 py-3 pl-5 sm:pl-6 font-medium text-gray-900 dark:text-gray-100">
                          {identity.fromEmail}
                        </td>
                        <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                          {identity.fromDisplayName || (
                            <span className="text-gray-300 dark:text-gray-600">
                              —
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                          {identity.replyToEmail || (
                            <span className="text-gray-300 dark:text-gray-600">
                              —
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {identity.isDefault ? (
                            <span className="inline-flex rounded-full bg-green-50 px-2.5 py-0.5 text-xs font-semibold text-green-600 dark:bg-green-900/20 dark:text-green-400">
                              Default
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="text-xs font-medium text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-200"
                              onClick={() => handleSetDefault(identity.id)}
                              disabled={fetcherIsBusy}
                            >
                              Set as default
                            </button>
                          )}
                        </td>
                        <td className="px-4 py-3 pr-5 sm:pr-6">
                          <div className="flex items-center justify-end gap-1">
                            <IconButton
                              icon={pencilIcon}
                              variant="default"
                              title="Edit identity"
                              onClick={() => {
                                setEditingIdentity(identity);
                                setIdentityModalOpen(true);
                              }}
                            />
                            <IconButton
                              icon={trashIcon}
                              variant="danger"
                              title="Archive identity"
                              onClick={() => handleArchiveIdentity(identity.id)}
                              disabled={fetcherIsBusy}
                            />
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* ── Email Templates ── */}
          <div className="rounded-xl border border-gray-200 bg-white p-5 sm:p-6 dark:border-slate-700 dark:bg-slate-800">
            <input
              ref={templateImportFileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              aria-hidden
              onChange={handleTemplateImportFileChange}
            />
            <div className="mb-5 flex flex-col gap-3">
              {templateImportFetcher.state === "idle" &&
                templateImportFetcher.data?.success === true && (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-100">
                    {(templateImportFetcher.data.importedCount ?? 0) === 0
                      ? "File contained no templates to import."
                      : `Successfully imported ${templateImportFetcher.data.importedCount} template(s).`}
                  </div>
                )}
              {templateImportFetcher.state === "idle" &&
                templateImportFetcher.data &&
                "error" in templateImportFetcher.data &&
                templateImportFetcher.data.error && (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200">
                    {templateImportFetcher.data.error}
                  </div>
                )}
              <div className="flex items-start justify-between gap-3">
                <h2 className="min-w-0 pr-2 text-lg font-semibold text-gray-900 dark:text-white">
                  Email Templates
                </h2>
                <div className="flex shrink-0 items-center gap-1">
                  <div
                    className="relative shrink-0"
                    ref={emailTemplatesMenuTriggerRef}
                  >
                    <IconButton
                      type="button"
                      icon={
                        <EllipsisVertical
                          className="h-[18px] w-[18px]"
                          strokeWidth={2}
                          aria-hidden
                        />
                      }
                      variant="default"
                      className={addSectionIconButtonClass}
                      title="Email template options"
                      aria-label="Email template options"
                      aria-haspopup="menu"
                      aria-expanded={emailTemplatesToolbarMenuOpen}
                      onClick={() =>
                        setEmailTemplatesToolbarMenuOpen((o) => !o)
                      }
                    />
                    <EmailTemplatesToolbarMenu
                      isOpen={emailTemplatesToolbarMenuOpen}
                      onClose={() => setEmailTemplatesToolbarMenuOpen(false)}
                      excludeRef={emailTemplatesMenuTriggerRef}
                      onViewMergeTokenDocs={() =>
                        setMergeTokensReferenceOpen(true)
                      }
                      onExportTemplates={handleExportEmailTemplates}
                      onImportTemplates={openTemplateImportPicker}
                      importBusy={templateImportBusy}
                    />
                  </div>
                  <IconButton
                    type="button"
                    icon={plusIcon}
                    variant="default"
                    className={addSectionIconButtonClass}
                    title="Add email template"
                    aria-label="Add email template"
                    onClick={() => {
                      setEditingTemplate(null);
                      setTemplateLayoutSlug("styled-quote");
                      setTemplateModalOpen(true);
                    }}
                  />
                </div>
              </div>
              <div className="relative max-w-md">
                <svg
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 dark:text-gray-500"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                  />
                </svg>
                <input
                  type="search"
                  value={templateSearch}
                  onChange={(e) => setTemplateSearch(e.target.value)}
                  placeholder="Search..."
                  className="w-full rounded-lg border border-gray-200 bg-white py-1.5 pl-9 pr-3 text-sm text-gray-900 placeholder-gray-400 outline-none transition-colors focus:border-gray-400 dark:border-slate-600 dark:bg-slate-800 dark:text-white dark:placeholder-gray-500 dark:focus:border-slate-500"
                />
              </div>
            </div>

            {filteredTemplates.length === 0 ? (
              <div className="py-12 text-center">
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {templateSearch.trim()
                    ? "No templates match your search."
                    : "No email templates configured yet."}
                </p>
                {!templateSearch.trim() && (
                  <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">
                    Create a template to configure outbound email content.
                  </p>
                )}
              </div>
            ) : (
              <div className="-mx-5 sm:-mx-6 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 dark:border-gray-600">
                      <th className={`${thClass} pl-5 sm:pl-6`}>Name</th>
                      <th className={thClass}>System ID</th>
                      <th className={thClass}>Layout</th>
                      <th className={thClass}>Context</th>
                      <th className={thClass}>Subject</th>
                      <th className={`${thClass} text-right pr-5 sm:pr-6`}>
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {filteredTemplates.map((template: EmailTemplate) => (
                      <tr
                        key={template.id}
                        className="group transition-colors hover:bg-gray-50 dark:hover:bg-slate-700/40"
                      >
                        <td className="px-4 py-3 pl-5 sm:pl-6 font-medium text-gray-900 dark:text-gray-100">
                          {template.name}
                        </td>
                        <td className="px-4 py-3">
                          <code className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600 dark:bg-slate-700 dark:text-gray-300">
                            {template.slug}
                          </code>
                        </td>
                        <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                          {template.layoutSlug}
                        </td>
                        <td className="px-4 py-3">
                          {template.contextKey ? (
                            <span className="inline-flex rounded-full bg-purple-50 px-2.5 py-0.5 text-xs font-semibold text-purple-600 dark:bg-purple-900/20 dark:text-purple-400">
                              {template.contextKey}
                            </span>
                          ) : (
                            <span className="text-gray-300 dark:text-gray-600">
                              —
                            </span>
                          )}
                        </td>
                        <td className="max-w-[200px] truncate px-4 py-3 text-gray-600 dark:text-gray-300">
                          {template.subjectTemplate}
                        </td>
                        <td className="px-4 py-3 pr-5 sm:pr-6">
                          <div className="flex items-center justify-end gap-1">
                            <IconButton
                              icon={pencilIcon}
                              variant="default"
                              title="Edit template"
                              onClick={() => {
                                setEditingTemplate(template);
                                setTemplateModalOpen(true);
                              }}
                            />
                            <IconButton
                              icon={trashIcon}
                              variant="danger"
                              title="Archive template"
                              onClick={() => handleArchiveTemplate(template.id)}
                              disabled={fetcherIsBusy}
                            />
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Identity Create/Edit Modal ── */}
      <Modal
        isOpen={identityModalOpen}
        onClose={() => {
          setIdentityModalOpen(false);
          setEditingIdentity(null);
        }}
        title={editingIdentity ? "Edit Sender Identity" : "Add Sender Identity"}
      >
        {identityModalOpen && errorBanner && (
          <div className="mb-4">{errorBanner}</div>
        )}
        <fetcher.Form
          method="post"
          action={ADMIN_EMAIL_ACTION}
          key={editingIdentity?.id ?? "new-identity"}
          className="space-y-4"
        >
          <input
            type="hidden"
            name="intent"
            value={editingIdentity ? "updateIdentity" : "createIdentity"}
          />
          {editingIdentity && (
            <input type="hidden" name="id" value={editingIdentity.id} />
          )}
          <div>
            <label className={labelClass}>From Email</label>
            <input
              name="fromEmail"
              type="email"
              required
              defaultValue={editingIdentity?.fromEmail ?? ""}
              placeholder="noreply@yourdomain.com"
              className={inputClass}
            />
            {allowedDomains.length > 0 && (
              <p className={helperClass}>
                Must use one of: {allowedDomains.join(", ")}
              </p>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={labelClass}>Display Name</label>
              <input
                name="fromDisplayName"
                type="text"
                defaultValue={editingIdentity?.fromDisplayName ?? ""}
                placeholder="Subtract Manufacturing"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Reply-To</label>
              <input
                name="replyToEmail"
                type="email"
                defaultValue={editingIdentity?.replyToEmail ?? ""}
                placeholder="support@yourdomain.com"
                className={inputClass}
              />
            </div>
          </div>
          {!editingIdentity && (
            <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                name="setDefault"
                className="rounded border-gray-300"
              />
              Set as default identity
            </label>
          )}
          <div className="flex justify-end gap-3 border-t border-gray-200 pt-4 dark:border-gray-600">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setIdentityModalOpen(false);
                setEditingIdentity(null);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={fetcherIsBusy}>
              {saveProgressLabel(
                editingIdentity ? "Save Changes" : "Add Identity",
              )}
            </Button>
          </div>
        </fetcher.Form>
      </Modal>

      {/* ── Snippet Create/Edit Modal ── */}
      <Modal
        isOpen={snippetModalOpen}
        onClose={() => {
          setSnippetModalOpen(false);
          setEditingSnippet(null);
        }}
        title={editingSnippet ? "Edit Snippet" : "Add Snippet"}
      >
        {snippetModalOpen && errorBanner && (
          <div className="mb-4">{errorBanner}</div>
        )}
        <fetcher.Form
          method="post"
          action={ADMIN_EMAIL_ACTION}
          key={editingSnippet?.key ?? "new-snippet"}
          className="space-y-4"
        >
          <input
            type="hidden"
            name="intent"
            value={editingSnippet ? "updateSnippet" : "createSnippet"}
          />
          <div>
            <label className={labelClass}>Snippet name</label>
            {editingSnippet ? (
              <>
                <input
                  type="hidden"
                  name="originalKey"
                  value={editingSnippet.key}
                />
                {snippetRenameLocked ? (
                  <>
                    <input
                      type="hidden"
                      name="key"
                      value={editingSnippet.key}
                    />
                    <div className="group">
                      <button
                        type="button"
                        title={`Name is locked — remove {{${editingSnippet.key}}} from these templates: ${templatesReferencingEditingSnippet.map((t) => `${t.name} (${t.slug})`).join("; ")}.`}
                        className="flex w-full cursor-help items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-left font-mono text-sm text-gray-600 transition-colors hover:border-amber-400/80 hover:bg-amber-50/50 focus:outline-none focus:ring-2 focus:ring-amber-400/35 active:bg-amber-50/70 dark:border-slate-600 dark:bg-slate-800/80 dark:text-gray-400 dark:hover:border-amber-500/55 dark:hover:bg-amber-950/25 dark:focus:ring-amber-500/35 dark:active:bg-amber-950/35"
                        onClick={() =>
                          setLockedSnippetHintOpen((open) => !open)
                        }
                        aria-expanded={lockedSnippetHintOpen}
                        aria-controls="snippet-locked-by-templates"
                        aria-label={`Snippet name ${editingSnippet.key} is locked; used in ${templatesReferencingEditingSnippet.length} template(s). Hover for a summary or click for details.`}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {editingSnippet.key}
                        </span>
                        <svg
                          className="h-4 w-4 shrink-0 text-gray-400 transition-colors group-hover:text-amber-600 dark:text-gray-500 dark:group-hover:text-amber-400"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                          aria-hidden
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                          />
                        </svg>
                      </button>
                      {lockedSnippetHintOpen && (
                        <div
                          id="snippet-locked-by-templates"
                          className="mt-2 max-h-48 overflow-y-auto rounded-md border border-amber-200/90 bg-amber-50/90 px-3 py-2.5 text-xs shadow-sm dark:border-amber-800/60 dark:bg-amber-950/40"
                        >
                          <p className="font-medium text-amber-950 dark:text-amber-100">
                            Name is locked — remove{" "}
                            <code className="rounded bg-white/80 px-1 font-mono text-[11px] dark:bg-amber-900/80">
                              {`{{${editingSnippet.key}}}`}
                            </code>{" "}
                            from these templates to rename:
                          </p>
                          <ul className="mt-2 space-y-1 text-amber-900/90 dark:text-amber-100/90">
                            {templatesReferencingEditingSnippet.map((t) => (
                              <li key={t.id}>
                                <span className="font-medium">{t.name}</span>
                                <span className="opacity-80"> ({t.slug})</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <input
                    name="key"
                    type="text"
                    required
                    value={draftEditSnippetKey}
                    onChange={(e) =>
                      setDraftEditSnippetKey(
                        normalizeEmailSnippetKeyInput(e.target.value),
                      )
                    }
                    placeholder="e.g. default_signature or signOff"
                    className={inputClass}
                  />
                )}
              </>
            ) : (
              <input
                name="key"
                type="text"
                required
                value={draftSnippetKey}
                onChange={(e) =>
                  setDraftSnippetKey(
                    normalizeEmailSnippetKeyInput(e.target.value),
                  )
                }
                placeholder="e.g. default_signature or signOff"
                className={inputClass}
              />
            )}
            <p className={helperClass}>
              Use in templates as{" "}
              <code className="rounded bg-gray-100 px-1 text-xs dark:bg-slate-700">
                {"{{name}}"}
              </code>
              . Avoid{" "}
              <code className="rounded bg-gray-100 px-1 text-xs dark:bg-slate-700">
                quoteNumber
              </code>
              ,{" "}
              <code className="rounded bg-gray-100 px-1 text-xs dark:bg-slate-700">
                customerName
              </code>
              , etc., unless you want the live quote to override the snippet.
            </p>
            {SNIPPET_CONTEXT_COLLISION_KEYS.has(snippetKeyForCollisionHint) && (
              <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                This name matches a quote field; the live quote value will
                override this snippet when both exist.
              </p>
            )}
          </div>
          <div>
            <label className={labelClass}>Content</label>
            <textarea
              name="value"
              rows={5}
              defaultValue={editingSnippet?.value ?? ""}
              className={inputClass}
            />
          </div>
          <div className="flex justify-end gap-3 border-t border-gray-200 pt-4 dark:border-gray-600">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setSnippetModalOpen(false);
                setEditingSnippet(null);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={fetcherIsBusy}>
              {saveProgressLabel(
                editingSnippet ? "Save Changes" : "Add Snippet",
              )}
            </Button>
          </div>
        </fetcher.Form>
      </Modal>

      {/* ── Template Create/Edit Modal ── */}
      <Modal
        isOpen={templateModalOpen}
        onClose={() => {
          setTemplateModalOpen(false);
          setEditingTemplate(null);
        }}
        title={editingTemplate ? "Edit Template" : "Create Template"}
        size="lg"
      >
        {templateModalOpen && errorBanner && (
          <div className="mb-4">{errorBanner}</div>
        )}
        {templateModalOpen && templateTestFeedback && (
          <div
            className={
              templateTestFeedback.kind === "ok"
                ? "mb-4 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800 dark:border-green-900/50 dark:bg-green-950/40 dark:text-green-200"
                : "mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200"
            }
          >
            {templateTestFeedback.text}
          </div>
        )}
        <fetcher.Form
          ref={templateFormRef}
          id="admin-email-template-form"
          method="post"
          action={ADMIN_EMAIL_ACTION}
          key={`tpl-${editingTemplate?.id ?? "new"}-${templateLayoutSlug}`}
          className="space-y-4"
        >
          <input
            type="hidden"
            name="intent"
            value={editingTemplate ? "updateTemplate" : "createTemplate"}
          />
          {editingTemplate && (
            <input type="hidden" name="id" value={editingTemplate.id} />
          )}

          <div className="grid gap-4">
            {editingTemplate && (
              <div>
                <label className={labelClass}>System ID</label>
                <div className="rounded-lg bg-gray-50 px-3 py-2 font-mono text-sm text-gray-500 dark:bg-slate-800 dark:text-gray-400">
                  {editingTemplate.slug}
                </div>
              </div>
            )}
            <div>
              <label className={labelClass}>Template Name</label>
              <input
                name="name"
                required
                pattern="^[a-zA-Z0-9\s\-]+$"
                title="Letters, numbers, spaces, and hyphens only"
                defaultValue={editingTemplate?.name ?? ""}
                placeholder="e.g. Quote Send Email"
                className={inputClass}
              />
              {!editingTemplate && (
                <p className={helperClass}>
                  Letters, numbers, spaces, and hyphens only
                </p>
              )}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={labelClass}>Layout</label>
              <select
                name="layoutSlug"
                value={templateLayoutSlug}
                className={inputClass}
                onChange={(e) => {
                  const next = e.target.value;
                  if (!isRegisteredEmailLayoutSlug(next)) {
                    return;
                  }
                  if (next === templateLayoutSlug) {
                    return;
                  }
                  if (
                    !window.confirm(
                      "Switch layout? This will discard the current body copy and load defaults for the new layout.",
                    )
                  ) {
                    return;
                  }
                  setTemplateLayoutSlug(next);
                }}
              >
                {templateLayoutOptions.map((layout) => (
                  <option key={layout} value={layout}>
                    {EMAIL_LAYOUT_LABELS[layout] ?? layout}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Sender Identity</label>
              <select
                name="emailIdentityId"
                required
                defaultValue={editingTemplate?.emailIdentityId ?? ""}
                className={inputClass}
              >
                <option value="">Select identity...</option>
                {activeIdentities.map((identity: EmailIdentity) => (
                  <option key={identity.id} value={identity.id}>
                    {identity.fromDisplayName
                      ? `${identity.fromDisplayName} <${identity.fromEmail}>`
                      : identity.fromEmail}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className={labelClass}>Context</label>
            <select
              name="contextKey"
              defaultValue={editingTemplate?.contextKey ?? ""}
              className={inputClass}
            >
              <option value="">None</option>
              {EMAIL_CONTEXTS.map((context) => (
                <option key={context.key} value={context.key}>
                  {context.label} ({context.key})
                </option>
              ))}
            </select>
            <p className={helperClass}>
              Binds this template to an application event. Only one template per
              context.
            </p>
          </div>

          <div>
            <label className={labelClass}>Required attachments</label>
            <details className="relative group">
              <summary
                className={`${inputClass} cursor-pointer list-none flex items-center justify-between gap-2 marker:content-none [&::-webkit-details-marker]:hidden`}
              >
                <span className="truncate text-left">
                  {editingTemplate
                    ? (editingTemplate.requiredAttachmentDocumentKinds
                        ?.length ?? 0) > 0
                      ? (editingTemplate.requiredAttachmentDocumentKinds ?? [])
                          .map((k) => ATTACHMENT_DOCUMENT_KIND_LABELS[k] ?? k)
                          .join(", ")
                      : "None (optional only)"
                    : templateLayoutSlug === "styled-quote"
                      ? "Quote PDF"
                      : "None (optional only)"}
                </span>
                <svg
                  className="h-4 w-4 shrink-0 text-gray-400"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M19 9l-7 7-7-7"
                  />
                </svg>
              </summary>
              <div className="absolute z-20 mt-1 w-full min-w-0 max-h-48 overflow-y-auto rounded-md border border-gray-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-800">
                {attachmentDocumentKindEnum.enumValues.map((kind) => (
                  <label
                    key={kind}
                    className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm hover:bg-gray-50 dark:hover:bg-slate-700"
                  >
                    <input
                      type="checkbox"
                      name="requiredAttachmentDocumentKind"
                      value={kind}
                      defaultChecked={
                        editingTemplate
                          ? (
                              editingTemplate.requiredAttachmentDocumentKinds ??
                              []
                            ).includes(kind)
                          : templateLayoutSlug === "styled-quote" &&
                            kind === "quote"
                      }
                      className="h-4 w-4 rounded border-gray-300 text-[#840606] focus:ring-[#840606] dark:border-slate-600"
                    />
                    <span className="text-gray-800 dark:text-gray-200">
                      {ATTACHMENT_DOCUMENT_KIND_LABELS[kind]}
                    </span>
                  </label>
                ))}
              </div>
            </details>
          </div>

          <div>
            <label className={labelClass}>Subject Template</label>
            <input
              name="subjectTemplate"
              required
              defaultValue={editingTemplate?.subjectTemplate ?? ""}
              placeholder="Your Quote {{quoteNumber}} from Subtract Manufacturing"
              className={inputClass}
            />
          </div>

          <div>
            <label className={labelClass}>To Template</label>
            <p className={helperClass}>
              Merge-token string for the primary recipient (e.g.{" "}
              <code className="text-xs">{"{{customerEmail}}"}</code> or{" "}
              <code className="text-xs">{"{{submissionEmail}}"}</code>).
            </p>
            <input
              name="toTemplate"
              required
              defaultValue={
                editingTemplate?.toTemplate ?? "{{customerEmail}}"
              }
              placeholder="{{customerEmail}}"
              className={inputClass}
            />
          </div>

          {templateSlotInitial
            ? templateLayoutDefinition.slots.map((slot) => {
                const initial = templateSlotInitial[slot.id];
                const slotErr = fetcher.data?.slotErrors?.[slot.id];
                return (
                  <div key={slot.id}>
                    <label className={labelClass}>{slot.adminLabel}</label>
                    {slot.adminHelpText ? (
                      <p className={helperClass}>{slot.adminHelpText}</p>
                    ) : null}
                    {slot.type === "button" ? (
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div>
                          <span className="mb-1 block text-xs text-gray-500 dark:text-gray-400">
                            Label
                          </span>
                          <input
                            name={`slot.${slot.id}.buttonLabel`}
                            defaultValue={
                              initial &&
                              typeof initial === "object" &&
                              initial !== null &&
                              "buttonLabel" in initial
                                ? String(
                                    (initial as { buttonLabel?: unknown })
                                      .buttonLabel ?? "",
                                  )
                                : ""
                            }
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <span className="mb-1 block text-xs text-gray-500 dark:text-gray-400">
                            Link
                          </span>
                          <input
                            name={`slot.${slot.id}.link`}
                            defaultValue={
                              initial &&
                              typeof initial === "object" &&
                              initial !== null &&
                              "link" in initial
                                ? String(
                                    (initial as { link?: unknown }).link ?? "",
                                  )
                                : ""
                            }
                            className={inputClass}
                          />
                        </div>
                      </div>
                    ) : (
                      <textarea
                        name={`slot.${slot.id}`}
                        rows={slot.type === "markdown" ? 6 : 3}
                        defaultValue={
                          typeof initial === "string" ? initial : ""
                        }
                        className={inputClass}
                      />
                    )}
                    {slotErr ? (
                      <p className="mt-1 text-sm text-red-600 dark:text-red-400">
                        {slotErr}
                      </p>
                    ) : null}
                  </div>
                );
              })
            : null}

          <div className="flex flex-wrap justify-end gap-3 border-t border-gray-200 pt-4 dark:border-gray-600">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setTemplateModalOpen(false);
                setEditingTemplate(null);
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={fetcherIsBusy || testTemplateBusy}
              onClick={() => {
                const el =
                  templateFormRef.current ??
                  (typeof document !== "undefined"
                    ? (document.getElementById(
                        "admin-email-template-form",
                      ) as HTMLFormElement | null)
                    : null);
                if (!el) {
                  return;
                }
                const fd = new FormData(el);
                fd.set("intent", "testTemplateDraft");
                templateTestAwaitingResult.current = true;
                testTemplateFetcher.submit(fd, {
                  method: "post",
                  action: ADMIN_EMAIL_ACTION,
                });
              }}
            >
              {testTemplateBusy ? "Sending…" : "Test template"}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={fetcherIsBusy || testTemplateBusy}
            >
              {saveProgressLabel(
                editingTemplate ? "Save Changes" : "Create Template",
              )}
            </Button>
          </div>
        </fetcher.Form>
      </Modal>

      <EmailMergeTokensReferenceModal
        isOpen={mergeTokensReferenceOpen}
        onClose={() => setMergeTokensReferenceOpen(false)}
      />
    </div>
  );
}
