import { and, desc, eq, sql } from "drizzle-orm";
import { getQuote, updateQuote, type QuoteEventContext } from "./quotes";
import { db } from "./db";
import { eventLogs } from "./db/schema";
import { isStripePaymentLinksEnabled } from "./featureFlags";
import { getEventsByEntity } from "./events";

export type TransitionResult =
  | { success: true }
  | { success: false; error: string };

const NOT_SENT: TransitionResult = {
  success: false,
  error: "The quote was not marked as sent. Reload the page and try again.",
};

export async function validateQuoteCanBeSent(
  quoteId: number
): Promise<TransitionResult> {
  const quote = await getQuote(quoteId);
  if (!quote) return { success: false, error: "Quote not found" };

  const stripeOn = await isStripePaymentLinksEnabled();
  if (!stripeOn) {
    return { success: true };
  }

  const { isStripeConfigured } = await import("~/lib/stripe.server");
  if (!isStripeConfigured()) {
    return { success: false, error: "Stripe is not configured" };
  }

  const sendTotal = parseFloat(quote.total || "0");
  if (sendTotal <= 0) {
    return { success: false, error: "Quote total must be greater than $0" };
  }

  return { success: true };
}

/** Creates or reuses an active Stripe payment link without changing quote status (e.g. before rendering send-email). */
export async function ensureQuoteStripePaymentLink(
  quoteId: number,
  eventContext: QuoteEventContext
): Promise<TransitionResult & { linkTotal?: string | null }> {
  const stripeOn = await isStripePaymentLinksEnabled();
  if (!stripeOn) {
    return { success: true };
  }

  const preflight = await validateQuoteCanBeSent(quoteId);
  if (!preflight.success) {
    return preflight;
  }

  const quote = await getQuote(quoteId);
  if (!quote) return { success: false, error: "Quote not found" };

  const {
    isStripeConfigured,
    createQuotePaymentLink,
    deactivateQuotePaymentLink,
    paymentLinkMatchesTotal,
  } = await import("~/lib/stripe.server");
  if (!isStripeConfigured()) {
    return { success: false, error: "Stripe is not configured" };
  }

  if (
    quote.stripePaymentLinkId &&
    quote.stripePaymentLinkActive &&
    quote.stripePaymentLinkUrl
  ) {
    // Stripe links are immutable: reuse only if the amount still matches the
    // quote total, otherwise retire it. On any Stripe error, fail rather than
    // replace a link that may be live or already emailed.
    try {
      if (
        await paymentLinkMatchesTotal(quote.stripePaymentLinkId, quote.total!)
      ) {
        return { success: true, linkTotal: quote.total };
      }
      await deactivateQuotePaymentLink(quote.stripePaymentLinkId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        success: false,
        error: `Could not verify the existing payment link: ${msg}`,
      };
    }
    await updateQuote(quoteId, { stripePaymentLinkActive: false }, eventContext);
  }

  let paymentLink: { url: string; id: string };
  try {
    paymentLink = await createQuotePaymentLink({
      quoteId: quote.id,
      quoteNumber: quote.quoteNumber,
      totalDollars: quote.total!,
      customerId: quote.customerAccountId,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { success: false, error: msg };
  }

  const updated = await updateQuote(
    quoteId,
    {
      stripePaymentLinkUrl: paymentLink.url,
      stripePaymentLinkId: paymentLink.id,
      stripePaymentLinkActive: true,
      rejectionReason: null,
    },
    eventContext,
    // While Stripe made the link, the quote may have been repriced or have got
    // another link, which may already be in an email.
    { total: quote.total, stripePaymentLinkId: quote.stripePaymentLinkId }
  );
  if (!updated) {
    await deactivateQuotePaymentLink(paymentLink.id).catch((error) =>
      console.error(`Could not retire unused payment link ${paymentLink.id}:`, error),
    );
    const now = await getQuote(quoteId);
    if (
      now?.total === quote.total &&
      now.stripePaymentLinkActive &&
      now.stripePaymentLinkId !== quote.stripePaymentLinkId
    ) {
      return { success: true, linkTotal: quote.total };
    }
    return { success: false, error: "Failed to save payment link" };
  }
  return { success: true, linkTotal: quote.total };
}

export async function transitionQuoteToSent(
  quoteId: number,
  eventContext: QuoteEventContext,
  /** What the quote's payment link charges: refuse when the total changed since. */
  linkTotal?: string | null
): Promise<TransitionResult> {
  const preflight = await validateQuoteCanBeSent(quoteId);
  if (!preflight.success) {
    return preflight;
  }

  const quote = await getQuote(quoteId);
  if (!quote) return { success: false, error: "Quote not found" };

  const stripeOn = await isStripePaymentLinksEnabled();
  if (stripeOn) {
    const { isStripeConfigured, createQuotePaymentLink } = await import(
      "~/lib/stripe.server"
    );
    if (!isStripeConfigured()) {
      return { success: false, error: "Stripe is not configured" };
    }

    if (!quote.stripePaymentLinkId || !quote.stripePaymentLinkActive) {
      const paymentLink = await createQuotePaymentLink({
        quoteId: quote.id,
        quoteNumber: quote.quoteNumber,
        totalDollars: quote.total!,
        customerId: quote.customerAccountId,
      });
      const sent = await updateQuote(
        quoteId,
        {
          status: "Sent",
          stripePaymentLinkUrl: paymentLink.url,
          stripePaymentLinkId: paymentLink.id,
          stripePaymentLinkActive: true,
          rejectionReason: null,
        },
        eventContext,
        { total: linkTotal ?? quote.total }
      );
      return sent ? { success: true } : NOT_SENT;
    }
  }

  const sent = await updateQuote(
    quoteId,
    { status: "Sent", rejectionReason: null },
    eventContext,
    { total: linkTotal ?? quote.total }
  );
  return sent ? { success: true } : NOT_SENT;
}

/**
 * When a quote outbound is rejected while still pending_approval, restore the quote
 * to the status it had before the approval-queue send (RFQ or Draft) and clear send-only fields.
 */
export async function revertQuoteAfterPendingEmailRejection(
  quoteId: number,
  sentEmailId: number,
  eventContext: QuoteEventContext,
): Promise<TransitionResult> {
  const quote = await getQuote(quoteId);
  if (!quote) return { success: false, error: "Quote not found" };
  if (quote.status !== "Sent") {
    return { success: true };
  }

  const [fromAwaiting] = await db
    .select()
    .from(eventLogs)
    .where(
      and(
        eq(eventLogs.entityType, "quote"),
        eq(eventLogs.entityId, String(quoteId)),
        eq(eventLogs.eventType, "quote_email_awaiting_approval"),
        sql`(${eventLogs.metadata}->>'sentEmailId')::int = ${sentEmailId}`,
      ),
    )
    .orderBy(desc(eventLogs.createdAt))
    .limit(1);

  let previousStatus: "RFQ" | "Draft" | null = null;
  const m = fromAwaiting?.metadata as
    | { previousStatus?: string }
    | null
    | undefined;
  if (m?.previousStatus === "RFQ" || m?.previousStatus === "Draft") {
    previousStatus = m.previousStatus;
  }

  if (!previousStatus) {
    const recent = await getEventsByEntity("quote", String(quoteId), 30);
    const toSent = recent.find(
      (e) =>
        e.eventType === "quote_status_changed" &&
        (e.metadata as { newStatus?: string } | null)?.newStatus === "Sent",
    );
    const old = (toSent?.metadata as { oldStatus?: string } | null)?.oldStatus;
    if (old === "RFQ" || old === "Draft") {
      previousStatus = old;
    }
  }

  if (!previousStatus) {
    previousStatus = "Draft";
  }

  const reverted = await updateQuote(
    quoteId,
    {
      status: previousStatus,
      validUntil: null,
    },
    eventContext,
  );
  return reverted
    ? { success: true }
    : { success: false, error: "The quote could not be returned to " + previousStatus };
}
