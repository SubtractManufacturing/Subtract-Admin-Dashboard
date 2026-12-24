import type { AddressFields, Customer } from "./organizations/types";
import { extractShippingAddress, isAddressMeaningfullyEmpty, type Address } from "./address-utils";

type AddressSnapshot = {
  addressSnapshotAt?: Date | string | null;
  billingSnapshot?: AddressFields | null;
  shippingSnapshot?: AddressFields | null;
};

export type ShippingDestination = { recipient: string; address: Address };

/** A captured order destination takes precedence, even if deliberately blank. */
export function shippingDestination(
  document: AddressSnapshot,
  customer?: Customer | null,
): ShippingDestination | null {
  const source = document.addressSnapshotAt
    ? document.shippingSnapshot
    : customer && extractShippingAddress(customer);
  if (!source || isAddressMeaningfullyEmpty(source)) return null;
  const { line1, line2, city, state, postalCode, country } = source;
  const company = customer?.displayName?.trim() || customer?.companyName?.trim();
  const contact = customer?.contactName?.trim();
  return {
    recipient: [company, contact !== company && contact].filter(Boolean).join(" - "),
    address: { line1, line2, city, state, postalCode, country },
  };
}

/** Legacy documents use current defaults. Once captured, even a blank side
 * must stay blank instead of picking up a future customer address. */
export function documentCustomer(document: AddressSnapshot, customer: Customer): Customer {
  if (!document.addressSnapshotAt) return customer;
  const { billingSnapshot: billing, shippingSnapshot: shipping } = document;
  return {
    ...customer,
    billingAddressId: null,
    billingAddressLine1: billing?.line1 ?? null,
    billingAddressLine2: billing?.line2 ?? null,
    billingCity: billing?.city ?? null,
    billingState: billing?.state ?? null,
    billingPostalCode: billing?.postalCode ?? null,
    billingCountry: billing?.country ?? null,
    shippingAddressId: null,
    shippingAddressLine1: shipping?.line1 ?? null,
    shippingAddressLine2: shipping?.line2 ?? null,
    shippingCity: shipping?.city ?? null,
    shippingState: shipping?.state ?? null,
    shippingPostalCode: shipping?.postalCode ?? null,
    shippingCountry: shipping?.country ?? null,
  };
}
