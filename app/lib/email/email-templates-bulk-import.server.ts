import { and, eq, inArray } from "drizzle-orm";
import { db } from "~/lib/db";
import {
  attachmentDocumentKindEnum,
  emailIdentities,
  emailTemplates,
  type AttachmentDocumentKind,
} from "~/lib/db/schema";
import { isUniqueViolation } from "~/lib/db/unique-violation";
import {
  EMAIL_CONTEXT,
  isEmailContextKey,
  type EmailContextKey,
} from "~/lib/email/email-context-registry";
import {
  coerceLegacyEmailLayoutSlug,
  isRegisteredEmailLayoutSlug,
  isSelectableEmailLayoutSlug,
  parseBodyCopyForLayout,
  type TemplateSlug,
} from "~/emails/registry";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type EmailTemplatesImportPayload = {
  schemaVersion?: number;
  exportedAt?: string;
  templates: unknown;
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export type ImportEmailTemplatesResult =
  | { ok: true; importedCount: number }
  | { ok: false; error: string; status?: number };

/**
 * Validates and applies bulk template import (upsert by slug).
 */
export async function importEmailTemplatesFromPayload(
  payload: EmailTemplatesImportPayload,
  opts: {
    updatedBy: string;
    exampleEmailLayoutsEnabled: boolean;
  },
): Promise<ImportEmailTemplatesResult> {
  const version = payload.schemaVersion ?? 1;
  if (version !== 1) {
    return {
      ok: false,
      error: `Unsupported schemaVersion (expected 1, got ${String(version)}).`,
    };
  }

  if (!Array.isArray(payload.templates)) {
    return { ok: false, error: "Import file must include a templates array." };
  }

  const rows = payload.templates;
  if (rows.length === 0) {
    return { ok: true, importedCount: 0 };
  }

  const seenSlugs = new Set<string>();
  type ParsedRow = {
    slug: string;
    name: string;
    layoutSlug: string;
    contextKey: EmailContextKey | null;
    subjectTemplate: string;
    toTemplate: string;
    toTemplateProvided: boolean;
    bodyCopy: Record<string, unknown>;
    emailIdentityId: number;
    requiredAttachmentDocumentKinds: AttachmentDocumentKind[];
  };
  const parsed: ParsedRow[] = [];

  const [identityRows, allTemplateRows] = await Promise.all([
    db
      .select()
      .from(emailIdentities)
      .where(eq(emailIdentities.isArchived, false)),
    db
      .select({
        id: emailTemplates.id,
        slug: emailTemplates.slug,
        layoutSlug: emailTemplates.layoutSlug,
        contextKey: emailTemplates.contextKey,
        toTemplate: emailTemplates.toTemplate,
        isArchived: emailTemplates.isArchived,
      })
      .from(emailTemplates),
  ]);

  const identityByEmail = new Map(
    identityRows.map((i) => [i.fromEmail.trim().toLowerCase(), i]),
  );
  /** Includes archived rows — slug is globally unique, so INSERT would fail if we ignored archived. */
  const rowBySlug = new Map(
    allTemplateRows.map((r) => [r.slug.trim().toLowerCase(), r]),
  );
  const activeRows = allTemplateRows.filter((r) => !r.isArchived);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isPlainObject(row)) {
      return {
        ok: false,
        error: `Invalid template at index ${i}: expected an object.`,
      };
    }

    const slugRaw = row.slug;
    const nameRaw = row.name;
    const layoutSlugRaw = row.layoutSlug;
    const subjectRaw = row.subjectTemplate;
    const toTemplateRaw = row.toTemplate;
    const fromEmailRaw = row.fromEmail;
    const bodyCopyRaw = row.bodyCopy;
    const contextRaw = row.contextKey;

    if (typeof slugRaw !== "string" || typeof nameRaw !== "string") {
      return {
        ok: false,
        error: `Template at index ${i}: slug and name must be strings.`,
      };
    }

    const slug = slugRaw.trim().toLowerCase();
    if (!slug || !SLUG_RE.test(slug)) {
      return {
        ok: false,
        error: `Template "${slugRaw.trim() || "(empty)"}": invalid slug (use lowercase letters, numbers, and hyphens).`,
      };
    }

    if (seenSlugs.has(slug)) {
      return {
        ok: false,
        error: `Duplicate slug in import file: "${slug}".`,
      };
    }
    seenSlugs.add(slug);

    const name = nameRaw.trim();
    const subjectTemplate =
      typeof subjectRaw === "string" ? subjectRaw.trim() : "";
    const toTemplateProvided =
      typeof toTemplateRaw === "string" && toTemplateRaw.trim().length > 0;
    const toTemplate = toTemplateProvided
      ? toTemplateRaw.trim()
      : "{{customerEmail}}";
    if (!name || !subjectTemplate || !toTemplate) {
      return {
        ok: false,
        error: `Template "${slug}": name, subjectTemplate, and toTemplate are required.`,
      };
    }

    if (typeof layoutSlugRaw !== "string" || !layoutSlugRaw.trim()) {
      return {
        ok: false,
        error: `Template "${slug}": layoutSlug is required.`,
      };
    }
    const layoutSlug = coerceLegacyEmailLayoutSlug(
      layoutSlugRaw.trim(),
    ) as TemplateSlug;

    let contextKey: EmailContextKey | null = null;
    if (contextRaw !== undefined && contextRaw !== null) {
      if (typeof contextRaw !== "string") {
        return {
          ok: false,
          error: `Template "${slug}": contextKey must be a string or null.`,
        };
      }
      const trimmedCk = contextRaw.trim();
      if (trimmedCk) {
        if (!isEmailContextKey(trimmedCk)) {
          return {
            ok: false,
            error: `Template "${slug}": invalid context key.`,
          };
        }
        contextKey = trimmedCk;
      }
    }

    if (!isRegisteredEmailLayoutSlug(layoutSlug)) {
      return {
        ok: false,
        error: `Template "${slug}": unknown layout "${layoutSlug}".`,
      };
    }

    const existingRow = rowBySlug.get(slug);
    if (
      !isSelectableEmailLayoutSlug(
        layoutSlug,
        opts.exampleEmailLayoutsEnabled,
      ) &&
      (!existingRow ||
        coerceLegacyEmailLayoutSlug(existingRow.layoutSlug) !== layoutSlug)
    ) {
      return {
        ok: false,
        error: existingRow
          ? `Template "${slug}": layout "${layoutSlug}" is not available for this template.`
          : `Template "${slug}": layout "${layoutSlug}" is not available.`,
      };
    }

    if (typeof fromEmailRaw !== "string" || !fromEmailRaw.trim()) {
      return {
        ok: false,
        error: `Template "${slug}": fromEmail is required.`,
      };
    }
    const identity = identityByEmail.get(fromEmailRaw.trim().toLowerCase());
    if (!identity) {
      return {
        ok: false,
        error: `Template "${slug}": no active sender identity matches "${fromEmailRaw.trim()}".`,
      };
    }

    if (!isPlainObject(bodyCopyRaw)) {
      return {
        ok: false,
        error: `Template "${slug}": bodyCopy must be an object.`,
      };
    }

    const bodyParsed = parseBodyCopyForLayout(layoutSlug, bodyCopyRaw);
    if (!bodyParsed.ok) {
      const mergedErrors = { ...bodyParsed.errors };
      const message =
        mergedErrors._root ??
        Object.values(mergedErrors)[0] ??
        "Invalid template body fields.";
      return {
        ok: false,
        error: `Template "${slug}": ${message}`,
      };
    }

    const reqKeysRaw = row.requiredAttachmentDocumentKinds;
    let requiredAttachmentDocumentKinds: AttachmentDocumentKind[] = [];
    if (reqKeysRaw !== undefined && reqKeysRaw !== null) {
      if (!Array.isArray(reqKeysRaw)) {
        return {
          ok: false,
          error: `Template "${slug}": requiredAttachmentDocumentKinds must be an array of strings or omitted.`,
        };
      }
      const allowed = new Set<string>(attachmentDocumentKindEnum.enumValues);
      for (const v of reqKeysRaw) {
        if (typeof v !== "string" || !allowed.has(v)) {
          return {
            ok: false,
            error: `Template "${slug}": invalid requiredAttachmentDocumentKinds entry.`,
          };
        }
        const k = v as AttachmentDocumentKind;
        if (!requiredAttachmentDocumentKinds.includes(k)) {
          requiredAttachmentDocumentKinds.push(k);
        }
      }
    } else if (contextKey === EMAIL_CONTEXT.QUOTE_SEND) {
      requiredAttachmentDocumentKinds = ["quote"];
    }

    parsed.push({
      slug,
      name,
      layoutSlug,
      contextKey,
      subjectTemplate,
      toTemplate,
      toTemplateProvided,
      bodyCopy: bodyParsed.data as Record<string, unknown>,
      emailIdentityId: identity.id,
      requiredAttachmentDocumentKinds,
    });
  }

  const plannedContextBySlug = new Map<string, string | null>();
  for (const r of activeRows) {
    const ck = r.contextKey;
    plannedContextBySlug.set(
      r.slug.trim().toLowerCase(),
      ck && isEmailContextKey(ck) ? ck : null,
    );
  }
  for (const p of parsed) {
    plannedContextBySlug.set(p.slug, p.contextKey);
  }

  const contextKeyUsers = new Map<string, string>();
  for (const [s, ck] of plannedContextBySlug) {
    if (ck === null) continue;
    const other = contextKeyUsers.get(ck);
    if (other !== undefined && other !== s) {
      return {
        ok: false,
        error: `Context "${ck}" would be assigned to more than one template ("${other}" and "${s}").`,
      };
    }
    contextKeyUsers.set(ck, s);
  }

  // The unique index on context_key counts archived templates too.
  for (const r of allTemplateRows) {
    const slug = r.slug.trim().toLowerCase();
    if (!r.isArchived || !r.contextKey || seenSlugs.has(slug)) continue;
    const claimant = contextKeyUsers.get(r.contextKey);
    if (claimant !== undefined) {
      return {
        ok: false,
        error: `Template "${claimant}": context conflict. "${r.contextKey}" is still held by the archived template "${slug}". Add "${slug}" to the file without a contextKey to release it.`,
      };
    }
  }

  parsed.sort((a, b) => a.slug.localeCompare(b.slug));

  const releasedIds = parsed.flatMap((p) => {
    const row = rowBySlug.get(p.slug);
    return row?.contextKey && row.contextKey !== p.contextKey ? [row.id] : [];
  });

  try {
    await db.transaction(async (tx) => {
      // Free every context that changes hands first, so the order of the rows
      // below cannot trip the unique index.
      if (releasedIds.length > 0) {
        await tx
          .update(emailTemplates)
          .set({ contextKey: null })
          .where(inArray(emailTemplates.id, releasedIds));
      }
      for (const p of parsed) {
        const row = rowBySlug.get(p.slug);
        if (row && !row.isArchived) {
          await tx
            .update(emailTemplates)
            .set({
              name: p.name,
              layoutSlug: p.layoutSlug,
              contextKey: p.contextKey,
              emailIdentityId: p.emailIdentityId,
              subjectTemplate: p.subjectTemplate,
              ...(p.toTemplateProvided ? { toTemplate: p.toTemplate } : {}),
              bodyCopy: p.bodyCopy,
              requiredAttachmentDocumentKinds: p.requiredAttachmentDocumentKinds,
              updatedAt: new Date(),
              updatedBy: opts.updatedBy,
            })
            .where(
              and(
                eq(emailTemplates.id, row.id),
                eq(emailTemplates.isArchived, false),
              ),
            );
        } else if (row && row.isArchived) {
          await tx
            .update(emailTemplates)
            .set({
              name: p.name,
              layoutSlug: p.layoutSlug,
              contextKey: p.contextKey,
              emailIdentityId: p.emailIdentityId,
              subjectTemplate: p.subjectTemplate,
              ...(p.toTemplateProvided
                ? { toTemplate: p.toTemplate }
                : row.toTemplate
                  ? { toTemplate: row.toTemplate }
                  : { toTemplate: p.toTemplate }),
              bodyCopy: p.bodyCopy,
              requiredAttachmentDocumentKinds: p.requiredAttachmentDocumentKinds,
              isArchived: false,
              updatedAt: new Date(),
              updatedBy: opts.updatedBy,
            })
            .where(eq(emailTemplates.id, row.id));
        } else {
          await tx.insert(emailTemplates).values({
            slug: p.slug,
            name: p.name,
            layoutSlug: p.layoutSlug,
            contextKey: p.contextKey,
            emailIdentityId: p.emailIdentityId,
            subjectTemplate: p.subjectTemplate,
            toTemplate: p.toTemplate,
            bodyCopy: p.bodyCopy,
            requiredAttachmentDocumentKinds: p.requiredAttachmentDocumentKinds,
            updatedBy: opts.updatedBy,
          });
        }
      }
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return {
        ok: false,
        error:
          "Import failed: slug or context key conflict with existing data.",
      };
    }
    throw error;
  }

  return { ok: true, importedCount: parsed.length };
}

export function parseEmailTemplatesImportJson(
  text: string,
):
  | { ok: true; payload: EmailTemplatesImportPayload }
  | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: "File is not valid JSON." };
  }
  if (!isPlainObject(data)) {
    return { ok: false, error: "Import file must be a JSON object." };
  }
  return {
    ok: true,
    payload: data as EmailTemplatesImportPayload,
  };
}
