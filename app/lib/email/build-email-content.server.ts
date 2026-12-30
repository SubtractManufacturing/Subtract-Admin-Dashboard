import {
  validateInterpolatedButtonLinksInCopy,
  type ButtonValue,
} from "~/emails/layout-definition";
import {
  coerceLegacyEmailLayoutSlug,
  getLayoutDefinition,
  parseBodyCopyForLayout,
  type PropsBySlug,
  type TemplateSlug,
} from "~/emails/registry";
import {
  interpolateLayoutCopy,
  interpolateTemplateString,
  renderEmailTemplate,
} from "~/emails/render.server";
import {
  getEmailMergeFieldsMap,
  resolveEmailTemplateForContext,
} from "~/lib/email/templates.server";
import {
  expandSnippets,
  markMergeValues,
  toSubjectLine,
} from "~/lib/email/merge-values.server";
import { sanitizeEmailHtml } from "~/lib/email/sanitize.server";
import { wrapSimpleMarkdownPlainTextAsHtml } from "~/lib/email/simple-markdown-plain-html.server";
import { getEmailSendHandler } from "~/lib/email/email-send-context-registry.server";
import {
  getEmailContextMeta,
  type EmailContextKey,
} from "~/lib/email/email-context-registry";
import { extractPlaceholderKeys, validateMergeTokens } from "~/lib/email/resolve";
import { resolveActorMergeTokens } from "~/lib/email/resolve/actor-merge.server";
import { resolveToAddressFromTemplate } from "~/lib/email/resolve-to-address.server";
import type { EmailEnqueueAuth } from "~/lib/email/handlers/quote-send-email.server";
import { getEnv } from "~/lib/env.server";

export type BuildEmailContentResult =
  | {
      ok: true;
      subjectResolved: string;
      htmlBody: string;
      textBody: string;
      fromEmail: string;
      fromDisplayName: string | null;
      replyToEmail: string | null;
      toAddress: string;
    }
  | { ok: false; status: number; error: string };

function fail(status: number, error: string): BuildEmailContentResult {
  return { ok: false, status, error };
}

function isButtonCopy(value: unknown): value is ButtonValue {
  return (
    !!value &&
    typeof value === "object" &&
    "buttonLabel" in value &&
    "link" in value
  );
}

export function collectBodyCopyStrings(copy: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const value of Object.values(copy)) {
    if (typeof value === "string") {
      out.push(value);
    } else if (isButtonCopy(value)) {
      out.push(value.buttonLabel, value.link);
    }
  }
  return out;
}

function mapCopyStrings(
  copy: Record<string, unknown>,
  map: (text: string) => string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(copy).map(([slotId, value]) => {
      if (typeof value === "string") return [slotId, map(value)];
      if (isButtonCopy(value)) {
        return [
          slotId,
          { buttonLabel: map(value.buttonLabel), link: map(value.link) },
        ];
      }
      return [slotId, value];
    }),
  );
}

function getPublicAssetUrl(path: string): string {
  const appUrl = getEnv("PUBLIC_APP_URL")?.trim();
  if (!appUrl) {
    throw new Error("PUBLIC_APP_URL must be configured to render email assets");
  }
  return `${appUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export function buildEmailLayoutProps(
  layoutSlug: TemplateSlug,
  copy: unknown,
): PropsBySlug[TemplateSlug] {
  const canonical = coerceLegacyEmailLayoutSlug(layoutSlug) as TemplateSlug;
  if (canonical === "styled-quote") {
    return {
      logoUrl: getPublicAssetUrl("/subtract-logo.png"),
      copy: copy as PropsBySlug["styled-quote"]["copy"],
    };
  }
  if (canonical === "branded-markdown") {
    return {
      logoUrl: getPublicAssetUrl("/subtract-logo.png"),
      copy: copy as PropsBySlug["branded-markdown"]["copy"],
    };
  }
  if (canonical === "example-kitchen-sink") {
    return {
      copy: copy as PropsBySlug["example-kitchen-sink"]["copy"],
    };
  }
  if (canonical === "simple-markdown") {
    return {
      copy: copy as PropsBySlug["simple-markdown"]["copy"],
    };
  }
  const _exhaustive: never = canonical;
  return _exhaustive;
}

/**
 * Builds the resolved subject, sanitized HTML body, and plain-text body for
 * an outbound email. Used by both the enqueue path and the preview endpoint.
 *
 * `bodyCopyOverrides` is a flat map of slot id → string value. Only slots
 * whose definition has `allowPerSendEdit: true` (and are not button type) will
 * be applied; all others are silently ignored.
 */
export async function buildEmailContent({
  auth,
  contextKey,
  entityId,
  subject: subjectRaw,
  bodyCopyOverrides = {},
}: {
  auth: EmailEnqueueAuth;
  contextKey: EmailContextKey;
  entityId: string;
  subject: string;
  bodyCopyOverrides?: Record<string, string>;
}): Promise<BuildEmailContentResult> {
  let handler;
  try {
    handler = getEmailSendHandler(contextKey);
  } catch {
    return fail(500, "Email send is not configured for this context");
  }

  if (handler.prepareEmailContent) {
    try {
      await handler.prepareEmailContent(auth, entityId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return fail(400, msg);
    }
  }

  const [templateData, mergeFields, mergeProps] = await Promise.all([
    resolveEmailTemplateForContext(contextKey),
    getEmailMergeFieldsMap(),
    handler.buildMergeProps(entityId),
  ]);

  if (!templateData) {
    const label = getEmailContextMeta(contextKey).label;
    return fail(
      400,
      `${label} is not configured. In Admin → Email, assign a template to this context.`,
    );
  }

  const fromEmail = templateData.identity.fromEmail;
  if (!fromEmail) {
    return fail(400, "Email sending is not configured (no identity found)");
  }

  const actorTokens = resolveActorMergeTokens(auth);
  const values: Record<string, string> = { ...mergeProps, ...actorTokens };
  const stringProps: Record<string, string> = { ...mergeFields, ...values };

  const layoutSlug = templateData.layoutSlug;
  const bodyParse = parseBodyCopyForLayout(
    layoutSlug,
    templateData.template.bodyCopy ?? {},
  );
  if (!bodyParse.ok) {
    const detail = Object.entries(bodyParse.errors)
      .map(([k, v]) => `${k}: ${v}`)
      .join("; ");
    return fail(
      400,
      `Email template body is invalid. Fix it in Admin → Email. ${detail}`,
    );
  }

  // Apply per-send overrides — only for slots flagged allowPerSendEdit
  const definition = getLayoutDefinition(layoutSlug);
  const mergedCopy = { ...(bodyParse.data as Record<string, unknown>) };
  for (const [slotId, value] of Object.entries(bodyCopyOverrides)) {
    const slot = definition.slots.find((s) => s.id === slotId);
    if (slot?.allowPerSendEdit && slot.type !== "button") {
      mergedCopy[slotId] = value;
    }
  }

  const subject =
    subjectRaw?.trim() || templateData.template.subjectTemplate?.trim() || "";

  const toResolved = resolveToAddressFromTemplate(
    templateData.template.toTemplate ?? "{{customerEmail}}",
    stringProps,
  );
  if (!toResolved.ok) {
    return fail(400, toResolved.error);
  }

  const tokenValidationError = validateMergeTokens(
    [subject, ...collectBodyCopyStrings(mergedCopy)],
    stringProps,
  );
  if (tokenValidationError) {
    return fail(400, tokenValidationError);
  }

  // A value wins over a snippet of the same name.
  const snippets = Object.fromEntries(
    Object.entries(mergeFields).filter(([key]) => !Object.hasOwn(values, key)),
  );
  const subjectTemplate = expandSnippets(subject, snippets);
  const copyTemplate = mapCopyStrings(mergedCopy, (text) =>
    expandSnippets(text, snippets),
  );
  const unresolvedSnippets = [
    ...extractPlaceholderKeys([
      subjectTemplate,
      ...collectBodyCopyStrings(copyTemplate),
    ]),
  ].filter((key) => Object.hasOwn(snippets, key));
  if (unresolvedSnippets.length > 0) {
    return fail(
      400,
      `Email contains unresolved placeholders: ${unresolvedSnippets
        .map((key) => `{{${key}}}`)
        .join(", ")}`,
    );
  }

  const { markers, fillHtml, fillText } = markMergeValues(values);
  // Our own payment link has to stay a working link wherever the template puts it.
  if (values.paymentLinkUrl) markers.paymentLinkUrl = values.paymentLinkUrl;

  const interpolatedCopy = interpolateLayoutCopy(copyTemplate, markers);
  for (const [slotId, slot] of Object.entries(copyTemplate)) {
    // Links are checked and used as they are; React escapes the attribute.
    if (isButtonCopy(slot)) {
      interpolatedCopy[slotId] = {
        ...(interpolatedCopy[slotId] as ButtonValue),
        link: interpolateTemplateString(slot.link, values),
      };
    }
  }

  const linkPolicyError = validateInterpolatedButtonLinksInCopy(
    definition,
    interpolatedCopy,
  );
  if (linkPolicyError) {
    return fail(400, linkPolicyError);
  }

  const props = buildEmailLayoutProps(layoutSlug, interpolatedCopy);

  const rendered = await renderEmailTemplate(layoutSlug, props);
  const textBody = fillText(rendered.text);
  const canonicalLayout = coerceLegacyEmailLayoutSlug(layoutSlug) as TemplateSlug;
  const rawHtml =
    canonicalLayout === "simple-markdown"
      ? wrapSimpleMarkdownPlainTextAsHtml(textBody)
      : fillHtml(rendered.html);

  const subjectResolved = toSubjectLine(
    interpolateTemplateString(subjectTemplate, values),
  );

  return {
    ok: true,
    subjectResolved,
    htmlBody: sanitizeEmailHtml(rawHtml),
    textBody,
    fromEmail,
    fromDisplayName: templateData.identity.fromDisplayName ?? null,
    replyToEmail: templateData.identity.replyToEmail ?? null,
    toAddress: toResolved.address,
  };
}
