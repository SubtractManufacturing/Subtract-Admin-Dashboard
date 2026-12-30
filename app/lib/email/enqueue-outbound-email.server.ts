import { and, count, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { db } from "~/lib/db";
import {
  attachments,
  sentEmails,
  sentEmailAttachments,
  type SentEmailEntityType,
  quotes,
} from "~/lib/db/schema";
import { isUniqueViolation } from "~/lib/db/unique-violation";
import { getEmailSettings } from "~/lib/email/templates.server";
import {
  getEmailSendHandler,
  type EmailSendContextHandler,
} from "~/lib/email/email-send-context-registry.server";
import {
  EMAIL_CONTEXT,
  type EmailContextKey,
} from "~/lib/email/email-context-registry";
import { sendEmailJob } from "~/lib/queue/producer.server";
import type { EmailEnqueueAuth } from "~/lib/email/handlers/quote-send-email.server";
import {
  buildEmailContent,
  type BuildEmailContentResult,
} from "~/lib/email/build-email-content.server";
import { ORDER_CONTEXT_BLOCKING_STATUSES } from "~/lib/sent-emails.server";
import { SYSTEM_ACTOR_EMAIL, SYSTEM_ACTOR_ID } from "~/lib/system-actor";

const MAX_EMAIL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const ENTITY_THROTTLE_WINDOW_MS = 60_000;
const GLOBAL_USER_THROTTLE_MS = 5 * 60_000;
const GLOBAL_USER_THROTTLE_MAX = 10;

const ENTITY_TYPES: readonly SentEmailEntityType[] = [
  "quote",
  "order",
  "invoice",
];

function isSentEmailEntityType(x: string): x is SentEmailEntityType {
  return (ENTITY_TYPES as readonly string[]).includes(x);
}

function fail(
  status: number,
  error: string,
): { ok: false; status: number; error: string } {
  return { ok: false, status, error };
}

export type EnqueueOutboundEmailInput = {
  auth: EmailEnqueueAuth;
  contextKey: EmailContextKey;
  entityType: SentEmailEntityType;
  entityId: string;
  subject: string;
  cc: string;
  attachmentIds: string[];
  idempotencyKey: string;
  /** Per-send body overrides: only slots with allowPerSendEdit will be applied */
  bodyCopyOverrides?: Record<string, string>;
};

export type EnqueueOutboundEmailResult =
  | { ok: true; delivery: "queued" | "awaiting_approval" }
  | { ok: false; status: number; error: string };

const IN_FLIGHT_OR_SENT_STATUSES = [
  "queued",
  "sending",
  "sent",
  "pending_approval",
] as const;

const BUSY_MESSAGE = "A send is already in progress. Please wait 60 seconds.";

/** Rolls the message back and carries the answer for the person who pressed Send. */
class EnqueueRefusedError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type EnqueueTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The checks before this transaction can be passed by two requests at once. Taking
 * the lock after the insert means the later one always sees the earlier one's
 * committed row here, and rolls its own back.
 */
async function assertFirstForEntity(
  tx: EnqueueTransaction,
  input: {
    sentEmailId: number;
    source: "user" | "system";
    contextKey: EmailContextKey;
    entityType: SentEmailEntityType;
    entityId: string;
  },
) {
  const { sentEmailId, source, contextKey, entityType, entityId } = input;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`sent-email:${contextKey}:${entityType}:${entityId}`}))`,
  );

  // An order is confirmed once and an automatic message goes out once; anything else
  // may be sent again after the throttle window.
  const isOrder = entityType === "order";
  const isOnce = isOrder || source === "system";
  const [other] = await tx
    .select({ id: sentEmails.id })
    .from(sentEmails)
    .where(
      and(
        ne(sentEmails.id, sentEmailId),
        eq(sentEmails.entityType, entityType),
        eq(sentEmails.entityId, entityId),
        eq(sentEmails.contextKey, contextKey),
        inArray(sentEmails.status, [
          ...(isOrder
            ? ORDER_CONTEXT_BLOCKING_STATUSES
            : IN_FLIGHT_OR_SENT_STATUSES),
        ]),
        isOnce
          ? undefined
          : gte(
              sentEmails.createdAt,
              new Date(Date.now() - ENTITY_THROTTLE_WINDOW_MS),
            ),
      ),
    )
    .limit(1);
  if (!other) return;
  throw isOnce
    ? new EnqueueRefusedError(
        409,
        "This email has already been sent or is in progress.",
      )
    : new EnqueueRefusedError(429, BUSY_MESSAGE);
}

/** Stores the message and, unless it needs approval, its send job: both or neither. */
async function storeAndQueue(input: {
  source: "user" | "system";
  auth: EmailEnqueueAuth;
  handler: EmailSendContextHandler;
  contextKey: EmailContextKey;
  entityType: SentEmailEntityType;
  entityId: string;
  idempotencyKey: string;
  cc: string;
  attachmentIds: string[];
  settings: Awaited<ReturnType<typeof getEmailSettings>>;
  content: Extract<BuildEmailContentResult, { ok: true }>;
  /** The quote total the content was written for, when it offers one. */
  quotedTotal?: string | null;
}): Promise<EnqueueOutboundEmailResult> {
  const {
    source,
    auth,
    handler,
    contextKey,
    entityType,
    entityId,
    idempotencyKey,
    cc,
    attachmentIds,
    settings,
    content,
    quotedTotal,
  } = input;

  const quoteIdForRow =
    entityType === "quote" ? Number.parseInt(entityId, 10) : null;
  if (entityType === "quote" && !Number.isFinite(quoteIdForRow)) {
    return fail(400, "Invalid quote id");
  }

  const message: typeof sentEmails.$inferInsert = {
    quoteId: quoteIdForRow,
    contextKey,
    entityType,
    entityId,
    idempotencyKey,
    fromEmail: content.fromEmail,
    fromDisplayName: content.fromDisplayName,
    subject: content.subjectResolved,
    toAddresses: [content.toAddress],
    ccAddresses: cc ? [cc] : undefined,
    replyTo: content.replyToEmail,
    recipientOverride: settings.recipientOverride || null,
    htmlBody: content.htmlBody,
    textBody: content.textBody,
    source,
    sentByUserId: auth.user.id,
    sentByUserEmail: auth.user.email ?? undefined,
    status: settings.approvalRequired ? "pending_approval" : "queued",
  };

  let sentEmailId: number;
  try {
    sentEmailId = await db.transaction(async (tx) => {
      if (contextKey === EMAIL_CONTEXT.QUOTE_SEND && quoteIdForRow !== null) {
        // From here on the waiting email locks the prices (quoteEmailLockReason).
        const [quote] = await tx
          .select({ total: quotes.total })
          .from(quotes)
          .where(eq(quotes.id, quoteIdForRow))
          .for("update");
        if (quote?.total !== quotedTotal) {
          throw new EnqueueRefusedError(
            409,
            "The quote's prices changed while this email was being prepared. Check the quote and send it again.",
          );
        }
      }
      const [row] = await tx
        .insert(sentEmails)
        .values(message)
        .returning({ id: sentEmails.id });
      if (!row) {
        throw new Error("insert returned no row");
      }
      await assertFirstForEntity(tx, {
        sentEmailId: row.id,
        source,
        contextKey,
        entityType,
        entityId,
      });
      if (attachmentIds.length > 0) {
        await tx.insert(sentEmailAttachments).values(
          attachmentIds.map((aid) => ({
            sentEmailId: row.id,
            attachmentId: aid,
          })),
        );
      }
      if (!settings.approvalRequired) {
        await queueSendJob(row.id, settings.outboundDelayMinutes, tx);
      }
      return row.id;
    });
  } catch (err: unknown) {
    if (err instanceof EnqueueRefusedError) {
      if (source === "system" && err.status === 503) {
        await recordUnqueuedSystemEmail(message);
      }
      return fail(err.status, err.message);
    }
    if (isUniqueViolation(err)) return fail(409, "Duplicate send request");
    throw err;
  }

  if (settings.approvalRequired && handler.afterPendingApprovalQueued) {
    const [fullRow] = await db
      .select()
      .from(sentEmails)
      .where(eq(sentEmails.id, sentEmailId))
      .limit(1);
    if (fullRow) {
      await handler.afterPendingApprovalQueued(fullRow, auth);
    }
  }

  return {
    ok: true,
    delivery: settings.approvalRequired ? "awaiting_approval" : "queued",
  };
}

/**
 * Nobody is watching an automatic send, so one the queue refused is left as failed
 * in the Email list. It keeps the idempotency key: from here on it is up to staff,
 * and a repeated import cannot send it as well.
 */
async function recordUnqueuedSystemEmail(
  message: typeof sentEmails.$inferInsert,
) {
  await db
    .insert(sentEmails)
    .values({
      ...message,
      status: "failed",
      errorMessage: `This automatic email could not be queued, so nothing was sent. Open the ${message.entityType} and send it from there.`,
    })
    // Another run of the same automatic send got through in the meantime.
    .onConflictDoNothing({ target: sentEmails.idempotencyKey });
}

async function queueSendJob(
  sentEmailId: number,
  delayMinutes: number,
  tx: EnqueueTransaction,
) {
  let jobId: string | null;
  try {
    jobId = await sendEmailJob({ sentEmailId }, delayMinutes, tx);
  } catch (error) {
    console.error("[enqueueOutboundEmail] sendEmailJob failed", error);
    jobId = null;
  }
  if (jobId === null) {
    throw new EnqueueRefusedError(
      503,
      "The email could not be queued, so nothing was sent. Please try again in a few minutes.",
    );
  }
}

export async function enqueueOutboundUserEmail(
  input: EnqueueOutboundEmailInput,
): Promise<EnqueueOutboundEmailResult> {
  const {
    auth,
    contextKey,
    entityType,
    entityId,
    subject: subjectRaw,
    cc: ccRaw,
    attachmentIds,
    idempotencyKey,
    bodyCopyOverrides,
  } = input;

  const user = auth.user;

  if (!idempotencyKey || !/^[0-9a-f-]{36}$/i.test(idempotencyKey)) {
    return fail(400, "Missing or invalid idempotency key");
  }

  if (!isSentEmailEntityType(entityType)) {
    return fail(400, "Invalid entity type");
  }

  if (
    contextKey === EMAIL_CONTEXT.QUOTE_SEND &&
    entityType !== "quote"
  ) {
    return fail(400, "quote_send requires entity type quote");
  }

  if (
    contextKey === EMAIL_CONTEXT.ORDER_CONFIRMATION &&
    entityType !== "order"
  ) {
    return fail(400, "order_confirmation requires entity type order");
  }

  if (
    (contextKey === EMAIL_CONTEXT.QUOTE_AUTO_CREATED ||
      contextKey === EMAIL_CONTEXT.QUOTE_MANUAL_CREATED) &&
    entityType !== "quote"
  ) {
    return fail(400, "quote received email requires entity type quote");
  }

  const subject = subjectRaw?.trim() ?? "";
  const cc = ccRaw?.trim() ?? "";
  if (/[\r\n]/.test(subject) || /[\r\n]/.test(cc)) {
    return fail(400, "Invalid subject or header value");
  }

  let handler;
  try {
    handler = getEmailSendHandler(contextKey);
  } catch {
    return fail(500, "Email send is not configured for this context");
  }

  try {
    await handler.assertCanSend(auth, entityId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(400, msg);
  }

  try {
    await handler.verifyAttachmentIds(auth, entityId, attachmentIds);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(400, msg);
  }

  if (attachmentIds.length > 0) {
    const rows = await db
      .select({ fileSize: attachments.fileSize })
      .from(attachments)
      .where(inArray(attachments.id, attachmentIds));
    const total = rows.reduce((sum, r) => sum + (r.fileSize ?? 0), 0);
    if (total > MAX_EMAIL_ATTACHMENT_BYTES) {
      return fail(
        400,
        "Total attachment size exceeds Postmark's 10 MB limit",
      );
    }
  }

  const throttleSince = new Date(Date.now() - ENTITY_THROTTLE_WINDOW_MS);
  const [entityBusy] = await db
    .select({ id: sentEmails.id })
    .from(sentEmails)
    .where(
      and(
        eq(sentEmails.entityType, entityType),
        eq(sentEmails.entityId, entityId),
        // Scoped per context so an auto/manual "quote received" ack doesn't
        // block a priced quote_send on the same quote.
        eq(sentEmails.contextKey, contextKey),
        inArray(sentEmails.status, [...IN_FLIGHT_OR_SENT_STATUSES]),
        gte(sentEmails.createdAt, throttleSince),
      ),
    )
    .limit(1);
  if (entityBusy) {
    return fail(429, BUSY_MESSAGE);
  }

  const userThrottleSince = new Date(Date.now() - GLOBAL_USER_THROTTLE_MS);
  const [countRow] = await db
    .select({ c: count() })
    .from(sentEmails)
    .where(
      and(
        eq(sentEmails.sentByUserId, user.id),
        gte(sentEmails.createdAt, userThrottleSince),
      ),
    );
  if (Number(countRow?.c ?? 0) >= GLOBAL_USER_THROTTLE_MAX) {
    return fail(
      429,
      "Too many emails queued in a short period. Please wait a few minutes.",
    );
  }

  if (handler.beforeEnqueue) {
    try {
      await handler.beforeEnqueue(entityId, auth);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return fail(400, msg);
    }
  }

  const settings = await getEmailSettings();

  // Read before the content is written, so a change in between shows.
  const quotedTotal =
    contextKey === EMAIL_CONTEXT.QUOTE_SEND
      ? (
          await db
            .select({ total: quotes.total })
            .from(quotes)
            .where(eq(quotes.id, Number.parseInt(entityId, 10)))
        )[0]?.total
      : undefined;

  const contentResult = await buildEmailContent({
    auth,
    contextKey,
    entityId,
    subject,
    bodyCopyOverrides,
  });

  if (!contentResult.ok) {
    return fail(contentResult.status, contentResult.error);
  }

  return storeAndQueue({
    quotedTotal,
    source: "user",
    auth,
    handler,
    contextKey,
    entityType,
    entityId,
    idempotencyKey,
    cc,
    attachmentIds,
    settings,
    content: contentResult,
  });
}

export type EnqueueOutboundSystemEmailInput = Omit<
  EnqueueOutboundEmailInput,
  "auth"
>;

function systemEnqueueAuth(): EmailEnqueueAuth {
  return {
    user: {
      id: SYSTEM_ACTOR_ID,
      email: SYSTEM_ACTOR_EMAIL,
      app_metadata: {},
      user_metadata: {},
      aud: "authenticated",
      created_at: new Date().toISOString(),
    } as EmailEnqueueAuth["user"],
    userDetails: {
      id: SYSTEM_ACTOR_ID,
      email: SYSTEM_ACTOR_EMAIL,
      name: "System",
      role: "User",
    },
  };
}

/** System-provenance outbound email (no per-user throttle). */
export async function enqueueOutboundSystemEmail(
  input: EnqueueOutboundSystemEmailInput,
): Promise<EnqueueOutboundEmailResult> {
  const {
    contextKey,
    entityType,
    entityId,
    subject: subjectRaw,
    cc: ccRaw,
    attachmentIds,
    idempotencyKey,
    bodyCopyOverrides,
  } = input;

  if (!idempotencyKey || !/^[0-9a-f-]{36}$/i.test(idempotencyKey)) {
    return fail(400, "Missing or invalid idempotency key");
  }

  if (!isSentEmailEntityType(entityType)) {
    return fail(400, "Invalid entity type");
  }

  let handler;
  try {
    handler = getEmailSendHandler(contextKey);
  } catch {
    return fail(500, "Email send is not configured for this context");
  }

  const auth = systemEnqueueAuth();
  const subject = subjectRaw?.trim() ?? "";
  const cc = ccRaw?.trim() ?? "";
  if (/[\r\n]/.test(subject) || /[\r\n]/.test(cc)) {
    return fail(400, "Invalid subject or header value");
  }

  try {
    await handler.assertCanSend(auth, entityId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(400, msg);
  }

  try {
    await handler.verifyAttachmentIds(auth, entityId, attachmentIds);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(400, msg);
  }

  if (handler.beforeEnqueue) {
    try {
      await handler.beforeEnqueue(entityId, auth);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return fail(400, msg);
    }
  }

  const settings = await getEmailSettings();
  const contentResult = await buildEmailContent({
    auth,
    contextKey,
    entityId,
    subject,
    bodyCopyOverrides,
  });
  if (!contentResult.ok) {
    return fail(contentResult.status, contentResult.error);
  }

  return storeAndQueue({
    source: "system",
    auth,
    handler,
    contextKey,
    entityType,
    entityId,
    idempotencyKey,
    cc,
    attachmentIds,
    settings,
    content: contentResult,
  });
}
