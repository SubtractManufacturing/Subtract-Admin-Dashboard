import type { Job, JobWithMetadata } from "pg-boss";
import type { SendEmailPayload } from "../types";
import { db } from "../../db";
import { sentEmails, type SentEmail } from "../../db/schema";
import { eq, and, gte, inArray, lt } from "drizzle-orm";
import { sendOutboundEmail } from "../../email/send-outbound.server";
import type { PostmarkSendError } from "../../email/postmark.server";
import { isOutboundEmailEnabled } from "../../featureFlags";
import { EMAIL_CONTEXT, isEmailContextKey } from "../../email/email-context-registry";
import { getEmailSendHandler } from "../../email/email-send-context-registry.server";
import { trafficOpen } from "../../organizations/gate.server";
import { IN_FLIGHT_MS } from "../../sent-emails.server";

/** Longer than any live attempt takes: Postmark gets 60 seconds, the rest is reading files. */
const SENDING_LEASE_MS = 5 * 60_000;

const DELIVERY_UNKNOWN_MESSAGE =
  "We could not confirm whether this email was delivered. Check in Postmark or with the customer before sending it again.";

const TOO_OLD_MESSAGE =
  "Not sent: this email waited more than two days, so the quote may have changed. Check the quote and send it again.";

const NOT_MARKED_SENT_MESSAGE =
  "The customer has this email, but the quote could not be marked Sent. Mark it Sent before changing it.";

/** Retry counts are present when the worker asks pg-boss for metadata. */
type SendEmailJob = Job<SendEmailPayload> &
  Partial<Pick<JobWithMetadata, "retryCount" | "retryLimit">>;

export async function handleSendEmail(jobs: SendEmailJob[]) {
  for (const job of jobs) await sendQueuedEmail(job);
}

async function sendQueuedEmail(job: SendEmailJob) {
  const { sentEmailId } = job.data;
  const isLastAttempt =
    job.retryCount != null &&
    job.retryLimit != null &&
    job.retryCount >= job.retryLimit;

  const [row] = await db
    .select()
    .from(sentEmails)
    .where(eq(sentEmails.id, sentEmailId))
    .limit(1);
  if (!row) throw new Error(`sent_emails row ${sentEmailId} not found`);

  if (row.status === "sending" && row.sentAt) {
    // Postmark has it; only the follow-up on the quote is left to do.
    await finishAccepted(row, isLastAttempt);
    return;
  }
  if (row.status === "sending") {
    // An earlier attempt claimed the message and has not reported back. It may still
    // be busy; once it cannot be, nobody knows whether Postmark got the message, so
    // hand it to staff instead of risking a second copy.
    const claimAgeMs = Date.now() - row.updatedAt.getTime();
    if (claimAgeMs < SENDING_LEASE_MS && !isLastAttempt) {
      throw new Error(`sent_emails ${sentEmailId} is still held by an earlier attempt`);
    }
    await markUnsent(sentEmailId, "failed", DELIVERY_UNKNOWN_MESSAGE);
    return;
  }

  // Already sent (duplicate delivery of the job), rejected, waiting for approval, ...
  if (row.status !== "queued") return;

  let messageId: string | null;
  try {
    if (!(await trafficOpen())) {
      throw new Error("Maintenance in progress. Email is paused.");
    }

    // Atomic claim: only proceed if we transition queued -> sending
    const holdsPrices = row.contextKey === EMAIL_CONTEXT.QUOTE_SEND;
    const oldest = new Date(Date.now() - IN_FLIGHT_MS);
    const claimed = await db
      .update(sentEmails)
      .set({ status: "sending", updatedAt: new Date() })
      .where(
        and(
          eq(sentEmails.id, sentEmailId),
          eq(sentEmails.status, "queued"),
          holdsPrices ? gte(sentEmails.updatedAt, oldest) : undefined,
        ),
      )
      .returning({ id: sentEmails.id });
    if (claimed.length === 0) {
      // Another worker instance claimed it, or it waited so long that the quote
      // may have changed since.
      if (holdsPrices) {
        await db
          .update(sentEmails)
          .set({ status: "failed", errorMessage: TOO_OLD_MESSAGE, updatedAt: new Date() })
          .where(
            and(
              eq(sentEmails.id, sentEmailId),
              eq(sentEmails.status, "queued"),
              lt(sentEmails.updatedAt, oldest),
            ),
          );
      }
      return;
    }

    if (!(await isOutboundEmailEnabled())) {
      await markUnsent(
        sentEmailId,
        "failed",
        "Outbound email is disabled by feature flag",
      );
      return;
    }

    messageId = await sendOutboundEmail(sentEmailId);
  } catch (err: unknown) {
    const error = (
      err instanceof Error ? err : new Error(String(err))
    ) as PostmarkSendError;

    if (error.permanent) {
      // Refused for good (e.g. 422): do not re-throw, a retry would be refused too.
      await markUnsent(sentEmailId, "failed", String(error));
      return;
    }
    if (error.deliveryUnknown) {
      await markUnsent(
        sentEmailId,
        "failed",
        `${DELIVERY_UNKNOWN_MESSAGE} (${error.message})`,
      );
      return;
    }
    if (isLastAttempt) {
      await markUnsent(
        sentEmailId,
        "failed",
        `Not sent: gave up after ${job.retryCount! + 1} attempts. Last error: ${error.message}`,
      );
    } else {
      // Clearly not sent (429, connection refused, etc.): revert so the retry picks it up
      await markUnsent(sentEmailId, "queued", String(error));
    }
    throw error; // pg-boss retries with backoff
  }

  // Postmark has the message. From here on nothing may put it back in the queue:
  // "sending" with a sentAt means accepted.
  let accepted: SentEmail | undefined;
  try {
    const sentAt = new Date();
    [accepted] = await db
      .update(sentEmails)
      .set({
        status: "sending",
        providerMessageId: messageId,
        errorMessage: null,
        sentAt,
        updatedAt: sentAt,
      })
      .where(eq(sentEmails.id, sentEmailId))
      .returning();
  } catch (err: unknown) {
    // The row stays "sending"; the retry reports it to staff without sending again.
    console.error(
      `[Worker:sendEmail] sent_emails ${sentEmailId} was accepted by Postmark as ${messageId} but could not be recorded`,
      err,
    );
    throw err;
  }
  if (accepted) await finishAccepted(accepted, isLastAttempt);
}

/**
 * Bring the quote or order up to date, then mark the message sent. A retry
 * comes back here, and never to sending, until the quote is safe to unlock.
 */
async function finishAccepted(row: SentEmail, isLastAttempt: boolean) {
  const handler = isEmailContextKey(row.contextKey)
    ? getEmailSendHandler(row.contextKey)
    : undefined;
  const logFailure = (step: string, err: unknown) =>
    console.error(
      `[Worker:${step}] context=${row.contextKey} sentEmailId=${row.id}`,
      err,
    );

  let errorMessage: string | null = null;
  try {
    await handler?.afterAccepted?.(row);
  } catch (err: unknown) {
    logFailure("afterAccepted", err);
    if (!isLastAttempt) throw err;
    errorMessage = NOT_MARKED_SENT_MESSAGE;
  }

  const [sentRow] = await db
    .update(sentEmails)
    .set({ status: "sent", errorMessage, updatedAt: new Date() })
    .where(and(eq(sentEmails.id, row.id), eq(sentEmails.status, "sending")))
    .returning();
  if (!sentRow) return; // another worker instance finished it

  // The customer has the email, so a missing timeline entry is only logged.
  try {
    await handler?.afterSent(sentRow);
  } catch (err: unknown) {
    logFailure("afterSent", err);
  }
}

async function markUnsent(
  sentEmailId: number,
  status: "queued" | "failed",
  errorMessage: string,
) {
  await db
    .update(sentEmails)
    .set({ status, errorMessage, updatedAt: new Date() })
    .where(
      and(
        eq(sentEmails.id, sentEmailId),
        inArray(sentEmails.status, ["queued", "sending"]),
      ),
    );
}
