import { AlertCircle, ChevronRight } from "lucide-react";
import Modal from "~/components/shared/Modal";
import { useFetcher } from "@remix-run/react";
import { useEffect, useState } from "react";
import Button from "~/components/shared/Button";
import { formStyles } from "~/utils/tw-styles";
import { formatAddressLines } from "~/lib/organizations/profile";
import type { TransactionAddresses } from "~/lib/transaction-addresses";


type Role = "shipping" | "billing";
type Props = {
  type: "quote" | "order";
  id: number;
  data: TransactionAddresses;
  locked: boolean;
};

const endpoint = "/transaction-address";

function Target({ type, id, data }: Props) {
  return (
    <>
      <input type="hidden" name="type" value={type} />
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="accountId" value={data.accountId} />
    </>
  );
}

function AddressField({ label, ...input }: { label: string; name: string; required?: boolean; maxLength: number; defaultValue?: string }) {
  return (
    <label className="mb-4 block">
      <span className={formStyles.label}>{label}{input.required && " *"}</span>
      <input className={formStyles.input} {...input} />
    </label>
  );
}

function Editor({ target, role, close }: { target: Props; role: Role; close: () => void }) {
  const fetcher = useFetcher<{ ok?: boolean; error?: string }>();
  const pending = fetcher.state !== "idle";
  const { addresses } = target.data;
  const [selected, setSelected] = useState(addresses.length ? "" : "oneOff");
  useEffect(() => {
    if (!pending && fetcher.data && "ok" in fetcher.data) close();
  }, [pending, fetcher.data, close]);

  return (
    <fetcher.Form method="post" action={endpoint} className="mt-3 space-y-3">
      <Target {...target} />
      <input type="hidden" name="role" value={role} />
      <input type="hidden" name="intent" value={selected === "oneOff" ? "oneOff" : "saved"} />
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        <label className="block text-sm font-medium">
          Address for this {target.type}
          <select name="addressId" required value={selected} onChange={event => setSelected(event.target.value)}
            className="mt-1 block w-full rounded-md border border-gray-300 bg-white p-2 dark:border-gray-600 dark:bg-gray-900">
            <option disabled value="">Select an address</option>
            {addresses.map(address => (
              <option key={address.id} value={address.id}>
                {[address.label, formatAddressLines(address), address.lastUsedAt &&
                  "Last used " + new Date(address.lastUsedAt).toLocaleDateString("en-US", { timeZone: "UTC" })].filter(Boolean).join(" · ")}
              </option>
            ))}
            <option value="oneOff">Enter a one-time address</option>
          </select>
        </label>
        {selected === "oneOff" ? (
          <div className="grid grid-cols-2 gap-x-3">
            <div className="col-span-2">
              <AddressField label="Street address" name="line1" required maxLength={300} />
              <AddressField label="Unit or suite" name="line2" maxLength={300} />
            </div>
            <AddressField label="City" name="city" maxLength={300} />
            <AddressField label="State / province" name="state" maxLength={300} />
            <AddressField label="Postal code" name="postalCode" maxLength={300} />
            <AddressField label="Country" name="country" defaultValue="US" required maxLength={100} />
          </div>
        ) : selected && (
          <p className="text-sm">{formatAddressLines(addresses.find(a => a.id === selected))}</p>
        )}
        <p className="text-sm text-gray-600 dark:text-gray-300">Customer defaults stay unchanged.</p>
        {fetcher.data && "error" in fetcher.data && <p role="alert" className="text-red-700 dark:text-red-300">{fetcher.data.error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" type="submit" disabled={!selected || pending}>{pending ? "Saving…" : "Save address"}</Button>
          <Button size="sm" type="button" variant="secondary" onClick={close}>Cancel</Button>
        </div>
      </fieldset>
    </fetcher.Form>
  );
}

function Review({ target, review }: { target: Props; review: TransactionAddresses["reviews"][number] }) {
  const fetcher = useFetcher<{ ok?: boolean; error?: string }>();
  const source = target.type === "order" && review.orderId === target.id;
  if (!source && target.locked) return null;
  return (
    <fetcher.Form method="post" action={endpoint} className="mt-3 space-y-2 rounded-md bg-amber-50 p-3 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      <Target {...target} />
      <input type="hidden" name="intent" value="review" />
      <input type="hidden" name="reviewId" value={review.id} />
      <p className="font-semibold">{source
        ? `New ${review.role} address from Stripe`
        : `A previous order used a different ${review.role} address`}</p>
      <p><strong>Checkout</strong> · {formatAddressLines(review.address)}</p>
      <p><strong>Default</strong> · {formatAddressLines(review.currentDefault) || "None"}</p>
      {source ? <p>Making this the default changes the {review.role} address for future transactions.</p>
        : <p>Choose which address to use for this {target.type} only.</p>}
      {fetcher.data && "error" in fetcher.data && <p role="alert">{fetcher.data.error}</p>}
      <fieldset disabled={fetcher.state !== "idle"} className="flex flex-wrap gap-2">
        <Button size="sm" type="submit" name="decision" value={source ? "makeDefault" : "useLast"}>
          {source ? "Make default" : "Use checkout address"}
        </Button>
        {(source || review.currentDefault) && (
          <Button size="sm" type="submit" name="decision" value={source ? "once" : "useDefault"} variant="secondary">
            {source ? "This order only" : "Use default"}
          </Button>
        )}
      </fieldset>
    </fetcher.Form>
  );
}

export default function TransactionAddresses(props: Props) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Role | null>(null);
  const { shipping, reviews } = props.data;
  const quote = props.type === "quote";
  const summary = [shipping?.line1, shipping?.city, shipping?.state].filter(Boolean).join(", ");
  const pending = reviews.filter(review => !props.locked || (!quote && review.orderId === props.id));
  const reviewLabel = pending.length > 1 ? "Review address changes"
    : pending.length ? `Review ${pending[0].role} change` : null;
  const close = () => {
    setEditing(null);
    setOpen(false);
  };

  return (
    <div className="min-w-0">
      <p className={quote ? "text-sm text-gray-500 dark:text-gray-400" : "text-sm font-semibold text-gray-700 dark:text-gray-300"}>
        Ship to
      </p>
      <div className="relative flex items-center">
        {reviewLabel && (
          <>
            <button type="button" aria-label={reviewLabel} aria-haspopup="dialog" onClick={() => setOpen(true)}
              className="peer -ml-2.5 flex size-9 shrink-0 items-center justify-center rounded-md text-amber-800 hover:bg-amber-50 focus-visible:ring-2 focus-visible:ring-amber-500 dark:text-amber-300 dark:hover:bg-amber-900/30">
              <AlertCircle aria-hidden="true" className="size-4" />
            </button>
            <span role="tooltip" className="pointer-events-none invisible absolute bottom-full left-0 z-10 mb-1 rounded-md bg-gray-900 px-3 py-1.5 text-sm text-white shadow-md peer-hover:visible peer-focus-visible:visible dark:bg-gray-100 dark:text-gray-900">
              {reviewLabel}
            </span>
          </>
        )}
        <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog"
          className={`${reviewLabel ? "pr-2" : "-ml-2 px-2"} inline-flex min-w-0 items-center gap-1 rounded-lg py-1 text-left text-gray-900 hover:bg-blue-50 focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-gray-100 dark:hover:bg-blue-900/30 ${quote ? "text-base font-medium" : "text-lg"}`}>
          <span className="min-w-0 [overflow-wrap:anywhere]">{summary || formatAddressLines(shipping) || (props.locked ? "No address" : "Set address")}</span>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-blue-600 dark:text-blue-400" />
          <span className="sr-only">View shipping and billing</span>
        </button>
      </div>
      <Modal isOpen={open} onClose={close} title="Shipping and billing" fixedHeader>
        <div className="divide-y divide-gray-200 dark:divide-gray-700">
          {(["shipping", "billing"] as const).map(role => (
            <div key={role} className="min-w-0 py-4 first:pt-0 last:pb-0 [overflow-wrap:anywhere]">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-semibold text-gray-900 dark:text-gray-100">{role === "shipping" ? "Ship to" : "Bill to"}</h3>
                {!props.locked && !editing && (
                  <Button type="button" size="sm" variant="secondary" aria-label={`Change ${role} address`} onClick={() => setEditing(role)}>Change</Button>
                )}
              </div>
              <p className="mt-1 text-sm text-gray-700 dark:text-gray-300">{formatAddressLines(props.data[role]) || "No address selected"}</p>
              {editing === role && !props.locked && <Editor target={props} role={role} close={() => setEditing(null)} />}
              {!editing && pending.filter(review => review.role === role).map(review => (
                <Review key={review.id} target={props} review={review} />
              ))}
            </div>
          ))}
        </div>
      </Modal>
    </div>
  );
}
