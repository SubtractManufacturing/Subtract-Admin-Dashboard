import type { AddressFields, Customer } from "./organizations/types";

type AddressSnapshot = {
  addressSnapshotAt?: Date | string | null;
  billingSnapshot?: AddressFields | null;
  shippingSnapshot?: AddressFields | null;
};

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
