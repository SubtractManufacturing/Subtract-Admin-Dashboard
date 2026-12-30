import { Link } from "@remix-run/react";
import { useState } from "react";

import { MergeDirectionArrow } from "~/components/customers/MergeDirectionArrow";
import Button from "~/components/shared/Button";
import type {
  CustomerSummaryView,
  MergeFieldChoice,
  MergePreviewView,
} from "~/lib/customer-merge-view";

type Props = {
  preview: MergePreviewView;
  onConfirm: (choices: Record<string, MergeFieldChoice>) => void;
  onCancel: () => void;
  /** Flip which Organization is kept. Omit to hide the swap button. */
  onSwap?: () => void;
  isSubmitting?: boolean;
  error?: string | null;
};

const plural = (count: number, singular: string, pluralForm = `${singular}s`) =>
  `${count} ${count === 1 ? singular : pluralForm}`;

const WARNING_CLASSES =
  "rounded-lg bg-amber-50 p-3 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100 [overflow-wrap:anywhere]";

const MAX_ORDER_LINKS = 10;

function OrderLinks({ label, numbers }: { label: string; numbers: string[] }) {
  if (numbers.length === 0) return null;
  const hidden = numbers.length - MAX_ORDER_LINKS;
  return (
    <li>
      {label}:{" "}
      {numbers.slice(0, MAX_ORDER_LINKS).map((number, index) => (
        <span key={number}>
          {index > 0 && ", "}
          <Link to={`/orders/${number}`} target="_blank" rel="noreferrer" className="underline">
            {number}
          </Link>
        </span>
      ))}
      {hidden > 0 && ` and ${hidden} more`}
    </li>
  );
}

const CELL_CLASSES =
  "block h-full rounded-md border border-gray-200 bg-white pl-8 pr-2 py-2 text-sm text-gray-900 transition-colors hover:bg-gray-50 " +
  "peer-checked:font-semibold peer-checked:border-blue-600 peer-checked:bg-blue-50 peer-checked:ring-1 peer-checked:ring-blue-600 " +
  "peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 " +
  "dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:hover:bg-gray-700/50 " +
  "dark:peer-checked:border-blue-500 dark:peer-checked:bg-blue-950/40 dark:peer-checked:ring-blue-500";

function CustomerCard({
  customer,
  side,
}: {
  customer: CustomerSummaryView;
  side: "keep" | "merge";
}) {
  return (
    <div
      className={`min-w-0 rounded-lg border p-3 ${
        side === "keep"
          ? "border-green-300 bg-green-50/60 dark:border-green-800 dark:bg-green-950/20"
          : "border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-900/40"
      }`}
    >
      <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {side === "keep" ? "Keep" : "Merge in & archive"}
      </p>
      <p className="truncate font-semibold text-gray-900 dark:text-gray-100" title={customer.displayName}>
        {customer.displayName}
      </p>
      <p className="[overflow-wrap:anywhere] text-sm text-gray-600 dark:text-gray-400">
        {[customer.companyName, customer.email].filter(Boolean).join(" · ") || "No details"}
      </p>
      {customer.contacts.length > 0 && (
        <p className="[overflow-wrap:anywhere] text-sm text-gray-600 dark:text-gray-400" title={customer.contacts.map((c) => c.name || c.email).join(", ")}>
          Contacts: {customer.contacts.map((c) => c.name || c.email || "Unnamed").join(", ")}
        </p>
      )}
      <p className="text-xs text-gray-500 dark:text-gray-400">
        {`${plural(customer.quoteCount, "Quote")} · ${plural(customer.orderCount, "Order")}`}
      </p>
    </div>
  );
}

/** Side-by-side conflict resolution plus a preview of what the merge will move. */
export function CustomerMergeReview({
  preview,
  onConfirm,
  onCancel,
  onSwap,
  isSubmitting = false,
  error,
}: Props) {
  // The survivor's value is pre-selected, except where an explicit choice is required.
  const [choices, setChoices] = useState<Record<string, MergeFieldChoice>>(() =>
    Object.fromEntries(
      preview.conflicts
        .filter((conflict) => !conflict.requiresExplicitChoice)
        .map((conflict) => [conflict.field, conflict.defaultChoice ?? ("survivor" as const)]),
    ),
  );
  const canConfirm = preview.conflicts.every((conflict) => choices[conflict.field]);

  // Every conflict's choice is sent, so the server never has to guess a default.
  const submit = () => onConfirm(choices);

  // Organizations keep their sides when swapped, so the lower id is always first.
  const identify = (record: typeof preview.survivor) =>
    preview.merged.displayName === preview.survivor.displayName
      ? record.displayName + " (" + (record.email && preview.merged.email !== preview.survivor.email ? record.email : record.id) + ")"
      : record.displayName;
  const [first, second] =
    preview.survivor.id < preview.merged.id
      ? [preview.survivor, preview.merged]
      : [preview.merged, preview.survivor];
  const sides = first.id === preview.survivor.id
    ? (["survivor", "merged"] as const)
    : (["merged", "survivor"] as const);
  const { counts } = preview;
  const moving = [
    plural(counts.contacts, "Contact") +
      (preview.contactsAlreadyLinked > 0 ? ` (${preview.contactsAlreadyLinked} already on both)` : ""),
    plural(counts.addresses, "address", "addresses"),
    plural(counts.quotes, "Quote"),
    plural(counts.orders, "Order"),
    plural(counts.parts, "Part"),
    ...(counts.vendorQuotes + counts.vendorOrders > 0
      ? [plural(counts.vendorQuotes, "vendor Quote"), plural(counts.vendorOrders, "vendor Order")]
      : []),
    ...(counts.vendorFeedback ? [plural(counts.vendorFeedback, "feedback entry", "feedback entries")] : []),
    plural(counts.attachments, "Attachment") +
      (preview.attachmentsAlreadyLinked > 0
        ? ` (${preview.attachmentsAlreadyLinked} already linked to both)`
        : ""),
    plural(counts.communications, "communication"),
    plural(counts.notes, "Note"),
    plural(counts.events, "history entry", "history entries"),
  ];
  const accountLines = (preview.accounts ?? [])
    .filter((account) => account.mode !== "none")
    .map((account) => {
      const label = account.type === "customer" ? "Customer" : "Vendor";
      return account.mode === "fold"
        ? `${label} account: folded into ${identify(preview.survivor)}'s ${label} account.`
        : `${label} account: becomes ${identify(preview.survivor)}'s ${label} account (same link).`;
    });

  return (
    <div className="space-y-4">
      <div className="grid items-center gap-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
        <CustomerCard
          customer={first}
          side={first.id === preview.survivor.id ? "keep" : "merge"}
        />
        <MergeDirectionArrow
          pointsToFirst={first.id === preview.survivor.id}
          onClick={onSwap}
          disabled={isSubmitting}
          label="Swap which one is kept"
        />
        <CustomerCard
          customer={second}
          side={second.id === preview.survivor.id ? "keep" : "merge"}
        />
      </div>

      <p className={WARNING_CLASSES}>
        <strong>{identify(preview.merged)}</strong> will be merged into{" "}
        <strong>{identify(preview.survivor)}</strong> and archived. This cannot be
        undone from the app.
      </p>
      {accountLines.length > 0 && (
        <ul aria-label="Accounts" className="list-disc pl-5 text-sm text-gray-700 dark:text-gray-300">
          {accountLines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}

      {preview.strandedVendorWork && (
        <div role="note" aria-label="Open vendor work" className={WARNING_CLASSES}>
          <p className="font-semibold">Resolve open vendor work before merging</p>
          <ul className="mt-1 list-disc pl-5">
            <OrderLinks label="Pending Dibs" numbers={preview.strandedVendorWork.holds} />
            <OrderLinks label="Unanswered reports" numbers={preview.strandedVendorWork.reports} />
            <OrderLinks label="Unfinished Orders" numbers={preview.strandedVendorWork.orders} />
          </ul>
          <p className="mt-1">
            Unfinished Orders move to {identify(preview.survivor)}. Dibs, reports, notices, and
            the shop&apos;s uploaded documents, evidence and packing slips stay with{" "}
            {identify(preview.merged)}&apos;s archived account, where{" "}
            {identify(preview.survivor)} can&apos;t see them in the portal. Decide Dibs, answer
            reports and finish these Orders first where you can.
          </p>
        </div>
      )}

      {!!preview.portalAccessLost?.length && (
        <div
          role="note"
          aria-label="Portal access"
          className={WARNING_CLASSES}
        >
          <p className="font-semibold">This merge ends portal access</p>
          <ul className="mt-1 list-disc pl-5">
            {preview.portalAccessLost.map(({ accountId, type, people, invitations }) => (
              <li key={accountId}>
                {identify(preview.merged)}&apos;s {type === "customer" ? "Customer" : "Vendor"} account:{" "}
                {[
                  people > 0 && plural(people, "person", "people"),
                  invitations > 0 && plural(invitations, "pending invitation"),
                ]
                  .filter(Boolean)
                  .join(" and ")}
                .{" "}
                <Link
                  to={`/admin/users/portal/${accountId}`}
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  Review access
                </Link>
              </li>
            ))}
          </ul>
          <p className="mt-1">
            Access does not move to {identify(preview.survivor)}. Invite anyone who still
            needs it after merging. Their access history is kept.
          </p>
        </div>
      )}

      {preview.conflicts.length > 0 && (
        <section aria-labelledby="merge-conflicts-heading">
          <h3
            id="merge-conflicts-heading"
            className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400"
          >
            Resolve differences
          </h3>
          <div className="grid grid-cols-2 gap-x-2 gap-y-2 sm:grid-cols-[9rem_minmax(0,1fr)_minmax(0,1fr)]">
            <span aria-hidden="true" className="hidden sm:block" />
            {sides.map((side) => (
              <span key={side} className="px-1 text-sm font-medium text-gray-700 dark:text-gray-300">
                {side === "survivor" ? "Keep current" : "Use incoming"}
              </span>
            ))}
            {preview.conflicts.map((conflict) => (
              <div key={conflict.field} role="radiogroup" aria-label={conflict.label} className="contents">
                <div className="col-span-full sm:col-span-1 self-center text-sm font-medium text-gray-700 dark:text-gray-300">
                  {conflict.label}
                  {conflict.requiresExplicitChoice && (
                    <span className="mt-0.5 block text-xs font-normal text-amber-700 dark:text-amber-400">
                      Choose one — billing terms are never changed silently
                    </span>
                  )}
                </div>
                {sides.map((side) => (
                  <label key={side} className="relative block min-w-0 cursor-pointer">
                    <input
                      type="radio"
                      name={`choice-${conflict.field}`}
                      checked={choices[conflict.field] === side}
                      onChange={() =>
                        setChoices((current) => ({ ...current, [conflict.field]: side }))
                      }
                      className="peer absolute left-2 top-3 h-4 w-4 accent-blue-600"
                    />
                    <span className={`${CELL_CLASSES} [overflow-wrap:anywhere]`}>
                      {side === "survivor" ? conflict.survivorValue : conflict.mergedValue}
                    </span>
                  </label>
                ))}
              </div>
            ))}
          </div>
        </section>
      )}

      {preview.autoFills.length > 0 && (
        <section>
          <h3 className="mb-1 text-sm font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
            Filled in from {identify(preview.merged)}
          </h3>
          <ul className="list-disc pl-5 text-sm text-gray-700 dark:text-gray-300">
            {preview.autoFills.map((fill) => (
              <li key={fill.field}>
                {fill.label}: {fill.value}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
          What will move
        </h3>
        <ul aria-label="Records that will move" className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {moving.map((label) => (
            <li
              key={label}
              className={label.startsWith("0 ") ? "py-1 text-sm text-gray-600 dark:text-gray-300" : "rounded-md bg-blue-50 px-2 py-1 text-sm font-semibold text-blue-900 dark:bg-blue-900 dark:text-blue-100"}
            >
              {label}
            </li>
          ))}
        </ul>
        {preview.retainedEmails.length > 0 && (
          <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
            Future RFQs from {preview.retainedEmails.join(", ")} will attach to{" "}
            {identify(preview.survivor)}.
          </p>
        )}
      </section>

      {error && (
        <p role="alert" className="rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-gray-200 bg-white pt-4 dark:border-gray-700 dark:bg-gray-800">
        <div className="mr-auto min-w-0 flex-1 basis-64 text-sm [overflow-wrap:anywhere]">
          <p><strong>Keep</strong> {identify(preview.survivor)}</p>
          <p><strong>Merge in and archive</strong> {identify(preview.merged)}</p>
        </div>
        <Button type="button" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="danger"
          disabled={!canConfirm || isSubmitting}
          onClick={submit}
        >
          Merge
        </Button>
      </div>
    </div>
  );
}
