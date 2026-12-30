import { and, eq } from "drizzle-orm";
import { renderEmailTemplate } from "~/emails/render.server";
import { db } from "~/lib/db";
import { emailIdentities } from "~/lib/db/schema";
import { normalizeEmail } from "~/lib/email-normalize";
import { hasPostmarkToken, sendPostmarkTransactionalEmail } from "~/lib/email/postmark.server";
import { sanitizeEmailHtml } from "~/lib/email/sanitize.server";
import { getEmailSettings } from "~/lib/email/templates.server";
import { getEnv } from "~/lib/env.server";
import { isOutboundEmailEnabled } from "~/lib/featureFlags";
import { devMailbox, sendToDevMailbox } from "./dev-mailbox.server";
import { portalOrigin } from "./origin.server";

/** A configuration problem whose message is safe to show to staff. */
export class PortalEmailError extends Error {}

/** Show a business name literally inside an email's Markdown body. */
export function escapeMarkdown(value: string) {
  // Markdown only escapes ASCII punctuation. Before anything else, such as a
  // curly apostrophe, the backslash itself would show.
  return value.replace(/\s+/g, " ").replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

/** The 600px-wide PNG shows at a third of its size, so it stays sharp. */
const LOGO_WIDTH = 200;

/**
 * The local inbox loads the logo from the local portal, because PUBLIC_APP_URL
 * may be a deployed site that does not have this checkout's image.
 */
function logoUrl(mailbox: string | null) {
  const app = mailbox ? portalOrigin() : (getEnv("PUBLIC_APP_URL")?.trim() ?? "");
  if (!URL.canParse(app)) throw new PortalEmailError("PUBLIC_APP_URL must be a valid URL.");
  return new URL("/subtract-manufacturing-logo-horizontal.png", app).href;
}

async function portalSender(to: string) {
  if (!hasPostmarkToken()) {
    throw new PortalEmailError("POSTMARK_SERVER_TOKEN is not configured.");
  }
  if (!(await isOutboundEmailEnabled())) {
    throw new PortalEmailError("Email sending is turned off.");
  }
  // Whoever receives a sign-in link can act as its recipient. Never redirect one.
  const { recipientOverride } = await getEmailSettings();
  if (recipientOverride && normalizeEmail(recipientOverride) !== normalizeEmail(to)) {
    throw new PortalEmailError(
      "The recipient override is on. Portal links can only go to the person they are for.",
    );
  }
  const [identity] = await db
    .select()
    .from(emailIdentities)
    .where(and(eq(emailIdentities.isDefault, true), eq(emailIdentities.isArchived, false)))
    .limit(1);
  if (!identity) {
    throw new PortalEmailError("Choose a default sender identity under Admin → Email.");
  }
  return identity;
}

/** Throws a {@link PortalEmailError} if portal email cannot be sent to this person. */
export async function assertPortalEmailReady(to: string) {
  const mailbox = devMailbox();
  logoUrl(mailbox);
  if (!mailbox) await portalSender(to);
}

/**
 * Sends one message containing a private portal link.
 *
 * It goes straight to Postmark: `sent_emails` rows, the approval queue and the
 * global BCC would all show the link to other people. Never log the arguments.
 */
export async function sendPortalEmail(message: {
  to: string;
  subject: string;
  /** Markdown. Pass names through {@link escapeMarkdown}. */
  body: string;
}) {
  const mailbox = devMailbox();
  const { html, text } = await renderEmailTemplate("branded-markdown", {
    logoUrl: logoUrl(mailbox),
    logoWidth: LOGO_WIDTH,
    copy: { body: message.body },
  });
  const subject = message.subject.replace(/\s+/g, " ");
  const htmlBody = sanitizeEmailHtml(html);
  if (mailbox) {
    return sendToDevMailbox(mailbox, { to: message.to, subject, html: htmlBody, text });
  }
  const identity = await portalSender(message.to);
  await sendPostmarkTransactionalEmail({
    fromEmail: identity.fromEmail,
    fromDisplayName: identity.fromDisplayName,
    replyTo: identity.replyToEmail,
    toAddresses: [message.to],
    subject,
    htmlBody,
    textBody: text,
    disableLinkTracking: true,
  });
}
