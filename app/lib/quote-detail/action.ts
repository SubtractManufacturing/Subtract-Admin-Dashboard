/**
 * The Quote detail action's interface: authenticated request in, Response out.
 *
 * `runQuoteIntent` is the testable core (no Request, no cookies); the route's
 * `action` is a thin adapter around it (see `./action.server.ts`).
 */
import { PART_ASSET_ADMIN_INTENT } from "~/lib/part-asset-admin.shared";
import {
  actorFromAuth,
  badRequest,
  dispatchIntent,
  serverError,
} from "~/lib/route-actions/core";
import { ACCEPTED_QUOTE_ERROR, isQuoteAccepted } from "./acceptance";
import type { QuoteAuth, QuoteCtx, QuoteEntity } from "./context";
import { quoteIntents } from "./intents";
import type { QuoteDeps } from "./ports";

/**
 * What must not change once a quote was accepted: prices, lines, files and who
 * and when it is for. The page hides these, but a tab opened earlier does not.
 */
const LOCKED_BY_ACCEPTANCE: ReadonlySet<unknown> = new Set([
  "updateQuote",
  "updateCustomer",
  "updateVendor",
  "updateEstimatedDelivery",
  "updateValidUntil",
  "addLineItem",
  "promoteLineItemToQuotePart",
  "updateLineItem",
  "archiveLineItem",
  "restoreLineItem",
  "savePriceCalculation",
  "updateQuotePartAttributes",
  "addDrawingToExistingPart",
  "deleteDrawing",
  "uploadAttachment",
  "deleteAttachment",
]);

function isLockedByAcceptance(
  quote: QuoteEntity,
  intent: FormDataEntryValue | null,
  formData: FormData,
): boolean {
  if (!isQuoteAccepted(quote)) return false;
  if (intent === "updateStatus") {
    // An Accepted quote without an order can still be converted.
    return quote.convertedToOrderId !== null || formData.get("status") !== "Accepted";
  }
  if (intent === PART_ASSET_ADMIN_INTENT) {
    return ["deleteCadVersion", "deleteTechnicalDrawing"].includes(
      String(formData.get("operation")),
    );
  }
  return LOCKED_BY_ACCEPTANCE.has(intent);
}

export async function runQuoteIntent(input: {
  quote: QuoteEntity;
  auth: QuoteAuth;
  formData: FormData;
  /** Form `intent`, already defaulted for bare multipart uploads. */
  intent: FormDataEntryValue | null;
  deps: QuoteDeps;
  /** Part-asset admin actions (CAD revisions, thumbnails) are claimed before the table. */
  partAssetAdmin?: (formData: FormData) => Promise<Response | null>;
}): Promise<Response> {
  const { quote, auth, formData, intent, deps } = input;

  const ctx: QuoteCtx = {
    quote,
    auth,
    actor: actorFromAuth(auth),
    entityRef: { type: "quote", id: String(quote.id) },
    deps,
  };

  if (isLockedByAcceptance(quote, intent, formData)) {
    return badRequest(ACCEPTED_QUOTE_ERROR);
  }

  try {
    const claimed = await input.partAssetAdmin?.(formData);
    if (claimed) return claimed;
  } catch (error) {
    console.error("Action error:", error);
    return serverError("An error occurred");
  }

  return dispatchIntent({
    table: quoteIntents,
    intent,
    ctx,
    formData,
    messages: { unknownIntent: "Invalid action", failure: "An error occurred" },
  });
}
