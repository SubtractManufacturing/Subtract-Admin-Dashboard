import { Link } from "@remix-run/react";
import type { SerializeFrom } from "@remix-run/node";
import {
  dollars,
  feedbackDate,
  feedbackSummary,
} from "~/lib/vendor-portal/feedback";
import type { feedbackForOrder } from "~/lib/vendor-portal/feedback.server";
import { SectionCard } from "./SectionCard";

type Entries = SerializeFrom<typeof feedbackForOrder>;

function terms(entry: Entries[number]) {
  const { vendorPay, deliveryDate, leadTime } = entry;
  return [
    vendorPay ? "Pay " + dollars(vendorPay) : "Pay pending",
    deliveryDate && "Due " + feedbackDate(deliveryDate, true),
    leadTime != null &&
      leadTime + (leadTime === 1 ? " business day" : " business days"),
    !deliveryDate && leadTime == null && "Date pending",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function ShopFeedback({
  entries,
  page,
}: {
  entries: Entries;
  page: "order" | "vendor";
}) {
  if (!entries.length) return null;
  const byShop = new Map<string, boolean>();
  for (const row of entries) {
    if (!byShop.has(row.vendorAccountId))
      byShop.set(row.vendorAccountId, row.notInterested);
  }
  return (
    <SectionCard
      title="Shop feedback"
      contentClassName="px-6 py-2 text-sm text-gray-900 dark:text-gray-100"
    >
      {page === "order" && (
        <p className="py-2 font-medium">
          {byShop.size} {byShop.size === 1 ? "shop" : "shops"} ·{" "}
          {[...byShop.values()].filter(Boolean).length} currently not interested
        </p>
      )}
      <ol className="divide-y divide-gray-200 dark:divide-gray-700">
        {entries.map((row) => (
          <li key={row.id} className="space-y-1 py-3 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <Link
                className="font-semibold text-blue-700 hover:underline dark:text-blue-300"
                to={
                  page === "order"
                    ? "/vendors/" + row.vendorAccountId
                    : "/orders/" + encodeURIComponent(row.orderNumber)
                }
              >
                {page === "order" ? row.shop : row.orderNumber}
              </Link>
              {row.notInterested !== row.wasHidden && (
                <strong>
                  {row.notInterested ? "Not interested" : "Put back on board"}
                </strong>
              )}
              <time
                className="ml-auto text-gray-600 dark:text-gray-300"
                dateTime={row.createdAt}
              >
                {feedbackDate(row.createdAt, true)}
              </time>
            </div>
            {!!row.reasons.length && <p>{feedbackSummary(row)}</p>}
            {row.comment && (
              <p className="whitespace-pre-wrap">{row.comment}</p>
            )}
            <p className="text-gray-600 dark:text-gray-300">
              {terms(row)}
              {row.enteredBy && " · Dev preview by " + row.enteredBy}
              {row.submittedBy && " · Submitted by " + row.submittedBy}
            </p>
          </li>
        ))}
      </ol>
    </SectionCard>
  );
}
