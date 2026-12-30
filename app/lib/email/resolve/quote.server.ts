import { documentCustomer } from "~/lib/document-addresses";
import { extractBillingAddress, extractShippingAddress } from "~/lib/address-utils";
import { getQuote } from "~/lib/quotes";
import type { NormalizedPart, ResolvedTokenMap } from "./types";
import {
  formatCurrency,
  formatDate,
  formatAddress,
  formatPartNames,
  formatPartSpecs,
  formatPartMaterials,
  formatPartQtys,
} from "./formatters";
import {
  addBusinessDays,
  endOfAppCalendarDay,
  formatLeadTimeBusinessDays,
  startOfTodayInAppTz,
} from "~/lib/business-days";
import { formatDateRangeForDisplay } from "~/lib/date-display";
import { parseQuoteCreationMetadata } from "~/lib/quotes/creation-metadata";

/**
 * Resolve all applicable merge tokens for a quote entity.
 *
 * Only tokens with resolvable values are included in the returned map.
 * An absent key means "not available for this quote" — fail-closed validation
 * in the enqueue path will reject the send if a template references an absent key.
 */
export async function resolveQuoteTokens(entityId: string): Promise<ResolvedTokenMap> {
  const quoteId = parseInt(entityId, 10);
  if (!Number.isFinite(quoteId) || quoteId <= 0) {
    throw new Error(`Invalid quote id: ${entityId}`);
  }

  const quote = await getQuote(quoteId);
  if (!quote) {
    throw new Error(`Quote not found: ${quoteId}`);
  }

  const tokens: ResolvedTokenMap = {};

  const intakeMeta = parseQuoteCreationMetadata(quote.creationMetadata);
  if (intakeMeta) {
    const c = intakeMeta.contact;
    if (c.email.trim()) tokens.submissionEmail = c.email.trim();
    if (c.firstName.trim()) tokens.submissionFirstName = c.firstName.trim();
    if (c.lastName.trim()) tokens.submissionLastName = c.lastName.trim();
    const fullName = [c.firstName, c.lastName]
      .map((s) => s.trim())
      .filter(Boolean)
      .join(" ");
    if (fullName) tokens.submissionName = fullName;
    if (c.company.trim()) tokens.submissionCompany = c.company.trim();
    if (c.phone.trim()) tokens.submissionPhone = c.phone.trim();
    if (c.jobTitle.trim()) tokens.submissionJobTitle = c.jobTitle.trim();
    if (intakeMeta.receiptNumber.trim()) {
      tokens.submissionReceiptNumber = intakeMeta.receiptNumber.trim();
    }
    if (intakeMeta.submittedAt.trim()) {
      tokens.submissionSubmittedAt = intakeMeta.submittedAt.trim();
    }
    if (intakeMeta.leadTimePreference.trim()) {
      tokens.submissionLeadTimePreference = intakeMeta.leadTimePreference.trim();
    }
    if (intakeMeta.destinationPostalCode.trim()) {
      tokens.submissionDestinationPostalCode =
        intakeMeta.destinationPostalCode.trim();
    }
    if (intakeMeta.requestedDeliveryDate.trim()) {
      tokens.submissionRequestedDeliveryDate =
        intakeMeta.requestedDeliveryDate.trim();
    }
    if (intakeMeta.poNumber.trim()) tokens.submissionPoNumber = intakeMeta.poNumber.trim();
    const referenceNumber = (intakeMeta.referenceNumber ?? "").trim();
    if (referenceNumber) tokens.submissionReferenceNumber = referenceNumber;
  }

  // ── Document identifiers ────────────────────────────────────────────
  tokens.documentNumber = quote.quoteNumber;
  tokens.quoteNumber = quote.quoteNumber;
  tokens.documentDate = formatDate(quote.createdAt) ?? quote.createdAt.toLocaleDateString();
  tokens.documentStatus = quote.status;

  // ── Money ───────────────────────────────────────────────────────────
  const totalFormatted = formatCurrency(quote.total);
  if (totalFormatted != null) tokens.total = totalFormatted;

  const subtotalFormatted = formatCurrency(quote.subtotal);
  if (subtotalFormatted != null) tokens.subtotal = subtotalFormatted;

  // ── Customer ────────────────────────────────────────────────────────
  const customer = quote.customer && documentCustomer(quote, quote.customer);
  if (customer) {
    tokens.customerName = customer.displayName;

    if (customer.companyName?.trim()) tokens.customerCompanyName = customer.companyName;
    if (customer.email?.trim()) tokens.customerEmail = customer.email;
    if (customer.phone?.trim()) tokens.customerPhone = customer.phone;
    if (customer.paymentTerms?.trim()) tokens.paymentTerms = customer.paymentTerms;

    const billing = formatAddress({ company: customer.companyName, ...extractBillingAddress(customer) });
    if (billing && (!quote.addressSnapshotAt || quote.billingSnapshot)) tokens.billingAddress = billing;

    const shipping = formatAddress({ company: customer.companyName, ...extractShippingAddress(customer) });
    if (shipping && (!quote.addressSnapshotAt || quote.shippingSnapshot)) tokens.shippingAddress = shipping;
  }

  // ── Vendor ──────────────────────────────────────────────────────────
  if (quote.vendor?.displayName) {
    tokens.vendorName = quote.vendor.displayName;
  }

  // ── Parts / Line items ───────────────────────────────────────────────
  const parts = quote.parts ?? [];
  const lineItems = quote.lineItems ?? [];

  if (lineItems.length > 0) {
    tokens.lineItemCount = String(lineItems.length);
  }

  if (parts.length > 0) {
    tokens.partCount = String(parts.length);

    // QuotePart uses `finish` (not `finishing`) — normalize to the DTO field name.
    // Quantity: sum line items linked to each quote part (same part may appear on multiple lines).
    const normalized: NormalizedPart[] = parts.map((p) => {
      const linkedLineItems = lineItems.filter((li) => li.quotePartId === p.id);
      const displayName =
        linkedLineItems.find((li) => li.name?.trim())?.name?.trim() || p.partName;
      const qtySum = linkedLineItems.reduce((sum, li) => sum + li.quantity, 0);
      return {
        // Customer-facing name: line item label wins; quote_parts.part_name is the
        // underlying CAD identity shown as "Part: ..." subtext and is not renamed.
        name: displayName,
        material: p.material,
        tolerance: p.tolerance,
        finishing: p.finish,
        quantity: qtySum,
      };
    });

    const partNames = formatPartNames(normalized);
    if (partNames) tokens.partNames = partNames;

    const partSpecs = formatPartSpecs(normalized);
    if (partSpecs) tokens.partSpecs = partSpecs;

    const partMaterials = formatPartMaterials(normalized);
    if (partMaterials) tokens.partMaterials = partMaterials;

    const partQtys = formatPartQtys(normalized);
    if (partQtys) tokens.partQtys = partQtys;
  } else if (lineItems.length > 0) {
    // Fallback: use line item names when no linked QuoteParts exist (no part-level material).
    const nameItems: NormalizedPart[] = lineItems
      .filter((li) => li.name)
      .map((li) => ({ name: li.name!, quantity: li.quantity }));
    const partNames = formatPartNames(nameItems);
    if (partNames) tokens.partNames = partNames;

    const partQtys = formatPartQtys(nameItems);
    if (partQtys) tokens.partQtys = partQtys;
  }

  // ── Commerce / optional ─────────────────────────────────────────────
  if (quote.stripePaymentLinkUrl?.trim()) {
    tokens.paymentLinkUrl = quote.stripePaymentLinkUrl;
  }

  // Sending starts the validity anew, so on an unsent quote a stored date is
  // left over from before it was revised (see updateQuote).
  const validUntil =
    quote.status === "RFQ" || quote.status === "Draft"
      ? endOfAppCalendarDay(new Date(), quote.expirationDays || 14)
      : quote.validUntil;
  if (validUntil) {
    const formatted = formatDate(validUntil);
    if (formatted) tokens.validUntil = formatted;
  }

  const min = quote.leadTimeBusinessDaysMin;
  const max = quote.leadTimeBusinessDaysMax;
  if (min != null && max != null && min >= 0 && max >= min) {
    const today = startOfTodayInAppTz();
    const start = addBusinessDays(today, min);
    const end = addBusinessDays(today, max);
    const rangeFormatted = formatDateRangeForDisplay(start, end, {
      includeTimeZoneLabel: false,
    });
    if (rangeFormatted) tokens.estimatedDeliveryDate = rangeFormatted;
    tokens.leadTimeBusinessDays = formatLeadTimeBusinessDays(min, max);
  }

  return tokens;
}
