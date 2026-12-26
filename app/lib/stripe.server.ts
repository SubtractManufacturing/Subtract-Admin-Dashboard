import { externalCustomer } from "./organizations/links.server";
import { db } from "./db";
import Stripe from "stripe";
import { getStripeDefaults } from "./developerSettings";
import { getEnv } from "./env.server";

let stripeClient: Stripe | null = null;

export function getStripeClient(): Stripe | null {
  const secretKey = getEnv("STRIPE_SECRET_KEY");
  if (!secretKey) return null;
  if (!stripeClient) {
    stripeClient = new Stripe(secretKey);
  }
  return stripeClient;
}

export function isStripeConfigured(): boolean {
  return !!getEnv("STRIPE_SECRET_KEY");
}

interface CreatePaymentLinkParams {
  quoteId: number;
  quoteNumber: string;
  totalDollars: string;
  /** Customer account uuid (ADR-0013); stored in the payment link metadata. */
  customerId: string | null;
}

interface PaymentLinkResult {
  url: string;
  id: string;
}

export async function createQuotePaymentLink(
  params: CreatePaymentLinkParams
): Promise<PaymentLinkResult> {
  const stripe = getStripeClient();
  if (!stripe)
    throw new Error("Stripe is not configured. Set STRIPE_SECRET_KEY.");

  const defaults = await getStripeDefaults();

  // Number, not parseFloat: "1,200.00" must be refused, not charged as $1.
  const total = params.totalDollars?.trim();
  const amountCents = total ? Math.round(Number(total) * 100) : NaN;
  if (!Number.isFinite(amountCents))
    throw new Error("The quote has no valid total, so a payment link cannot be created. Check its prices and try again.");
  if (amountCents <= 0)
    throw new Error("Quote total must be greater than $0.");

  const ref = params.customerId ? await db.transaction(tx => externalCustomer(tx, params.customerId!)) : null;
  const linkParams: Stripe.PaymentLinkCreateParams = {
    line_items: [
      {
        price_data: {
          currency: "usd",
          unit_amount: amountCents,
          product_data: {
            name: params.quoteNumber,
            description: `Payment for Subtract Manufacturing Quote #${params.quoteNumber}`,
          },
        },
        quantity: 1,
      },
    ],
    automatic_tax: { enabled: false },
    inactive_message:
      "This quote is no longer payable. Please contact Subtract Manufacturing for an updated quote.",
    metadata: {
      quoteId: params.quoteId.toString(),
      quoteNumber: params.quoteNumber,
      ...(ref?.customerId ? { customerId: String(ref.customerId) } : ref?.customerAccountId ? { customerAccountId: ref.customerAccountId } : {}),
    },
  };

  if (defaults.collectBillingAddress) {
    linkParams.billing_address_collection = "required";
  }

  if (defaults.collectShippingAddress) {
    linkParams.shipping_address_collection = {
      allowed_countries: ["US"],
    };
  }

  if (defaults.requirePhone) {
    linkParams.phone_number_collection = { enabled: true };
  }

  if (defaults.limitPayments) {
    linkParams.restrictions = {
      completed_sessions: { limit: defaults.limitPaymentsCount },
    };
  }

  const paymentLink = await stripe.paymentLinks.create(linkParams);

  return { url: paymentLink.url, id: paymentLink.id };
}

export async function deactivateQuotePaymentLink(
  paymentLinkId: string
): Promise<void> {
  const stripe = getStripeClient();
  if (!stripe) throw new Error("Stripe is not configured.");

  await stripe.paymentLinks.update(paymentLinkId, { active: false });
}

/** True when the payment link's total charge equals `totalDollars` (Stripe links are immutable). */
export async function paymentLinkMatchesTotal(
  paymentLinkId: string,
  totalDollars: string
): Promise<boolean> {
  const stripe = getStripeClient();
  if (!stripe) return false;

  const items = await stripe.paymentLinks.listLineItems(paymentLinkId, {
    limit: 100,
  });
  const linkCents = items.data.reduce((sum, i) => sum + i.amount_total, 0);
  return linkCents === Math.round(parseFloat(totalDollars) * 100);
}
