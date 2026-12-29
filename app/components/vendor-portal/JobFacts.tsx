import { Link } from "@remix-run/react";
import { ArrowUpRight } from "lucide-react";
import { summarizeSpecs } from "~/lib/vendor-portal/specs";
import type { VendorJob } from "~/lib/vendor-portal/types";
import { PartThumbnail } from "./PartThumbnail";
import type { Preview } from "./PartList";

function Delivery({ job }: { job: VendorJob }) {
  if (job.dueDate)
    return (
      <time dateTime={job.dueDate}>
        {new Date(job.dueDate).toLocaleDateString("en-US", {
          timeZone: "UTC",
          month: "short",
          day: "numeric",
          year: "numeric",
        })}
      </time>
    );
  if (job.leadTime != null)
    return (
      <>
        {job.leadTime} business {job.leadTime === 1 ? "day" : "days"}
      </>
    );
  return <span className="warning">Date pending</span>;
}
export function JobFacts({
  job,
  url,
  base,
  preview,
}: {
  job: VendorJob;
  url?: string;
  base: string;
  preview: Preview;
}) {
  const { finish, tolerance, materials } = summarizeSpecs(job.parts);
  const count = job.parts.length;
  return (
    <div className="order-facts">
      <div className="order-id">
        {url ? (
          <h2>
            <Link
              to={url}
              className="inline-flex items-center gap-1 hover:underline"
            >
              {job.orderNumber}
              <ArrowUpRight
                aria-hidden
                size={16}
                className="text-[color:var(--muted)]"
              />
            </Link>
          </h2>
        ) : (
          <h1>{job.orderNumber}</h1>
        )}
        <strong>
          {count} {count === 1 ? "SKU" : "SKUs"} · {job.quantity}{" "}
          {job.quantity === 1 ? "piece" : "pieces"}
        </strong>
      </div>
      <dl className="order-terms">
        <div>
          <dt>Shop pay</dt>
          <dd>
            {job.vendorPay !== null ? (
              Number(job.vendorPay).toLocaleString("en-US", {
                style: "currency",
                currency: "USD",
                minimumFractionDigits: job.vendorPay.endsWith(".00") ? 0 : 2,
              })
            ) : job.status === "Cancelled" ? (
              "—"
            ) : (
              <span className="warning">Pay pending</span>
            )}
          </dd>
        </div>
        <div>
          <dt>
            {!job.dueDate && job.leadTime != null
              ? "Lead time"
              : job.view === "past"
                ? "Delivery"
                : "Deliver by"}
          </dt>
          <dd>
            <Delivery job={job} />
            {job.deadline && (
              <span
                className={
                  job.deadline === "Overdue" ? "deadline overdue" : "deadline"
                }
              >
                {job.deadline}
              </span>
            )}
          </dd>
        </div>
      </dl>
      <div className="preview-set">
        {job.parts.slice(0, 4).map((part, index) => (
          <PartThumbnail
            key={index}
            summary
            base={base}
            part={part}
            index={index}
            preview={preview}
          />
        ))}
        {count === 1 && (
          <div className="single-part">
            <strong>{job.parts[0].name}</strong>
          </div>
        )}
        {count > 4 && <span aria-hidden>+{count - 4}</span>}
      </div>
      <div className="order-spec">
        <div className="flex flex-wrap items-center gap-x-3">
          {job.nda && <span>NDA</span>}
        </div>
        <p>{materials.join(", ")}</p>
        {(finish || tolerance) && (
          <p className="common">
            {[finish, tolerance].filter(Boolean).join(" · ")}
          </p>
        )}
      </div>
    </div>
  );
}
