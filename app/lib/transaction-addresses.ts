import type { AddressFields, AddressRecord } from "./organizations/types";

export type AddressRole = "billing" | "shipping";
export type AddressReview = {
  id: string;
  role: AddressRole;
  address: AddressFields;
  currentDefault: AddressFields | null;
  orderId: number;
};
export type TransactionAddresses = {
  accountId: string;
  billing: AddressFields | null;
  shipping: AddressFields | null;
  addresses: (AddressRecord & { lastUsedAt: string | null })[];
  reviews: AddressReview[];
};
