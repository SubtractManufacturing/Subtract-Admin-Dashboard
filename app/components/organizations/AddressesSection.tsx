import { useFetcher } from "@remix-run/react";
import { useEffect, useState } from "react";

import { RecordMenu } from "./RecordMenu";
import Button from "~/components/shared/Button";
import { InputField } from "~/components/shared/FormField";
import { formatAddressLines } from "~/lib/organizations/profile";
import type { AddressRecord } from "~/lib/organizations/types";

type Props = {
  addresses: AddressRecord[];
  /** The account's billing address, if it has one. */
  billingAddressId: string | null;
  /** "Customer" or "Vendor", for labels. */
  accountLabel: string;
};

function AddressForm({ address, onDone }: { address?: AddressRecord; onDone: () => void }) {
  const fetcher = useFetcher<{ ok?: boolean; error?: string }>();
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) onDone();
  }, [fetcher.state, fetcher.data, onDone]);
  return (
    <fetcher.Form method="post" className="space-y-3 rounded-md border border-gray-200 p-4 dark:border-gray-700">
      <input type="hidden" name="intent" value={address ? "updateAddress" : "addAddress"} />
      {address && <input type="hidden" name="addressId" value={address.id} />}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <InputField label="Label" name="label" defaultValue={address?.label ?? ""} placeholder="Main plant, Warehouse…" />
        <InputField label="Address line 1" name="line1" defaultValue={address?.line1 ?? ""} />
        <InputField label="Address line 2" name="line2" defaultValue={address?.line2 ?? ""} />
        <InputField label="City" name="city" defaultValue={address?.city ?? ""} />
        <InputField label="State" name="state" defaultValue={address?.state ?? ""} />
        <InputField label="Postal code" name="postalCode" defaultValue={address?.postalCode ?? ""} />
        <InputField label="Country" name="country" defaultValue={address?.country ?? "US"} />
      </div>
      {!address && (
        <div className="flex flex-wrap gap-4 text-sm text-gray-700 dark:text-gray-300">
          <label className="flex items-center gap-2">
            <input type="checkbox" name="makeDefaultShipping" value="true" className="rounded border-gray-300" />
            Default shipping address
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="useForBilling" value="true" className="rounded border-gray-300" />
            Use for billing
          </label>
        </div>
      )}
      {fetcher.data?.error && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-300">
          {fetcher.data.error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={fetcher.state !== "idle"}>
          {address ? "Save" : "Add address"}
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </fetcher.Form>
  );
}

/**
 * Every address of the Organization. One is the default shipping address used
 * by Quotes and Orders; the account bills to one of them.
 */
export function AddressesSection({ addresses, billingAddressId, accountLabel }: Props) {
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const actionFetcher = useFetcher<{ error?: string }>();

  return (
    <section className="rounded-lg border border-gray-200 bg-white shadow-md dark:border-gray-700 dark:bg-gray-800" aria-labelledby="addresses-heading">
      <div className="flex min-h-[73px] items-center justify-between border-b border-gray-200 bg-gray-100 px-6 py-4 dark:border-gray-600 dark:bg-gray-700">
        <h3 id="addresses-heading" className="text-xl font-bold text-gray-900 dark:text-gray-100">
          Addresses
        </h3>
        {editing !== "new" && (
          <Button size="sm" onClick={() => setEditing("new")}>
            Add
          </Button>
        )}
      </div>
      <div className="space-y-3 px-4 py-2 sm:px-6">
        {editing === "new" && <AddressForm onDone={() => setEditing(null)} />}
        {actionFetcher.data?.error && (
          <p role="alert" className="text-sm text-red-700 dark:text-red-300">
            {actionFetcher.data.error}
          </p>
        )}
        {addresses.length === 0 && editing !== "new" && (
          <p className="text-sm text-gray-500 dark:text-gray-400">No addresses yet.</p>
        )}
        <ul className="divide-y divide-gray-200 dark:divide-gray-700">
          {addresses.map((address) => {
            const name = address.label || address.line1 || "Address";
            const billing = address.id === billingAddressId;
            const submit = (intent: "setDefaultShipping" | "setBillingAddress" | "archiveAddress") =>
              actionFetcher.submit({ intent, addressId: address.id }, { method: "post" });
            return editing === address.id ? (
              <li key={address.id} className="py-3">
                <AddressForm address={address} onDone={() => setEditing(null)} />
              </li>
            ) : (
              <li key={address.id} className="organization-record relative -mx-2 flex items-start gap-2 px-2 py-3 focus-within:bg-gray-50 dark:focus-within:bg-gray-700/40 [@media(hover:hover)]:hover:bg-gray-50 dark:[@media(hover:hover)]:hover:bg-gray-700/40">
                <button type="button" onClick={() => setEditing(address.id)} aria-label={`Edit ${name}`}
                  className="min-w-0 flex-1 rounded text-left [overflow-wrap:anywhere] after:absolute after:inset-0">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-semibold text-gray-900 dark:text-gray-100">
                    {name}
                    {address.isDefaultShipping && (
                      <span className="text-xs font-medium text-blue-700 dark:text-blue-300">Default shipping</span>
                    )}
                    {!address.isDefaultShipping && !billing && (
                      <span className="text-xs font-medium text-gray-600 dark:text-gray-300">Shipping</span>
                    )}
                    {billing && (
                      <span title={`${accountLabel} billing`} className="text-xs font-medium text-blue-700 dark:text-blue-300">Billing</span>
                    )}
                  </span>
                  <span className="block text-sm text-gray-600 dark:text-gray-300">
                    {formatAddressLines(address.label ? address : { ...address, line1: null })}
                  </span>
                </button>
                <RecordMenu name={name} disabled={actionFetcher.state !== "idle"} actions={[
                  { label: "Edit", run: () => setEditing(address.id) },
                  !address.isDefaultShipping && { label: "Set default shipping", run: () => submit("setDefaultShipping") },
                  !billing && { label: "Set as billing", run: () => submit("setBillingAddress") },
                  !billing && { label: "Remove", danger: true, run: () => {
                    if (window.confirm("Remove this address?")) submit("archiveAddress");
                  } },
                ]} />
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
