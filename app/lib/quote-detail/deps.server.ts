/**
 * Production adapters for the Quote detail seam (see `./ports.ts`).
 * Postgres, S3, Stripe and the email queue meet the intent handlers here and
 * nowhere else.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { startOfTodayInAppTz } from "~/lib/business-days";
import { db } from "~/lib/db";
import {
  quoteAttachments,
  quoteLineItems,
  quotePartDrawings,
  quoteParts,
  quotes as quotesTable,
} from "~/lib/db/schema";
import { enqueueQuoteReceivedUserEmail } from "~/lib/email/enqueue-quote-received-email.server";
import {
  handleEmailPreviewAction,
  handleEmailQueueAction,
} from "~/lib/email/outbound-email-route-actions.server";
import {
  authorizeAttachmentDeletion,
  createAttachment,
  deleteAttachmentIfUnlinked,
  getAttachment,
} from "~/lib/attachments";
import { deleteQuotePartDrawing } from "~/lib/technical-drawings.server";
import { isOutboundEmailEnabled, isStripePaymentLinksEnabled } from "~/lib/featureFlags";
import {
  archiveQuoteLineItem,
  restoreQuoteLineItem,
} from "~/lib/line-item-archive.server";
import {
  archiveQuote,
  calculateQuoteTotals,
  convertQuoteToOrder,
  createQuoteLineItem,
  duplicateQuote,
  lockEditableQuote,
  lockUnacceptedQuote,
  recalculateQuoteTotals,
  restoreQuote,
  updateQuote,
  updateQuoteLineItem,
} from "~/lib/quotes";
import {
  ensureQuoteStripePaymentLink,
  transitionQuoteToSent,
} from "~/lib/quotes.server";
import { quoteEmailLockReason } from "~/lib/sent-emails.server";
import { createPriceCalculation } from "~/lib/quotePriceCalculations";
import {
  ensureDrawingOnlyQuotePartAssets,
  quotePartUsesPlaceholderCad,
} from "~/lib/quote-part-assets.server";
import { triggerQuotePartMeshConversion } from "~/lib/quote-part-mesh-converter.server";
import {
  documentsAdapter,
  drawingUploadsAdapter,
  eventsAdapter,
  filesAdapter,
  notesAdapter,
} from "~/lib/route-actions/adapters.server";
import { deactivateQuotePaymentLink } from "~/lib/stripe.server";
import type { QuoteDeps } from "./ports";

type NewPriceCalculation = Parameters<typeof createPriceCalculation>[0];

export function createQuoteDeps(): QuoteDeps {
  return {
    quotes: {
      update: (id, updates, actor) => updateQuote(id, updates, actor),
      startDraft: (id, actor) => updateQuote(id, { status: "Draft" }, actor, { status: "RFQ" }),
      archive: archiveQuote,
      restore: restoreQuote,
      convertToOrder: convertQuoteToOrder,
      duplicate: duplicateQuote,
      // Manual "mark as Sent" has no email step, so retire a stale payment link
      // (quote re-priced since it was created) before the transition reuses it.
      async transitionToSent(id, actor) {
        const ensured = await ensureQuoteStripePaymentLink(id, actor);
        if (!ensured.success) return ensured;
        return transitionQuoteToSent(id, actor, ensured.linkTotal);
      },
      async resetToDraftForRevision(id) {
        await db.transaction(async (tx) => {
          await lockUnacceptedQuote(tx, id);
          await tx
            .update(quotesTable)
            .set({
              status: "Draft",
              stripePaymentLinkUrl: null,
              stripePaymentLinkId: null,
              stripePaymentLinkActive: null,
              updatedAt: new Date(),
            })
            .where(eq(quotesTable.id, id));
        });
      },
      emailLockReason: (id) => quoteEmailLockReason(id),
      recalculateTotals: calculateQuoteTotals,
      savePriceCalculation: (data, userId) =>
        createPriceCalculation(data as NewPriceCalculation, userId as string),
    },

    lineItems: {
      async find(id) {
        const [row] = await db
          .select()
          .from(quoteLineItems)
          .where(eq(quoteLineItems.id, id))
          .limit(1);
        return row ?? null;
      },
      list: (quoteId, scope) =>
        db
          .select()
          .from(quoteLineItems)
          .where(
            scope === "active"
              ? and(eq(quoteLineItems.quoteId, quoteId), eq(quoteLineItems.isArchived, false))
              : eq(quoteLineItems.quoteId, quoteId),
          ),
      create: (quoteId, data, actor) => createQuoteLineItem(quoteId, data, actor),
      update: (id, data, actor) => updateQuoteLineItem(id, data, actor),
      async linkToPart(id, quoteId, patch) {
        await db.transaction(async (tx) => {
          await lockEditableQuote(tx, quoteId);
          const linked = await tx
            .update(quoteLineItems)
            .set({ ...patch, updatedAt: new Date() })
            .where(
              and(
                eq(quoteLineItems.id, id),
                eq(quoteLineItems.quoteId, quoteId),
                eq(quoteLineItems.isArchived, false),
                isNull(quoteLineItems.quotePartId),
              ),
            )
            .returning({ id: quoteLineItems.id });
          if (linked.length === 0) throw new Error(`Line item ${id} already has a part or was removed`);
          await recalculateQuoteTotals(tx, quoteId);
        });
      },
      archive: archiveQuoteLineItem,
      restore: restoreQuoteLineItem,
    },

    parts: {
      async find(id) {
        const [row] = await db
          .select()
          .from(quoteParts)
          .where(eq(quoteParts.id, id))
          .limit(1);
        return row ?? null;
      },
      async createFromCad(input) {
        const [row] = await db
          .insert(quoteParts)
          .values({ ...input, conversionStatus: "pending" })
          .returning();
        return row;
      },
      async createDrawingOnly(input) {
        const [row] = await db
          .insert(quoteParts)
          .values({
            ...input,
            partFileUrl: null,
            conversionStatus: "pending",
            specifications: { primarySource: "drawing_only" },
          })
          .returning();
        return row;
      },
      async archive(id) {
        const now = new Date();
        await db
          .update(quoteParts)
          .set({ isArchived: true, archivedAt: now, updatedAt: now })
          .where(eq(quoteParts.id, id));
      },
      ensureDrawingOnlyAssets: (quotePartId, primary) =>
        ensureDrawingOnlyQuotePartAssets(quotePartId, {
          primaryDrawingBuffer: primary.buffer,
          primaryDrawingFileName: primary.fileName,
        }),
      usesPlaceholderCad: quotePartUsesPlaceholderCad,
      async updateAttributes(id, attrs) {
        await db
          .update(quoteParts)
          .set({ ...attrs, updatedAt: new Date() })
          .where(eq(quoteParts.id, id));
      },
      async resetMeshConversion(id) {
        await db
          .update(quoteParts)
          .set({
            conversionStatus: "pending",
            meshConversionError: null,
            updatedAt: new Date(),
          })
          .where(eq(quoteParts.id, id));
      },
      async startMeshConversion(id, sourceKey) {
        await triggerQuotePartMeshConversion(id, sourceKey);
      },
      async linkDrawing(quotePartId, attachmentId) {
        await db.insert(quotePartDrawings).values({ quotePartId, attachmentId, version: 1 });
      },
      deleteDrawing: (attachmentId, quotePartId, quoteId, actor) =>
        deleteQuotePartDrawing(attachmentId, quotePartId, quoteId, actor, { ...actor, quoteId }),
    },

    attachments: {
      get: getAttachment,
      create: (data, actor) => createAttachment(data, actor),
      deleteIfUnlinked: deleteAttachmentIfUnlinked,
      findOnQuote: (attachmentId, quoteId, canDeleteProtected) =>
        authorizeAttachmentDeletion({
          attachmentId,
          entityType: "quote",
          entityId: quoteId,
          eventContext: { canDeleteProtected },
        }),
      async linkToQuote(quoteId, attachmentId) {
        await db.insert(quoteAttachments).values({ quoteId, attachmentId });
      },
      async unlinkFromQuote(quoteId, attachmentId) {
        await db
          .delete(quoteAttachments)
          .where(
            and(
              eq(quoteAttachments.attachmentId, attachmentId),
              eq(quoteAttachments.quoteId, quoteId),
            ),
          );
      },
    },

    files: filesAdapter,
    events: eventsAdapter,
    stripe: {
      enabled: isStripePaymentLinksEnabled,
      deactivatePaymentLink: deactivateQuotePaymentLink,
    },
    email: {
      outboundEnabled: isOutboundEmailEnabled,
      preview: handleEmailPreviewAction,
      queue: handleEmailQueueAction,
      enqueueQuoteReceived: enqueueQuoteReceivedUserEmail,
    },
    clock: { today: startOfTodayInAppTz },
    ids: {
      quotePartNumber: () => `QP-${Date.now()}-${randomBytes(4).toString("hex")}`,
      uuid: randomUUID,
    },
    drawingUploads: drawingUploadsAdapter,
    documents: documentsAdapter,
    notes: notesAdapter,
  };
}
