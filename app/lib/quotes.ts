import { writeStage } from "./organizations/write-stage.server";
import { lockCustomerAccount, saveLinks } from "./organizations/links.server";
/**
 * Quotes Management Module
 *
 * Error Handling Convention:
 * - Query functions (getQuote, getQuotes): Return null on error, log to console
 * - Creation functions (createQuote, createQuotePart): Return null on error, log to console
 * - Update functions (updateQuote, updateQuotePart): Return null on error, log to console
 * - Delete/Archive functions: Return boolean (false on error)
 * - Validation functions: Throw Error with descriptive message
 * - Conversion functions: Return {success: boolean, error?: string} object
 *
 * All errors are logged to console. Critical errors are also logged as events for tracking.
 */
import { db } from "./db/index.js";
import {
  quotes,
  quoteLineItems,
  quoteParts,
  orders,
  orderLineItems,
  parts,
  attachments,
  quotePartDrawings,
  quoteAttachments,
  orderAttachments,
  notes,
  partDrawings,
  cadFileVersions,
} from "./db/schema.js";
import { eq, desc, asc, and, inArray, lte, isNull, sql } from "drizzle-orm";
import type { AddressFields, Customer, Vendor } from "./organizations/types.js";
import {
  loadAccountRecord,
  loadAccountRecordMap,
} from "./organizations/accounts.server.js";
import type {
  QuoteLineItem,
  QuotePart,
  Quote,
  NewOrderLineItem,
  NewQuote,
} from "./db/schema.js";
import { normalizePoNumber } from "./customer-po.js";
import {
  allocateOrderNumber,
  insertWithNextQuoteNumber,
  lockQuoteNumbers,
} from "./number-generator.js";
import { extendedFromQuoteLine, roundMoney, sumMoney } from "./lineItemPricing.js";
import {
  ACCEPTED_QUOTE_ERROR,
  hasPendingMeshConversion,
  isQuoteAccepted,
} from "./quote-detail/acceptance.js";
import { createEvent } from "./events.js";
import { isFeatureEnabled, FEATURE_FLAGS } from "./featureFlags.js";
import { copyFile, deleteFile, extractS3Key, uploadFile } from "./s3.server.js";
import { getEnv } from "./env.server.js";
import { triggerQuotePartMeshConversion } from "./quote-part-mesh-converter.server.js";
import { generatePdfThumbnail, isPdfFile } from "./pdf-thumbnail.server.js";
import {
  ensureDrawingOnlyQuotePartAssets,
  quotePartUsesPlaceholderCad,
} from "./quote-part-assets.server.js";
import { contentTypeForDrawingFileName } from "./part-source-files.js";
import crypto from "crypto";
import {
  addBusinessDays,
  businessDaysFrom,
  endOfAppCalendarDay,
  startOfTodayInAppTz,
} from "./business-days.js";

export type QuoteWithRelations = {
  billingSnapshot?: AddressFields | null;
  shippingSnapshot?: AddressFields | null;
  addressSnapshotAt?: Date | null;
  id: number;
  quoteNumber: string;
  customerAccountId: string | null;
  vendorAccountId: string | null;
  status:
    | "RFQ"
    | "Draft"
    | "Sent"
    | "Accepted"
    | "Rejected"
    | "Dropped"
    | "Expired";
  validUntil: Date | null;
  expirationDays: number | null;
  sentAt: Date | null;
  acceptedAt: Date | null;
  expiredAt: Date | null;
  archivedAt: Date | null;
  subtotal: string | null;
  total: string | null;
  createdById: string | null;
  convertedToOrderId: number | null;
  rejectionReason: string | null;
  stripePaymentLinkUrl: string | null;
  stripePaymentLinkId: string | null;
  stripePaymentLinkActive: boolean | null;
  estimatedDeliveryDateStart: Date | null;
  estimatedDeliveryDateEnd: Date | null;
  leadTimeBusinessDaysMin: number | null;
  leadTimeBusinessDaysMax: number | null;
  ndaRequired: boolean;
  creationMetadata?: import("./quotes/creation-metadata").QuoteCreationMetadata | null;
  isArchived: boolean;
  createdAt: Date;
  updatedAt: Date;
  customer?: Customer | null;
  vendor?: Vendor | null;
  lineItems?: QuoteLineItem[];
  parts?: QuotePart[];
};

function quoteWithoutSourceReceiptNumber(quote: Quote) {
  const { sourceReceiptNumber, ...safeQuote } = quote;
  void sourceReceiptNumber;
  return safeQuote as Omit<Quote, "sourceReceiptNumber">;
}

export type QuoteInput = {
  quoteNumber?: string | null;
  customerAccountId: string;
  vendorAccountId?: string | null;
  status?:
    | "RFQ"
    | "Draft"
    | "Sent"
    | "Accepted"
    | "Rejected"
    | "Dropped"
    | "Expired";
  validUntil?: Date | null;
  expirationDays?: number | null;
  rejectionReason?: string | null;
  estimatedDeliveryDateStart?: Date | null;
  estimatedDeliveryDateEnd?: Date | null;
  leadTimeBusinessDaysMin?: number | null;
  leadTimeBusinessDaysMax?: number | null;
  stripePaymentLinkUrl?: string | null;
  stripePaymentLinkId?: string | null;
  stripePaymentLinkActive?: boolean | null;
  createdById?: string | null;
  ndaRequired?: boolean;
};

export type QuoteEventContext = {
  userId?: string;
  userEmail?: string;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A refusal whose message is written for the person who asked. */
class QuoteRefusal extends Error {}

/**
 * Lock a quote until the transaction ends, so it cannot be accepted or priced
 * by someone else meanwhile. Throws when it was already accepted.
 */
export async function lockEditableQuote(tx: Tx, quoteId: number): Promise<Quote> {
  const [quote] = await tx.select().from(quotes).where(eq(quotes.id, quoteId)).for("update");
  if (!quote) throw new QuoteRefusal("Quote not found");
  if (isQuoteAccepted(quote)) throw new QuoteRefusal(ACCEPTED_QUOTE_ERROR);
  return quote;
}

export async function getQuotes(
  includeArchived = false
): Promise<QuoteWithRelations[]> {
  try {
    // Check and update expired quotes before fetching
    await checkAndUpdateExpiredQuotes();

    // Fetch all quotes with customers and vendors using joins
    const quoteRows = await db
      .select()
      .from(quotes)
      .where(includeArchived ? sql`1=1` : eq(quotes.isArchived, false))
      .orderBy(desc(quotes.createdAt));

    if (!quoteRows.length) return [];

    const [customersById, vendorsById] = await Promise.all([
      loadAccountRecordMap("customer", quoteRows.map((quote) => quote.customerAccountId)),
      loadAccountRecordMap("vendor", quoteRows.map((quote) => quote.vendorAccountId)),
    ]);
    const quotesWithBasicRelations = quoteRows.map((quote) => ({
      quote,
      customer: (quote.customerAccountId && customersById.get(quote.customerAccountId)) || null,
      vendor: (quote.vendorAccountId && vendorsById.get(quote.vendorAccountId)) || null,
    }));

    // Fetch all line items for these quotes in bulk
    const quoteIds = quotesWithBasicRelations.map((q) => q.quote.id);
    const allLineItems = await db
      .select()
      .from(quoteLineItems)
      .where(
        and(
          sql`${quoteLineItems.quoteId} IN ${sql.raw(`(${quoteIds.join(",")})`)}`,
          eq(quoteLineItems.isArchived, false),
        ),
      )
      .orderBy(quoteLineItems.sortOrder);

    // Fetch all parts for these quotes in bulk
    const allParts = await db
      .select()
      .from(quoteParts)
      .where(
        and(
          sql`${quoteParts.quoteId} IN ${sql.raw(`(${quoteIds.join(",")})`)}`,
          eq(quoteParts.isArchived, false),
        ),
      )
      .orderBy(asc(quoteParts.createdAt));

    // Group line items and parts by quote ID
    const lineItemsByQuote = new Map<number, typeof allLineItems>();
    const partsByQuote = new Map<number, typeof allParts>();

    allLineItems.forEach((item) => {
      const items = lineItemsByQuote.get(item.quoteId) || [];
      items.push(item);
      lineItemsByQuote.set(item.quoteId, items);
    });

    allParts.forEach((part) => {
      const parts = partsByQuote.get(part.quoteId) || [];
      parts.push(part);
      partsByQuote.set(part.quoteId, parts);
    });

    // Assemble final results
    return quotesWithBasicRelations.map(({ quote, customer, vendor }) => ({
      ...quoteWithoutSourceReceiptNumber(quote),
      customer,
      vendor,
      lineItems: lineItemsByQuote.get(quote.id) || [],
      parts: partsByQuote.get(quote.id) || [],
    }));
  } catch (error) {
    console.error("Error fetching quotes:", error);
    return [];
  }
}

export async function getQuote(id: number): Promise<QuoteWithRelations | null> {
  try {
    // Check and update expired quotes before fetching
    await checkAndUpdateExpiredQuotes();

    const [quote] = await db
      .select()
      .from(quotes)
      .where(eq(quotes.id, id))
      .limit(1);

    if (!quote) return null;

    const [customer, vendor, lineItems, parts] = await Promise.all([
      quote.customerAccountId
        ? loadAccountRecord("customer", quote.customerAccountId)
        : null,
      quote.vendorAccountId
        ? loadAccountRecord("vendor", quote.vendorAccountId)
        : null,
      db
        .select()
        .from(quoteLineItems)
        .where(
          and(
            eq(quoteLineItems.quoteId, quote.id),
            eq(quoteLineItems.isArchived, false),
          ),
        )
        .orderBy(quoteLineItems.sortOrder),
      db
        .select()
        .from(quoteParts)
        .where(
          and(
            eq(quoteParts.quoteId, quote.id),
            eq(quoteParts.isArchived, false),
          ),
        )
        .orderBy(asc(quoteParts.createdAt)),
    ]);

    return {
      ...quoteWithoutSourceReceiptNumber(quote),
      customer,
      vendor,
      lineItems,
      parts,
    };
  } catch (error) {
    console.error("Error fetching quote:", error);
    return null;
  }
}

async function insertQuote(tx: Tx, input: QuoteInput, context?: QuoteEventContext) {
  if (!input.quoteNumber) await lockQuoteNumbers(tx);
  const [quote] = await saveLinks(tx, "quotes", null, input, legacy => {
    const insert = (quoteNumber: string) => tx
      .insert(quotes)
      .values({
        quoteNumber,
        ...legacy,
        customerAccountId: input.customerAccountId,
        vendorAccountId: input.vendorAccountId,
        status: input.status || "RFQ",
        validUntil: input.validUntil,
        expirationDays: input.expirationDays,
        createdById: input.createdById || context?.userId,
        rejectionReason: input.rejectionReason,
      });
    return input.quoteNumber
      ? insert(input.quoteNumber).returning()
      : insertWithNextQuoteNumber(tx, (quoteNumber) =>
          insert(quoteNumber).onConflictDoNothing({ target: quotes.quoteNumber }).returning());
  });

  // Log event
  await createEvent({
    entityType: "quote",
    entityId: quote.id.toString(),
    eventType: "quote_created",
    eventCategory: "system",
    title: "Quote Created",
    description: `Quote ${quote.quoteNumber} was created`,
    metadata: {
      quoteNumber: quote.quoteNumber,
      customerAccountId: quote.customerAccountId,
      status: quote.status,
    },
    userId: context?.userId,
    userEmail: context?.userEmail,
  }, tx);
  return quote;
}

export async function createQuote(
  input: QuoteInput,
  context?: QuoteEventContext
): Promise<Quote | null> {
  try {
    return await db.transaction((tx) => insertQuote(tx, input, context));
  } catch (error) {
    console.error("Error creating quote:", error);
    return null;
  }
}

/** What may still change on an accepted quote, besides saving Accepted again: nothing that was agreed. */
const ACCEPTED_QUOTE_FIELDS = [
  "ndaRequired",
  "stripePaymentLinkUrl",
  "stripePaymentLinkId",
  "stripePaymentLinkActive",
  "rejectionReason",
];

export async function updateQuote(
  id: number,
  updates: Partial<QuoteInput>,
  context?: QuoteEventContext
): Promise<Quote | null> {
  try {
    const { oldQuote, updatedQuote } = await db.transaction(async (tx) => {
      // Decide on the row as it is once locked: someone may have just accepted it.
      await writeStage(tx);
      const [oldQuote] = await tx.select().from(quotes).where(eq(quotes.id, id)).for("update");
      if (!oldQuote) {
        throw new Error("Quote not found");
      }
      if (
        isQuoteAccepted(oldQuote) &&
        Object.entries(updates).some(([field, value]) =>
          value !== undefined && !ACCEPTED_QUOTE_FIELDS.includes(field) &&
          !(field === "status" && value === "Accepted"))
      ) {
        throw new QuoteRefusal(ACCEPTED_QUOTE_ERROR);
      }

      const updateData: Partial<Omit<NewQuote, "quoteNumber">> = {
        ...updates,
        updatedAt: new Date(),
      };

      // Handle status transitions
      if (updates.status === "Sent" && oldQuote.status !== "Sent") {
        updateData.sentAt = new Date();

        // Calculate validUntil if not already set
        if (!updateData.validUntil) {
          const expirationDays =
            updates.expirationDays || oldQuote.expirationDays || 14;
          const validUntil = new Date();
          validUntil.setDate(validUntil.getDate() + expirationDays);
          updateData.validUntil = endOfAppCalendarDay(validUntil);
        }
      }

      if (
        updates.status &&
        oldQuote.status === "Sent" &&
        updates.status !== "Sent"
      ) {
        updateData.sentAt = null;
      }

      if (updates.status === "Accepted" && oldQuote.status !== "Accepted") {
        updateData.acceptedAt = new Date();
      }

      if (updates.status === "Expired" && oldQuote.status !== "Expired") {
        updateData.expiredAt = new Date();
      }

      const [updatedQuote] = await saveLinks(tx, "quotes", id, updates, legacy => tx
        .update(quotes)
        .set({ ...updateData, ...legacy })
        .where(eq(quotes.id, id))
        .returning());

      if (
        updates.ndaRequired !== undefined &&
        updates.ndaRequired !== oldQuote.ndaRequired
      ) {
        await createEvent(
          {
            entityType: "quote",
            entityId: id.toString(),
            eventType: "quote_nda_required_changed",
            eventCategory: "system",
            title: "Quote NDA requirement updated",
            description: `NDA required changed from ${oldQuote.ndaRequired ? "Yes" : "No"} to ${updates.ndaRequired ? "Yes" : "No"}`,
            metadata: {
              oldValue: oldQuote.ndaRequired,
              newValue: updates.ndaRequired,
            },
            userId: context?.userId,
            userEmail: context?.userEmail,
          },
          tx,
        );
      }
      return { oldQuote, updatedQuote };
    });

    // Log status change events
    if (updates.status && updates.status !== oldQuote.status) {
      await createEvent({
        entityType: "quote",
        entityId: id.toString(),
        eventType: "quote_status_changed",
        eventCategory: "status",
        title: "Quote Status Updated",
        description: `Quote status changed from ${oldQuote.status} to ${updates.status}`,
        metadata: {
          oldStatus: oldQuote.status,
          newStatus: updates.status,
          quoteNumber: oldQuote.quoteNumber,
        },
        userId: context?.userId,
        userEmail: context?.userEmail,
      });
    }

    // Log vendor change events
    if (
      updates.vendorAccountId !== undefined &&
      updates.vendorAccountId !== oldQuote.vendorAccountId
    ) {
      // Fetch vendor names for the event
      let oldVendorName = "None";
      let newVendorName = "None";

      if (oldQuote.vendorAccountId) {
        const oldVendor = await loadAccountRecord("vendor", oldQuote.vendorAccountId);
        if (oldVendor) {
          oldVendorName = oldVendor.displayName;
        }
      }

      if (updates.vendorAccountId) {
        const newVendor = await loadAccountRecord("vendor", updates.vendorAccountId);
        if (newVendor) {
          newVendorName = newVendor.displayName;
        }
      }

      await createEvent({
        entityType: "quote",
        entityId: id.toString(),
        eventType: "quote_vendor_changed",
        eventCategory: "system",
        title: "Quote Vendor Updated",
        description: `Quote vendor changed from ${oldVendorName} to ${newVendorName}`,
        metadata: {
          oldVendorId: oldQuote.vendorAccountId,
          newVendorId: updates.vendorAccountId,
          oldVendorName,
          newVendorName,
          quoteNumber: oldQuote.quoteNumber,
        },
        userId: context?.userId,
        userEmail: context?.userEmail,
      });
    }

    // Log customer change events
    if (
      updates.customerAccountId !== undefined &&
      updates.customerAccountId !== oldQuote.customerAccountId
    ) {
      // Fetch customer names for the event
      let oldCustomerName = "Unknown";
      let newCustomerName = "Unknown";

      if (oldQuote.customerAccountId) {
        const oldCustomer = await loadAccountRecord("customer", oldQuote.customerAccountId);
        if (oldCustomer) {
          oldCustomerName = oldCustomer.displayName;
        }
      }

      if (updates.customerAccountId) {
        const newCustomer = await loadAccountRecord("customer", updates.customerAccountId);
        if (newCustomer) {
          newCustomerName = newCustomer.displayName;
        }
      }

      await createEvent({
        entityType: "quote",
        entityId: id.toString(),
        eventType: "quote_customer_changed",
        eventCategory: "system",
        title: "Quote Customer Updated",
        description: `Quote customer changed from ${oldCustomerName} to ${newCustomerName}`,
        metadata: {
          oldCustomerId: oldQuote.customerAccountId,
          newCustomerId: updates.customerAccountId,
          oldCustomerName,
          newCustomerName,
          quoteNumber: oldQuote.quoteNumber,
        },
        userId: context?.userId,
        userEmail: context?.userEmail,
      });
    }

    return updatedQuote;
  } catch (error) {
    console.error("Error updating quote:", error);
    return null;
  }
}

export async function archiveQuote(
  id: number,
  context?: QuoteEventContext
): Promise<boolean> {
  try {
    const quote = await getQuote(id);
    if (!quote) {
      throw new Error("Quote not found");
    }

    await db
      .update(quotes)
      .set({
        isArchived: true,
        archivedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(quotes.id, id));

    // Log event
    await createEvent({
      entityType: "quote",
      entityId: id.toString(),
      eventType: "quote_archived",
      eventCategory: "system",
      title: "Quote Archived",
      description: `Quote ${quote.quoteNumber} was archived`,
      metadata: {
        quoteNumber: quote.quoteNumber,
        previousStatus: quote.status,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    return true;
  } catch (error) {
    console.error("Error archiving quote:", error);
    return false;
  }
}

export async function restoreQuote(
  id: number,
  context?: QuoteEventContext
): Promise<boolean> {
  try {
    const quote = await getQuote(id);
    if (!quote) {
      throw new Error("Quote not found");
    }

    await db
      .update(quotes)
      .set({
        isArchived: false,
        archivedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(quotes.id, id));

    // Log event
    await createEvent({
      entityType: "quote",
      entityId: id.toString(),
      eventType: "quote_restored",
      eventCategory: "system",
      title: "Quote Restored",
      description: `Quote ${quote.quoteNumber} was restored from archive`,
      metadata: {
        quoteNumber: quote.quoteNumber,
        status: quote.status,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    return true;
  } catch (error) {
    console.error("Error restoring quote:", error);
    return false;
  }
}

/** Why these lines and parts cannot become an order yet; null when they can. */
function conversionProblem(
  total: string | null,
  lineItems: QuoteLineItem[],
  parts: QuotePart[],
): string | null {
  if (lineItems.length === 0) {
    return "Cannot convert quote with no line items";
  }

  for (const item of lineItems) {
    if (item.quantity <= 0) {
      return `Line item has invalid quantity: ${item.quantity}`;
    }
    const unitPrice = parseFloat(item.unitPrice || "0");
    if (item.quotePartId != null && unitPrice < 0) {
      return `Part-linked line item has invalid price: ${unitPrice}`;
    }
  }

  if (parseFloat(total || "0") <= 0) {
    return "Cannot convert quote with $0 total";
  }

  // Drawing-only parts with copied placeholder mesh use conversionStatus "completed"; without a global placeholder they use "skipped" and do not block.
  const pendingConversions = parts.filter(hasPendingMeshConversion);
  if (pendingConversions.length > 0) {
    return `Cannot convert quote while ${pendingConversions.length} part(s) have pending mesh conversions. Please wait for all conversions to complete.`;
  }

  for (const part of parts) {
    if (!part.partName || part.partName.trim() === "") {
      return `Quote part ${part.partNumber} is missing a name`;
    }
    if (!lineItems.some((item) => item.quotePartId === part.id)) {
      return `Quote part ${part.partName} has no associated line item with pricing`;
    }
  }
  return null;
}

export type ConvertQuoteToOrderOptions = {
  /** Customer PO number stored on the new order. */
  poNumber?: string | null;
  /**
   * When true, emit a distinct "Customer PO received" timeline event.
   * Used by the Receive PO accept path (not Mark as Accepted).
   */
  viaCustomerPo?: boolean;
  /** Attachment id for the uploaded customer PO file (metadata only). */
  customerPoAttachmentId?: number | string;
};

export async function convertQuoteToOrder(
  quoteId: number,
  context?: QuoteEventContext,
  options?: ConvertQuoteToOrderOptions,
): Promise<{
  success: boolean;
  orderId?: number;
  orderNumber?: string;
  error?: string;
}> {
  try {
    const quote = await getQuote(quoteId);
    if (!quote) {
      return { success: false, error: "Quote not found" };
    }

    if (quote.status !== "Accepted" && quote.status !== "Sent") {
      return {
        success: false,
        error: "Quote must be in Accepted or Sent status to convert",
      };
    }

    if (quote.convertedToOrderId) {
      return {
        success: false,
        error: "Quote has already been converted to an order",
      };
    }

    // Start a transaction
    const result = await db.transaction(async (tx) => {
      await writeStage(tx);
      // Lock the document before its account, as address edits do.
      const [current] = await tx.select().from(quotes).where(eq(quotes.id, quoteId)).for("update");
      if (current?.convertedToOrderId)
        throw new QuoteRefusal("Quote has already been converted to an order");
      if (!current || current.status !== quote.status ||
          current.customerAccountId !== quote.customerAccountId || current.vendorAccountId !== quote.vendorAccountId)
        throw new QuoteRefusal("Quote changed. Reload before converting.");

      // Lines and parts cannot change any more: read what is being accepted.
      const lineItems = await tx
        .select()
        .from(quoteLineItems)
        .where(and(eq(quoteLineItems.quoteId, quoteId), eq(quoteLineItems.isArchived, false)))
        .orderBy(quoteLineItems.sortOrder, quoteLineItems.id);
      const quotePartRows = await tx
        .select()
        .from(quoteParts)
        .where(and(eq(quoteParts.quoteId, quoteId), eq(quoteParts.isArchived, false)))
        .orderBy(asc(quoteParts.createdAt));
      const problem = conversionProblem(current.total, lineItems, quotePartRows);
      if (problem) throw new QuoteRefusal(problem);

      const failedConversions = quotePartRows.filter(
        (part) => part.conversionStatus === "failed"
      );
      if (failedConversions.length > 0) {
        console.warn(
          `Converting quote ${quoteId} with ${failedConversions.length} failed mesh conversions`
        );
      }

      // Every write below points at the customer, so take its lock once, up front.
      if (current.customerAccountId) await lockCustomerAccount(tx, current.customerAccountId);

      // The customer pays the quoted line totals. A unit price is rounded to
      // cents, so multiplying it back up can give a different amount.
      const calculatedTotal = sumMoney(lineItems.map(extendedFromQuoteLine));

      // Calculate vendor pay as 70% of total by default
      const defaultVendorPay = roundMoney(calculatedTotal * 0.7).toFixed(2);

      const placedAt = startOfTodayInAppTz();
      const min = current.leadTimeBusinessDaysMin;
      const max = current.leadTimeBusinessDaysMax;
      const hasLeadTime =
        min != null && max != null && min >= 0 && max >= min;

      let deliveryFields: {
        deliveryDate?: Date;
        deliveryDateStart?: Date | null;
        leadTime?: number;
        leadTimeBusinessDaysMin?: number | null;
      } = {};

      if (hasLeadTime) {
        const deliveryDateStart = addBusinessDays(placedAt, min);
        const deliveryDateEnd = addBusinessDays(placedAt, max);
        const isRange = min !== max;
        deliveryFields = {
          deliveryDate: deliveryDateEnd,
          deliveryDateStart: isRange ? deliveryDateStart : null,
          leadTime: businessDaysFrom(placedAt, deliveryDateEnd),
          leadTimeBusinessDaysMin: isRange ? min : null,
        };
      }

      // Track which line items have been processed (those with associated parts)
      const processedLineItemIds = new Set<number>();
      const newOrderLines: Omit<NewOrderLineItem, "orderId">[] = [];

      // Convert quote parts to customer parts and create order line items
      if (quotePartRows.length > 0) {
        for (const quotePart of quotePartRows) {
          try {
            const usesPlaceholder = quotePartUsesPlaceholderCad(
              quotePart.specifications
            );

            // Create a customer part from the quote part
            // First create with null URLs, then copy files and update
            const [customerPart] = await saveLinks(tx, "parts", null, { customerAccountId: quote.customerAccountId }, legacy => tx
              .insert(parts)
              .values({
                ...legacy,
                customerAccountId: quote.customerAccountId,
                partName: quotePart.partName,
                material: quotePart.material || null,
                tolerance: quotePart.tolerance || null,
                finishing: quotePart.finish || null,
                thumbnailUrl: null, // Will be updated after copying
                partFileUrl: null, // Will be updated after copying
                partMeshUrl: null, // Will be updated after copying
                meshConversionStatus: usesPlaceholder
                  ? "skipped"
                  : quotePart.conversionStatus || "pending",
                meshConversionError: quotePart.meshConversionError || null,
                meshConversionJobId: quotePart.meshConversionJobId || null,
                meshConversionStartedAt:
                  quotePart.meshConversionStartedAt || null,
                meshConversionCompletedAt:
                  quotePart.meshConversionCompletedAt || null,
                notes: quotePart.description || null,
              })
              .returning());

            if (!customerPart) {
              throw new Error(
                `Failed to create customer part for quote part: ${quotePart.partName}`
              );
            }

            // Copy CAD files from quote-parts location to parts location
            let newPartFileUrl: string | null = null;
            let newPartMeshUrl: string | null = null;
            let newThumbnailUrl: string | null = null;


            const quotePartVersions = await tx
              .select()
              .from(cadFileVersions)
              .where(
                and(
                  eq(cadFileVersions.entityType, "quote_part"),
                  eq(cadFileVersions.entityId, quotePart.id)
                )
              );
            // Its own revision's folder: revisions often share a file name.
            const currentVersion =
              quotePartVersions.find((version) => version.isCurrentVersion)?.version ?? 1;

            // Copy CAD source file (never copy Settings placeholder into customer parts)
            if (!usesPlaceholder && quotePart.partFileUrl) {
              try {
                const sourceKey = extractS3Key(quotePart.partFileUrl);
                if (sourceKey) {
                  // Extract filename from source key
                  const fileName = sourceKey.split("/").pop() || "cad-file";
                  const destKey = `parts/${customerPart.id}/source/v${currentVersion}/${fileName}`;
                  await copyFile(sourceKey, destKey);
                  newPartFileUrl = destKey;
                }
              } catch (copyError) {
                console.warn(
                  `Failed to copy CAD file for part ${quotePart.partName}, falling back to reference:`,
                  copyError
                );
                newPartFileUrl = quotePart.partFileUrl; // Fall back to reference if copy fails
              }
            }

            // Copy mesh file
            if (!usesPlaceholder && quotePart.partMeshUrl) {
              try {
                const sourceKey = extractS3Key(quotePart.partMeshUrl);
                if (sourceKey) {
                  const fileName = sourceKey.split("/").pop() || "mesh.glb";
                  const destKey = `parts/${customerPart.id}/mesh/${fileName}`;
                  await copyFile(sourceKey, destKey);
                  newPartMeshUrl = destKey;
                }
              } catch (copyError) {
                console.warn(
                  `Failed to copy mesh file for part ${quotePart.partName}, falling back to reference:`,
                  copyError
                );
                newPartMeshUrl = quotePart.partMeshUrl; // Fall back to reference if copy fails
              }
            }

            // Copy thumbnail
            if (quotePart.thumbnailUrl) {
              try {
                const sourceKey = extractS3Key(quotePart.thumbnailUrl);
                if (sourceKey) {
                  const fileName =
                    sourceKey.split("/").pop() || "thumbnail.png";
                  const destKey = `parts/${customerPart.id}/thumbnails/${fileName}`;
                  await copyFile(sourceKey, destKey);
                  newThumbnailUrl = destKey;
                }
              } catch (copyError) {
                console.warn(
                  `Failed to copy thumbnail for part ${quotePart.partName}, falling back to reference:`,
                  copyError
                );
                newThumbnailUrl = quotePart.thumbnailUrl; // Fall back to reference if copy fails
              }
            }

            // Update part with new URLs
            await tx
              .update(parts)
              .set({
                partFileUrl: newPartFileUrl,
                partMeshUrl: newPartMeshUrl,
                thumbnailUrl: newThumbnailUrl,
                updatedAt: new Date(),
              })
              .where(eq(parts.id, customerPart.id));

            // Copy CAD version history from quote_part to part
            if (quotePartVersions.length > 0) {
              for (const version of quotePartVersions) {
                try {
                  // Copy the versioned CAD file
                  const sourceKey = version.s3Key;
                  const fileName =
                    sourceKey.split("/").pop() || version.fileName;
                  const destKey = `parts/${customerPart.id}/source/v${version.version}/${fileName}`;

                  await copyFile(sourceKey, destKey);

                  // Create new version record for the part
                  await tx.insert(cadFileVersions).values({
                    entityType: "part",
                    entityId: customerPart.id,
                    version: version.version,
                    isCurrentVersion: version.isCurrentVersion,
                    s3Key: destKey,
                    fileName: version.fileName,
                    fileSize: version.fileSize,
                    contentType: version.contentType,
                    uploadedBy: version.uploadedBy,
                    uploadedByEmail: version.uploadedByEmail,
                    notes: version.notes,
                  });
                } catch (versionCopyError) {
                  console.warn(
                    `Failed to copy version ${version.version} for part ${quotePart.partName}:`,
                    versionCopyError
                  );
                  // Continue with other versions even if one fails
                }
              }
            }

            // Migrate quote part drawings to the new customer part with independent attachments
            const quotePartDrawingRecords = await tx
              .select({
                drawing: quotePartDrawings,
                attachment: attachments,
              })
              .from(quotePartDrawings)
              .innerJoin(
                attachments,
                eq(quotePartDrawings.attachmentId, attachments.id)
              )
              .where(eq(quotePartDrawings.quotePartId, quotePart.id));

            if (quotePartDrawingRecords.length > 0) {
              for (const record of quotePartDrawingRecords) {
                try {
                  const sourceKey = record.attachment.s3Key;
                  const fileName =
                    sourceKey.split("/").pop() ||
                    record.attachment.fileName;
                  const destKey = `parts/${customerPart.id}/drawings/${fileName}`;
                  await copyFile(sourceKey, destKey);

                  let newThumbnailS3Key: string | null = null;
                  if (record.attachment.thumbnailS3Key) {
                    const thumbSourceKey = record.attachment.thumbnailS3Key;
                    const thumbFileName =
                      thumbSourceKey.split("/").pop() || "thumbnail.png";
                    const thumbDestKey = `parts/${customerPart.id}/thumbnails/${thumbFileName}`;
                    await copyFile(thumbSourceKey, thumbDestKey);
                    newThumbnailS3Key = thumbDestKey;
                  }

                  const [newAttachment] = await tx
                    .insert(attachments)
                    .values({
                      s3Bucket: record.attachment.s3Bucket,
                      s3Key: destKey,
                      fileName: record.attachment.fileName,
                      contentType: record.attachment.contentType,
                      fileSize: record.attachment.fileSize,
                      thumbnailS3Key: newThumbnailS3Key,
                      source: record.attachment.source ?? "system",
                      documentKind: record.attachment.documentKind,
                    })
                    .returning();

                  await tx.insert(partDrawings).values({
                    partId: customerPart.id,
                    attachmentId: newAttachment.id,
                    version: record.drawing.version,
                  });
                } catch (drawingCopyError) {
                  console.warn(
                    `Failed to copy drawing for part ${quotePart.partName} during conversion:`,
                    drawingCopyError
                  );
                }
              }
            }

            // Find the corresponding line item for this quote part
            const lineItem = lineItems.find(
              (li) => li.quotePartId === quotePart.id
            );

            if (lineItem) {
              // Create order line item with reference to the new customer part
              newOrderLines.push({
                partId: customerPart.id,
                // Use the quote line item's customer-facing label; quote part name
                // remains the underlying CAD identity and is not updated on rename.
                name: lineItem.name?.trim() || quotePart.partName,
                description:
                  lineItem.description || quotePart.description || "",
                quantity: lineItem.quantity,
                unitPrice: lineItem.unitPrice,
                notes: lineItem.notes || null,
              });

              // Mark this line item as processed
              processedLineItemIds.add(lineItem.id);
            }
          } catch (partConversionError) {
            // If any part conversion fails, rollback the entire transaction
            console.error(
              `Failed to convert quote part ${quotePart.partName}:`,
              partConversionError
            );
            throw new Error(
              `Failed to convert part "${quotePart.partName}": ${
                partConversionError instanceof Error
                  ? partConversionError.message
                  : "Unknown error"
              }`
            );
          }
        }
      }

      // Now handle any line items that don't have associated parts
      for (const item of lineItems) {
        if (processedLineItemIds.has(item.id)) continue;
        newOrderLines.push({
          partId: null,
          name: item.name || `Line item from quote ${quote.quoteNumber}`,
          description: item.description || "",
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          notes: item.notes || null,
        });
      }

      // Last, because everyone else who numbers an order waits from here on.
      const [order] = await saveLinks(tx, "orders", null, quote, async legacy => tx
        .insert(orders)
        .values({
          orderNumber: await allocateOrderNumber(tx),
          ...legacy,
          customerAccountId: quote.customerAccountId,
          vendorAccountId: quote.vendorAccountId,
          sourceQuoteId: quoteId,
          status: "Pending",
          ndaRequired: current.ndaRequired,
          totalPrice: calculatedTotal.toFixed(2),
          vendorPay: defaultVendorPay,
          poNumber: normalizePoNumber(options?.poNumber),
          ...deliveryFields,
        })
        .returning());

      // Update quote with converted order ID and status
      // Use atomic check to prevent race condition - only update if not already converted
      const acceptedAt = new Date();
      const updatedQuotes = await tx
        .update(quotes)
        .set({
          convertedToOrderId: order.id,
          status: "Accepted",
          acceptedAt,
          updatedAt: acceptedAt,
        })
        .where(and(eq(quotes.id, quoteId), isNull(quotes.convertedToOrderId)))
        .returning();

      // If no rows were updated, quote was already converted by another request
      if (updatedQuotes.length === 0) {
        throw new Error("Quote has already been converted to an order");
      }

      await tx
        .insert(orderLineItems)
        .values(newOrderLines.map((line) => ({ ...line, orderId: order.id })));

      // Migrate attachments from quote to order
      const quoteAttachmentRecords = await tx
        .select({ attachmentId: quoteAttachments.attachmentId })
        .from(quoteAttachments)
        .where(eq(quoteAttachments.quoteId, quoteId));

      if (quoteAttachmentRecords.length > 0) {
        await tx.insert(orderAttachments).values(
          quoteAttachmentRecords.map((record) => ({
            orderId: order.id,
            attachmentId: record.attachmentId,
          }))
        );
      }

      // Migrate notes from quote to order
      const quoteNotes = await tx
        .select()
        .from(notes)
        .where(
          and(
            eq(notes.entityType, "quote"),
            eq(notes.entityId, quoteId.toString()),
            eq(notes.isArchived, false)
          )
        );

      if (quoteNotes.length > 0) {
        await tx.insert(notes).values(
          quoteNotes.map((note) => ({
            entityType: "order",
            entityId: order.id.toString(),
            content: note.content,
            createdBy: note.createdBy,
            isArchived: false,
          }))
        );
      }

      return { orderId: order.id, orderNumber: order.orderNumber };
    });

    // Log conversion event on quote
    await createEvent({
      entityType: "quote",
      entityId: quoteId.toString(),
      eventType: "quote_converted",
      eventCategory: "system",
      title: "Quote Converted to Order",
      description: `Quote ${quote.quoteNumber} was converted to order ${result.orderNumber}`,
      metadata: {
        quoteNumber: quote.quoteNumber,
        orderId: result.orderId,
        orderNumber: result.orderNumber,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    // Log creation event on order
    await createEvent({
      entityType: "order",
      entityId: result.orderId.toString(),
      eventType: "order_created",
      eventCategory: "system",
      title: "Order Created",
      description: options?.viaCustomerPo
        ? `Quote ${quote.quoteNumber} accepted via customer PO`
        : `Quote ${quote.quoteNumber} accepted`,
      metadata: {
        orderNumber: result.orderNumber,
        sourceQuoteId: quoteId,
        quoteNumber: quote.quoteNumber,
        customerAccountId: quote.customerAccountId,
        vendorAccountId: quote.vendorAccountId,
        initialStatus: "Pending",
        ...(options?.poNumber
          ? { poNumber: normalizePoNumber(options.poNumber) }
          : {}),
        ...(options?.viaCustomerPo ? { viaCustomerPo: true } : {}),
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    if (options?.viaCustomerPo) {
      const poLabel = normalizePoNumber(options.poNumber) || "unknown";
      await createEvent({
        entityType: "order",
        entityId: result.orderId.toString(),
        eventType: "customer_po_received",
        eventCategory: "system",
        title: "Customer PO Received",
        description: `Quote ${quote.quoteNumber} accepted via customer PO ${poLabel}`,
        metadata: {
          quoteNumber: quote.quoteNumber,
          quoteId,
          orderNumber: result.orderNumber,
          poNumber: normalizePoNumber(options.poNumber),
          attachmentId: options.customerPoAttachmentId ?? null,
        },
        userId: context?.userId,
        userEmail: context?.userEmail,
      });
      await createEvent({
        entityType: "quote",
        entityId: quoteId.toString(),
        eventType: "customer_po_received",
        eventCategory: "system",
        title: "Customer PO Received",
        description: `Accepted via customer PO ${poLabel}; converted to order ${result.orderNumber}`,
        metadata: {
          quoteNumber: quote.quoteNumber,
          orderId: result.orderId,
          orderNumber: result.orderNumber,
          poNumber: normalizePoNumber(options.poNumber),
          attachmentId: options.customerPoAttachmentId ?? null,
        },
        userId: context?.userId,
        userEmail: context?.userEmail,
      });
    }

    const { tryAutoFillBlankCustomerFromQuoteCheckout } = await import(
      "~/lib/stripe/checkout-addresses.server"
    );
    if (quote.customerAccountId) {
      await tryAutoFillBlankCustomerFromQuoteCheckout({
        quoteId,
        customerId: quote.customerAccountId,
        orderId: result.orderId,
        eventContext: {
          userId: context?.userId,
          userEmail: context?.userEmail,
        },
      });
    }

    return {
      success: true,
      orderId: result.orderId,
      orderNumber: result.orderNumber,
    };
  } catch (error) {
    if (error instanceof QuoteRefusal) return { success: false, error: error.message };
    console.error("Error converting quote to order:", error);
    return { success: false, error: "Failed to convert quote to order" };
  }
}

/** Best effort, once the part is saved: a queue that is down must not fail the quote. */
async function startMeshConversion(quotePartId: string, partFileUrl: string) {
  try {
    await triggerQuotePartMeshConversion(quotePartId, partFileUrl);
  } catch (error) {
    console.error(`Failed to start the mesh conversion of quote part ${quotePartId}:`, error);
  }
}

export async function duplicateQuote(
  quoteId: number,
  context?: QuoteEventContext
): Promise<{
  success: boolean;
  quoteId?: number;
  quoteNumber?: string;
  error?: string;
}> {
  try {
    const quote = await getQuote(quoteId);
    if (!quote) {
      return { success: false, error: "Quote not found" };
    }

    const includeAttachments = await isFeatureEnabled(
      FEATURE_FLAGS.DUPLICATE_INCLUDE_ATTACHMENTS
    );

    const result = await db.transaction(async (tx) => {
      // Create the new quote record
      await lockQuoteNumbers(tx);
      const [newQuote] = await saveLinks(tx, "quotes", null, quote, legacy => insertWithNextQuoteNumber(tx, quoteNumber => tx
        .insert(quotes)
        .values({
          quoteNumber,
          ...legacy,
          customerAccountId: quote.customerAccountId,
          vendorAccountId: quote.vendorAccountId,
          status: "RFQ",
          expirationDays: quote.expirationDays,
          subtotal: quote.subtotal,
          total: quote.total,
          createdById: context?.userId || quote.createdById,
          // Reset all date and status fields
          validUntil: null,
          sentAt: null,
          acceptedAt: null,
          expiredAt: null,
          archivedAt: null,
          convertedToOrderId: null,
          rejectionReason: null,
          leadTimeBusinessDaysMin: quote.leadTimeBusinessDaysMin,
          leadTimeBusinessDaysMax: quote.leadTimeBusinessDaysMax,
          estimatedDeliveryDateStart: null,
          estimatedDeliveryDateEnd: null,
          ndaRequired: quote.ndaRequired,
          isArchived: false,
        })
        .onConflictDoNothing({ target: quotes.quoteNumber })
        .returning()));

      if (
        newQuote.leadTimeBusinessDaysMin != null &&
        newQuote.leadTimeBusinessDaysMax != null
      ) {
        const today = startOfTodayInAppTz();
        const start = addBusinessDays(today, newQuote.leadTimeBusinessDaysMin);
        const end = addBusinessDays(today, newQuote.leadTimeBusinessDaysMax);
        await tx
          .update(quotes)
          .set({
            estimatedDeliveryDateStart: start,
            estimatedDeliveryDateEnd: end,
          })
          .where(eq(quotes.id, newQuote.id));
      }

      // The source's conversion job finishes the source only, so these need their own.
      const toConvert: { id: string; partFileUrl: string }[] = [];

      // Map old quote part IDs to new quote part IDs for line item linking
      const partIdMap = new Map<string, string>();

      // Duplicate quote parts
      if (quote.parts && quote.parts.length > 0) {
        for (const sourcePart of quote.parts) {
          const converting = hasPendingMeshConversion(sourcePart);
          const [newPart] = await tx
            .insert(quoteParts)
            .values({
              quoteId: newQuote.id,
              partNumber: sourcePart.partNumber,
              partName: sourcePart.partName,
              description: sourcePart.description,
              material: sourcePart.material,
              finish: sourcePart.finish,
              tolerance: sourcePart.tolerance,
              specifications: sourcePart.specifications,
              // URLs will be updated after copying files
              thumbnailUrl: null,
              partFileUrl: null,
              partMeshUrl: null,
              conversionStatus: converting ? "pending" : sourcePart.conversionStatus || "pending",
              meshConversionError: sourcePart.meshConversionError,
              meshConversionJobId: null,
              meshConversionStartedAt: null,
              meshConversionCompletedAt: null,
            })
            .returning();

          partIdMap.set(sourcePart.id, newPart.id);

          const usesPlaceholder = quotePartUsesPlaceholderCad(
            sourcePart.specifications
          );


          // Copy CAD source file (placeholder preview uses global Settings; no per-part copy)
          let newPartFileUrl: string | null = null;
          if (!usesPlaceholder && sourcePart.partFileUrl) {
            try {
              const sourceKey = extractS3Key(sourcePart.partFileUrl);
              if (sourceKey) {
                const fileName = sourceKey.split("/").pop() || "cad-file";
                const destKey = `quote-parts/${newPart.id}/source/${fileName}`;
                await copyFile(sourceKey, destKey);
                newPartFileUrl = destKey;
              }
            } catch (copyError) {
              console.warn(
                `Failed to copy CAD file for part ${sourcePart.partName}:`,
                copyError
              );
              newPartFileUrl = null;
            }
          }

          // Copy mesh file
          let newPartMeshUrl: string | null = null;
          if (!usesPlaceholder && sourcePart.partMeshUrl) {
            try {
              const sourceKey = extractS3Key(sourcePart.partMeshUrl);
              if (sourceKey) {
                const fileName = sourceKey.split("/").pop() || "mesh.glb";
                const destKey = `quote-parts/${newPart.id}/mesh/${fileName}`;
                await copyFile(sourceKey, destKey);
                newPartMeshUrl = destKey;
              }
            } catch (copyError) {
              console.warn(
                `Failed to copy mesh file for part ${sourcePart.partName}:`,
                copyError
              );
              newPartMeshUrl = null;
            }
          }

          // Copy thumbnail
          let newThumbnailUrl: string | null = null;
          if (sourcePart.thumbnailUrl) {
            try {
              const sourceKey = extractS3Key(sourcePart.thumbnailUrl);
              if (sourceKey) {
                const fileName =
                  sourceKey.split("/").pop() || "thumbnail.png";
                const destKey = `quote-parts/${newPart.id}/thumbnails/${fileName}`;
                await copyFile(sourceKey, destKey);
                newThumbnailUrl = destKey;
              }
            } catch (copyError) {
              console.warn(
                `Failed to copy thumbnail for part ${sourcePart.partName}:`,
                copyError
              );
              newThumbnailUrl = null;
            }
          }

          // Update the new part with copied file URLs
          await tx
            .update(quoteParts)
            .set({
              partFileUrl: newPartFileUrl,
              partMeshUrl: newPartMeshUrl,
              thumbnailUrl: newThumbnailUrl,
              updatedAt: new Date(),
            })
            .where(eq(quoteParts.id, newPart.id));
          if (converting && newPartFileUrl) {
            toConvert.push({ id: newPart.id, partFileUrl: newPartFileUrl });
          }

          // Copy CAD version history
          const sourceVersions = await tx
            .select()
            .from(cadFileVersions)
            .where(
              and(
                eq(cadFileVersions.entityType, "quote_part"),
                eq(cadFileVersions.entityId, sourcePart.id)
              )
            );

          if (sourceVersions.length > 0) {
            for (const version of sourceVersions) {
              try {
                const sourceKey = version.s3Key;
                const fileName =
                  sourceKey.split("/").pop() || version.fileName;
                const destKey = `quote-parts/${newPart.id}/source/v${version.version}/${fileName}`;
                await copyFile(sourceKey, destKey);

                await tx.insert(cadFileVersions).values({
                  entityType: "quote_part",
                  entityId: newPart.id,
                  version: version.version,
                  isCurrentVersion: version.isCurrentVersion,
                  s3Key: destKey,
                  fileName: version.fileName,
                  fileSize: version.fileSize,
                  contentType: version.contentType,
                  uploadedBy: version.uploadedBy,
                  uploadedByEmail: version.uploadedByEmail,
                  notes: version.notes,
                });
              } catch (versionCopyError) {
                console.warn(
                  `Failed to copy version ${version.version} for part ${sourcePart.partName}:`,
                  versionCopyError
                );
              }
            }
          }

          // Copy part drawings with independent attachment records (no shared refs)
          const sourceDrawingsWithAttachments = await tx
            .select({
              drawing: quotePartDrawings,
              attachment: attachments,
            })
            .from(quotePartDrawings)
            .innerJoin(
              attachments,
              eq(quotePartDrawings.attachmentId, attachments.id)
            )
            .where(eq(quotePartDrawings.quotePartId, sourcePart.id));

          for (const { drawing, attachment } of sourceDrawingsWithAttachments) {
            try {
              const sourceKey = attachment.s3Key;
              const fileName =
                sourceKey.split("/").pop() || attachment.fileName;
              const destKey = `quote-parts/${newPart.id}/drawings/${fileName}`;
              await copyFile(sourceKey, destKey);

              let newThumbnailS3Key: string | null = null;
              if (attachment.thumbnailS3Key) {
                const thumbSourceKey = attachment.thumbnailS3Key;
                const thumbFileName =
                  thumbSourceKey.split("/").pop() || "thumbnail.png";
                const thumbDestKey = `quote-parts/${newPart.id}/drawings/${thumbFileName}`;
                await copyFile(thumbSourceKey, thumbDestKey);
                newThumbnailS3Key = thumbDestKey;
              }

              const [newAttachment] = await tx
                .insert(attachments)
                .values({
                  s3Bucket: attachment.s3Bucket,
                  s3Key: destKey,
                  fileName: attachment.fileName,
                  contentType: attachment.contentType,
                  fileSize: attachment.fileSize,
                  thumbnailS3Key: newThumbnailS3Key,
                  source: attachment.source ?? "system",
                  documentKind: attachment.documentKind,
                })
                .returning();

              await tx.insert(quotePartDrawings).values({
                quotePartId: newPart.id,
                attachmentId: newAttachment.id,
                version: drawing.version,
              });
            } catch (drawingCopyError) {
              console.warn(
                `Failed to copy drawing for part ${sourcePart.partName}:`,
                drawingCopyError
              );
            }
          }
        }
      }

      // Duplicate line items
      if (quote.lineItems && quote.lineItems.length > 0) {
        for (const item of quote.lineItems) {
          const newQuotePartId = item.quotePartId
            ? partIdMap.get(item.quotePartId) || null
            : null;

          await tx.insert(quoteLineItems).values({
            quoteId: newQuote.id,
            quotePartId: newQuotePartId,
            name: item.name,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            totalPrice: item.totalPrice,
            leadTimeDays: item.leadTimeDays,
            description: item.description,
            // Exclude notes
            notes: null,
            sortOrder: item.sortOrder,
          });
        }
      }

      // Duplicate quote-level attachments when feature flag is enabled
      if (includeAttachments) {
        const sourceQuoteAttachments = await tx
          .select({
            attachment: attachments,
          })
          .from(quoteAttachments)
          .innerJoin(
            attachments,
            eq(quoteAttachments.attachmentId, attachments.id)
          )
          .where(eq(quoteAttachments.quoteId, quoteId));

        for (const { attachment } of sourceQuoteAttachments) {
          try {
            const sourceKey = attachment.s3Key;
            const fileName =
              sourceKey.split("/").pop() || attachment.fileName;
            const destKey = `quotes/${newQuote.id}/attachments/${fileName}`;
            await copyFile(sourceKey, destKey);

            let newThumbnailS3Key: string | null = null;
            if (attachment.thumbnailS3Key) {
              const thumbSourceKey = attachment.thumbnailS3Key;
              const thumbFileName =
                thumbSourceKey.split("/").pop() || "thumbnail.png";
              const thumbDestKey = `quotes/${newQuote.id}/attachments/${thumbFileName}`;
              await copyFile(thumbSourceKey, thumbDestKey);
              newThumbnailS3Key = thumbDestKey;
            }

            const [newAttachment] = await tx
              .insert(attachments)
              .values({
                s3Bucket: attachment.s3Bucket,
                s3Key: destKey,
                fileName: attachment.fileName,
                contentType: attachment.contentType,
                fileSize: attachment.fileSize,
                thumbnailS3Key: newThumbnailS3Key,
                source: attachment.source ?? "system",
                documentKind: attachment.documentKind,
              })
              .returning();

            await tx.insert(quoteAttachments).values({
              quoteId: newQuote.id,
              attachmentId: newAttachment.id,
            });
          } catch (quoteAttachmentCopyError) {
            console.warn(
              "Failed to copy quote attachment:",
              quoteAttachmentCopyError
            );
          }
        }
      }

      return { quoteId: newQuote.id, quoteNumber: newQuote.quoteNumber, toConvert };
    });

    // Only create event log entries after duplication has fully succeeded
    if (!result?.quoteId || !result?.quoteNumber) {
      return { success: false, error: "Failed to duplicate quote" };
    }
    for (const part of result.toConvert) {
      await startMeshConversion(part.id, part.partFileUrl);
    }

    await createEvent({
      entityType: "quote",
      entityId: quoteId.toString(),
      eventType: "quote_duplicated",
      eventCategory: "system",
      title: "Quote Duplicated",
      description: `Quote ${quote.quoteNumber} was duplicated as ${result.quoteNumber}`,
      metadata: {
        sourceQuoteId: quoteId,
        sourceQuoteNumber: quote.quoteNumber,
        newQuoteId: result.quoteId,
        newQuoteNumber: result.quoteNumber,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    await createEvent({
      entityType: "quote",
      entityId: result.quoteId.toString(),
      eventType: "quote_created",
      eventCategory: "system",
      title: "Quote Created (Duplicate)",
      description: `Duplicated from quote ${quote.quoteNumber}`,
      metadata: {
        sourceQuoteId: quoteId,
        sourceQuoteNumber: quote.quoteNumber,
        newQuoteNumber: result.quoteNumber,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    return {
      success: true,
      quoteId: result.quoteId,
      quoteNumber: result.quoteNumber,
    };
  } catch (error) {
    console.error("Error duplicating quote:", error);
    return { success: false, error: "Failed to duplicate quote" };
  }
}

/** Lock the quote first, so two edits at once cannot each miss the other's line. */
export async function recalculateQuoteTotals(tx: Tx, quoteId: number): Promise<{
  subtotal: number;
  total: number;
}> {
  await tx.select({ id: quotes.id }).from(quotes).where(eq(quotes.id, quoteId)).for("update");
  const lineItems = await tx
    .select()
    .from(quoteLineItems)
    .where(
      and(
        eq(quoteLineItems.quoteId, quoteId),
        eq(quoteLineItems.isArchived, false),
      ),
    );

  const subtotal = sumMoney(lineItems.map((item) => parseFloat(item.totalPrice || "0")));

  // Total is same as subtotal - tax handled by financial platform
  const total = subtotal;

  // Update the quote with calculated totals
  await tx
    .update(quotes)
    .set({
      subtotal: subtotal.toFixed(2),
      total: total.toFixed(2),
      updatedAt: new Date(),
    })
    .where(eq(quotes.id, quoteId));

  return { subtotal, total };
}

export async function calculateQuoteTotals(quoteId: number): Promise<{
  subtotal: number;
  total: number;
} | null> {
  try {
    return await db.transaction((tx) => recalculateQuoteTotals(tx, quoteId));
  } catch (error) {
    console.error("Error calculating quote totals:", error);
    return null;
  }
}

export async function checkAndUpdateExpiredQuotes(): Promise<number> {
  try {
    const now = new Date();
    const overdue = and(eq(quotes.status, "Sent"), lte(quotes.validUntil, now));

    // One statement: a quote someone is accepting is checked again once they
    // are done. Locked in order, so two sweeps cannot deadlock.
    const expiredQuotes = await db
      .update(quotes)
      .set({
        status: "Expired",
        expiredAt: now,
        updatedAt: now,
      })
      .where(
        and(
          overdue,
          inArray(
            quotes.id,
            db.select({ id: quotes.id }).from(quotes).where(overdue).orderBy(quotes.id).for("update"),
          ),
        ),
      )
      .returning();

    for (const quote of expiredQuotes) {
      // Log expiration event
      await createEvent({
        entityType: "quote",
        entityId: quote.id.toString(),
        eventType: "quote_expired",
        eventCategory: "system",
        title: "Quote Expired",
        description: `Quote ${quote.quoteNumber} has expired`,
        metadata: {
          quoteNumber: quote.quoteNumber,
          validUntil: quote.validUntil,
        },
      });
    }

    return expiredQuotes.length;
  } catch (error) {
    console.error("Error checking expired quotes:", error);
    return 0;
  }
}

export type NewQuotePart = {
  file?: Buffer;
  fileName?: string;
  partName: string;
  material?: string;
  tolerances?: string;
  surfaceFinish?: string;
  quantity: number;
  notes?: string;
  drawings?: Array<{ buffer: Buffer; fileName: string }>;
  /** When no CAD file: drawing-only line uses placeholder CAD/mesh from settings */
  mode?: "cad" | "drawing_only" | "cad_with_drawings";
};

/** The files decide what kind of part it is when the form does not say. */
function newPartMode(part: NewQuotePart): NonNullable<NewQuotePart["mode"]> {
  if (part.mode) return part.mode;
  const hasDrawings = !!part.drawings && part.drawings.length > 0;
  if (part.file && part.fileName) return hasDrawings ? "cad_with_drawings" : "cad";
  return hasDrawings ? "drawing_only" : "cad";
}

/** Why these parts cannot be quoted; null when they can. */
export function newPartsProblem(partsData: readonly NewQuotePart[]): string | null {
  for (const [i, part] of partsData.entries()) {
    if (!Number.isInteger(part.quantity) || part.quantity <= 0) {
      return `Quantity of "${part.partName || `Part ${i + 1}`}" must be a whole number of 1 or more`;
    }
    if (newPartMode(part) === "drawing_only" && !part.drawings?.length) {
      return "Drawing-only parts require at least one PDF or image drawing file";
    }
  }
  return null;
}

export async function createQuoteWithParts(
  quoteData: QuoteInput,
  partsData: NewQuotePart[],
  context?: QuoteEventContext
): Promise<{ success: boolean; quoteId?: number; error?: string }> {
  // Files go up first and the rows are written together afterwards, so a
  // refused part or a failed upload leaves no half-made quote behind.
  const uploadedKeys: string[] = [];
  const upload = async (file: Parameters<typeof uploadFile>[0]) => {
    uploadedKeys.push(file.key);
    return uploadFile(file);
  };

  try {
    const problem = newPartsProblem(partsData);
    if (problem) throw new QuoteRefusal(problem);

    const newParts = partsData.map((part, i) => {
      const resolvedMode = newPartMode(part);
      return {
        id: crypto.randomUUID(),
        partName: part.partName || `Part ${i + 1}`,
        partNumber: `PART-${Date.now()}-${i}`,
        material: part.material || null,
        finish: part.surfaceFinish || null,
        tolerance: part.tolerances || null,
        partFileUrl: null as string | null,
        conversionStatus: "pending" as const,
        specifications: {
          tolerances: part.tolerances,
          notes: part.notes,
          primarySource:
            resolvedMode === "drawing_only"
              ? "drawing_only"
              : resolvedMode === "cad_with_drawings"
                ? "mixed"
                : "cad",
        },
      };
    });

    const newDrawings: {
      quotePartId: string;
      attachment: typeof attachments.$inferInsert;
    }[] = [];

    for (const [i, part] of partsData.entries()) {
      const quotePart = newParts[i];

      if (part.file && part.fileName) {
        const timestamp = Date.now();
        const randomString = crypto.randomBytes(8).toString("hex");
        const sanitizedFileName = part.fileName
          .replace(/\s+/g, "-")
          .replace(/[^a-zA-Z0-9._-]/g, "");
        const key = `quote-parts/${quotePart.id}/source/${timestamp}-${randomString}-${sanitizedFileName}`;

        const uploadResult = await upload({
          key,
          buffer: part.file,
          contentType: "application/octet-stream",
          fileName: part.fileName,
        });
        quotePart.partFileUrl = uploadResult.key;
      }

      // Upload technical drawings if provided
      for (const drawing of part.drawings ?? []) {
        const timestamp = Date.now();
        const randomString = crypto.randomBytes(8).toString("hex");
        const sanitizedFileName = drawing.fileName
          .replace(/\s+/g, "-")
          .replace(/[^a-zA-Z0-9._-]/g, "");
        const contentType = contentTypeForDrawingFileName(drawing.fileName);
        const key = `quote-parts/${quotePart.id}/drawings/${timestamp}-${randomString}-${sanitizedFileName}`;

        const uploadResult = await upload({
          key,
          buffer: drawing.buffer,
          contentType,
          fileName: sanitizedFileName,
        });

        // Generate thumbnail for PDFs
        let thumbnailS3Key: string | null = null;
        if (isPdfFile(contentType, drawing.fileName)) {
          try {
            const thumbnail = await generatePdfThumbnail(
              drawing.buffer,
              200,
              200
            );
            const thumbnailKey = `quote-parts/${quotePart.id}/drawings/${timestamp}-${randomString}-${sanitizedFileName}.thumb.png`;
            await upload({
              key: thumbnailKey,
              buffer: thumbnail.buffer,
              contentType: "image/png",
              fileName: `${sanitizedFileName}.thumb.png`,
            });
            thumbnailS3Key = thumbnailKey;
          } catch (thumbnailError) {
            console.error(
              "Failed to generate PDF thumbnail:",
              thumbnailError
            );
          }
        }

        const s3Bucket = getEnv("S3_BUCKET");
        if (!s3Bucket) {
          throw new Error("S3_BUCKET environment variable is not configured");
        }

        newDrawings.push({
          quotePartId: quotePart.id,
          attachment: {
            s3Bucket,
            s3Key: uploadResult.key,
            fileName: drawing.fileName,
            contentType,
            fileSize: drawing.buffer.length,
            thumbnailS3Key,
            source: "user_upload",
          },
        });
      }
    }

    const quote = await db.transaction(async (tx) => {
      const newQuote = await insertQuote(tx, quoteData, context);

      for (const [i, part] of partsData.entries()) {
        await tx.insert(quoteParts).values({ ...newParts[i], quoteId: newQuote.id });
        await tx.insert(quoteLineItems).values({
          quoteId: newQuote.id,
          quotePartId: newParts[i].id,
          name: part.partName,
          quantity: part.quantity,
          unitPrice: "0",
          totalPrice: "0",
          leadTimeDays: null,
          notes: part.notes || null,
          sortOrder: i,
        });
        await createEvent({
          entityType: "quote",
          entityId: newQuote.id.toString(),
          eventType: "quote_part_created",
          eventCategory: "document",
          title: "Quote Part Added",
          description: `Added part ${newParts[i].partName} to quote`,
          metadata: {
            partName: newParts[i].partName,
            quoteId: newQuote.id,
            material: part.material,
            tolerances: part.tolerances,
            surfaceFinish: part.surfaceFinish,
          },
          userId: context?.userId,
          userEmail: context?.userEmail,
        }, tx);
      }

      for (const { quotePartId, attachment } of newDrawings) {
        const [saved] = await tx.insert(attachments).values(attachment).returning();
        await tx.insert(quotePartDrawings).values({
          quotePartId,
          attachmentId: saved.id,
          version: 1,
        });
      }
      return newQuote;
    });
    // The quote owns them now.
    uploadedKeys.length = 0;

    for (const [i, part] of partsData.entries()) {
      const { id, partFileUrl } = newParts[i];
      if (partFileUrl) {
        await startMeshConversion(id, partFileUrl);
      } else if (part.drawings && part.drawings.length > 0) {
        try {
          await ensureDrawingOnlyQuotePartAssets(id, {
            primaryDrawingBuffer: part.drawings[0].buffer,
            primaryDrawingFileName: part.drawings[0].fileName,
          });
        } catch (error) {
          console.error(`Failed to prepare the preview of quote part ${id}:`, error);
        }
      }
    }

    return { success: true, quoteId: quote.id };
  } catch (error) {
    console.error("Error creating quote with parts:", error);
    await Promise.allSettled(uploadedKeys.map((key) => deleteFile(key)));
    return {
      success: false,
      error: error instanceof QuoteRefusal ? error.message : "Failed to create quote",
    };
  }
}

export async function createQuotePart(
  quoteId: number,
  partData: {
    partNumber: string;
    partName: string;
    description?: string;
    material?: string;
    finish?: string;
    specifications?: Record<string, unknown> | null;
  },
  context?: QuoteEventContext
): Promise<QuotePart | null> {
  try {
    const [newPart] = await db
      .insert(quoteParts)
      .values({
        quoteId,
        ...partData,
      })
      .returning();

    // Log event
    await createEvent({
      entityType: "quote",
      entityId: quoteId.toString(),
      eventType: "quote_part_added",
      eventCategory: "system",
      title: "Part Added to Quote",
      description: `Part ${partData.partNumber} - ${partData.partName} was added`,
      metadata: {
        partId: newPart.id,
        partNumber: partData.partNumber,
        partName: partData.partName,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    return newPart;
  } catch (error) {
    console.error("Error creating quote part:", error);
    return null;
  }
}

export async function updateQuotePart(
  partId: string,
  updates: Partial<{
    partNumber: string;
    partName: string;
    description: string;
    material: string;
    finish: string;
    tolerance: string;
    specifications: Record<string, unknown>;
  }>,
  context?: QuoteEventContext
): Promise<QuotePart | null> {
  try {
    const [updatedPart] = await db
      .update(quoteParts)
      .set({
        ...updates,
        updatedAt: new Date(),
      })
      .where(eq(quoteParts.id, partId))
      .returning();

    // Log event
    await createEvent({
      entityType: "quote",
      entityId: updatedPart.quoteId.toString(),
      eventType: "quote_part_updated",
      eventCategory: "system",
      title: "Quote Part Updated",
      description: `Part ${updatedPart.partNumber} was updated`,
      metadata: {
        partId,
        updates,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    return updatedPart;
  } catch (error) {
    console.error("Error updating quote part:", error);
    return null;
  }
}

export async function deleteQuotePart(
  partId: string,
  context?: QuoteEventContext
): Promise<boolean> {
  try {
    // Get part info before deletion
    const [part] = await db
      .select()
      .from(quoteParts)
      .where(eq(quoteParts.id, partId));

    if (!part) {
      return false;
    }

    // Delete associated line items first
    await db
      .delete(quoteLineItems)
      .where(eq(quoteLineItems.quotePartId, partId));

    // Delete the part
    await db.delete(quoteParts).where(eq(quoteParts.id, partId));

    // Log event
    await createEvent({
      entityType: "quote",
      entityId: part.quoteId.toString(),
      eventType: "quote_part_deleted",
      eventCategory: "system",
      title: "Quote Part Deleted",
      description: `Part ${part.partNumber} was deleted`,
      metadata: {
        partId,
        partNumber: part.partNumber,
        partName: part.partName,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    return true;
  } catch (error) {
    console.error("Error deleting quote part:", error);
    return false;
  }
}

// Quote Line Items Management
export async function createQuoteLineItem(
  quoteId: number,
  itemData: {
    quotePartId?: string;
    name?: string;
    quantity: number;
    unitPrice: number;
    leadTimeDays?: number;
    description?: string;
    notes?: string;
    sortOrder?: number;
  },
  context?: QuoteEventContext
): Promise<QuoteLineItem | null> {
  try {
    if (itemData.quotePartId && itemData.unitPrice < 0) {
      console.error(
        "createQuoteLineItem: part-linked line items cannot have negative unit price"
      );
      return null;
    }

    const totalPrice = roundMoney(itemData.quantity * itemData.unitPrice).toFixed(2);

    const newItem = await db.transaction(async (tx) => {
      await lockEditableQuote(tx, quoteId);
      const [item] = await tx
        .insert(quoteLineItems)
        .values({
          quoteId,
          quotePartId: itemData.quotePartId || null,
          name: itemData.name || null,
          quantity: itemData.quantity,
          unitPrice: roundMoney(itemData.unitPrice).toFixed(2),
          totalPrice,
          leadTimeDays: itemData.leadTimeDays || null,
          description: itemData.description || null,
          notes: itemData.notes || null,
          sortOrder: itemData.sortOrder || 0,
        })
        .returning();
      await recalculateQuoteTotals(tx, quoteId);
      return item;
    });

    // Get part name if applicable
    let partName = "Unknown Part";
    if (itemData.quotePartId) {
      const [quotePart] = await db
        .select()
        .from(quoteParts)
        .where(eq(quoteParts.id, itemData.quotePartId))
        .limit(1);

      if (quotePart) {
        partName = quotePart.partName;
      }
    }

    // Log event
    await createEvent({
      entityType: "quote",
      entityId: quoteId.toString(),
      eventType: "quote_line_item_added",
      eventCategory: "financial",
      title: "Line Item Added",
      description: `Added ${partName}`,
      metadata: {
        lineItemId: newItem.id,
        partName,
        quantity: itemData.quantity,
        unitPrice: newItem.unitPrice,
        totalPrice: newItem.totalPrice,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    return newItem;
  } catch (error) {
    console.error("Error creating quote line item:", error);
    return null;
  }
}

export async function updateQuoteLineItem(
  itemId: number,
  updates: Partial<{
    quantity: number;
    unitPrice: number;
    leadTimeDays: number;
    description: string;
    notes: string;
    name: string;
    sortOrder: number;
  }>,
  context?: QuoteEventContext
): Promise<QuoteLineItem | null> {
  try {
    // Get current item to get quoteId
    const [found] = await db
      .select({ quoteId: quoteLineItems.quoteId })
      .from(quoteLineItems)
      .where(eq(quoteLineItems.id, itemId));

    if (!found) {
      return null;
    }

    const result = await db.transaction(async (tx) => {
      await lockEditableQuote(tx, found.quoteId);
      const [currentItem] = await tx
        .select()
        .from(quoteLineItems)
        .where(eq(quoteLineItems.id, itemId));
      if (!currentItem) return null;

      const quantity = updates.quantity ?? currentItem.quantity;
      const unitPrice =
        updates.unitPrice !== undefined
          ? updates.unitPrice
          : parseFloat(currentItem.unitPrice || "0");

      if (currentItem.quotePartId != null && unitPrice < 0) {
        console.error(
          "updateQuoteLineItem: part-linked line items cannot have negative unit price"
        );
        return null;
      }

      // Reprice only when the price or quantity changes: a quoted total need
      // not equal quantity x the rounded unit price.
      const totalPrice =
        updates.unitPrice === undefined && quantity === currentItem.quantity
          ? currentItem.totalPrice
          : roundMoney(quantity * unitPrice).toFixed(2);

      const [updatedItem] = await tx
        .update(quoteLineItems)
        .set({
          ...updates,
          unitPrice:
            updates.unitPrice !== undefined
              ? roundMoney(updates.unitPrice).toFixed(2)
              : undefined,
          totalPrice,
          updatedAt: new Date(),
        })
        .where(eq(quoteLineItems.id, itemId))
        .returning();
      await recalculateQuoteTotals(tx, currentItem.quoteId);
      return { currentItem, updatedItem };
    });
    if (!result) return null;
    const { currentItem, updatedItem } = result;

    // Get part name if applicable
    let partName = "Unknown Part";
    if (currentItem.quotePartId) {
      const [quotePart] = await db
        .select()
        .from(quoteParts)
        .where(eq(quoteParts.id, currentItem.quotePartId))
        .limit(1);

      if (quotePart) {
        partName = quotePart.partName;
      }
    }

    // Log event
    await createEvent({
      entityType: "quote",
      entityId: currentItem.quoteId.toString(),
      eventType: "quote_line_item_updated",
      eventCategory: "financial",
      title: "Line Item Updated",
      description: `Updated ${partName}`,
      metadata: {
        lineItemId: itemId,
        partName,
        updates,
        newTotalPrice: updatedItem.totalPrice,
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    });

    return updatedItem;
  } catch (error) {
    console.error("Error updating quote line item:", error);
    return null;
  }
}

export async function deleteQuoteLineItem(
  itemId: number,
  context?: QuoteEventContext,
  tx?: Tx
): Promise<boolean> {
  const queryClient = tx || db;
  try {
    // Get item info before deletion
    const [item] = await queryClient
      .select()
      .from(quoteLineItems)
      .where(eq(quoteLineItems.id, itemId));

    if (!item) {
      return false;
    }

    const remove = async (inner: Tx) => {
      await lockEditableQuote(inner, item.quoteId);
      await inner.delete(quoteLineItems).where(eq(quoteLineItems.id, itemId));
      await recalculateQuoteTotals(inner, item.quoteId);
    };
    await (tx ? remove(tx) : db.transaction(remove));

    // Get part name if applicable
    let partName = "Unknown Part";
    if (item.quotePartId) {
      const [quotePart] = await queryClient
        .select()
        .from(quoteParts)
        .where(eq(quoteParts.id, item.quotePartId))
        .limit(1);

      if (quotePart) {
        partName = quotePart.partName;
      }
    }

    // Log event
    await createEvent({
      entityType: "quote",
      entityId: item.quoteId.toString(),
      eventType: "quote_line_item_deleted",
      eventCategory: "financial",
      title: "Line Item Deleted",
      description: `Deleted ${partName}`,
      metadata: {
        lineItemId: itemId,
        partName,
        quantity: item.quantity,
        totalPrice: parseFloat(item.totalPrice || "0").toFixed(2),
      },
      userId: context?.userId,
      userEmail: context?.userEmail,
    }, tx);

    return true;
  } catch (error) {
    console.error("Error deleting quote line item:", error);
    if (tx) {
      throw error;
    }
    return false;
  }
}
