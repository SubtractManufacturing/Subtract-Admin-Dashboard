import type { SentEmail } from "~/lib/db/schema";
import type { EmailContextKey } from "~/lib/email/email-context-registry";
import type { EmailEnqueueAuth } from "~/lib/email/handlers/quote-send-email.server";
import { quoteSendEmailHandler } from "~/lib/email/handlers/quote-send-email.server";
import { orderConfirmationEmailHandler } from "~/lib/email/handlers/order-confirmation-email.server";
import {
  quoteAutoCreatedEmailHandler,
  quoteManualCreatedEmailHandler,
} from "~/lib/email/handlers/quote-received-email.server";

/**
 * Per–email-context server behavior: validation, merge props, attachments, side effects.
 * Registered in EMAIL_SEND_CONTEXT_HANDLERS — must have one entry per EmailContextKey.
 */
export interface EmailSendContextHandler {
  assertCanSend(auth: EmailEnqueueAuth, entityId: string): Promise<void>;
  /** Primary To: address for the envelope */
  getRecipientEmail(auth: EmailEnqueueAuth, entityId: string): Promise<string>;
  buildMergeProps(entityId: string): Promise<Record<string, string>>;
  verifyAttachmentIds(
    auth: EmailEnqueueAuth,
    entityId: string,
    attachmentIds: string[],
  ): Promise<void>;
  /**
   * Run before merge props are loaded so DB-backed tokens exist (e.g. Stripe
   * payment link on quotes). Used by preview and enqueue via buildEmailContent.
   */
  prepareEmailContent?(
    auth: EmailEnqueueAuth,
    entityId: string,
  ): Promise<void>;
  beforeEnqueue?(entityId: string, auth: EmailEnqueueAuth): Promise<void>;
  /**
   * After the outbound is persisted with pending_approval and attachments.
   * Used to advance domain state (e.g. quote to Sent) without waiting for actual delivery.
   */
  afterPendingApprovalQueued?(
    row: SentEmail,
    auth: EmailEnqueueAuth,
  ): Promise<void>;
  /**
   * Once the provider has the message, while the row still says "sending": state
   * that must change before the email counts as sent (a quote's prices stay locked).
   */
  afterAccepted?(row: SentEmail): Promise<void>;
  afterSent(row: SentEmail): Promise<void>;
}

export const EMAIL_SEND_CONTEXT_HANDLERS = {
  quote_send: quoteSendEmailHandler,
  order_confirmation: orderConfirmationEmailHandler,
  quote_auto_created: quoteAutoCreatedEmailHandler,
  quote_manual_created: quoteManualCreatedEmailHandler,
} as const satisfies Record<EmailContextKey, EmailSendContextHandler>;

export function getEmailSendHandler(
  key: EmailContextKey,
): EmailSendContextHandler {
  const h = EMAIL_SEND_CONTEXT_HANDLERS[key];
  if (!h) {
    throw new Error(`No email send handler for context ${key}`);
  }
  return h;
}
