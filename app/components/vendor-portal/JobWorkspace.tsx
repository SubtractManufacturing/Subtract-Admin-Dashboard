import { useState } from "react";
import { useFetcher } from "@remix-run/react";
import {
  ArrowRight,
  Check,
  Download,
  FileText,
  MessageSquare,
  Plus,
  Truck,
  X,
} from "lucide-react";
import { Button } from "~/components/ui/button";
import { formatAddressForLabel } from "~/lib/address-utils";
import { CARRIERS, getCarrierLabel, getTrackingUrl } from "~/lib/carriers";
import type { JobDetails, VendorJob } from "~/lib/vendor-portal/types";
import { DocumentUpload } from "./DocumentUpload";
import { stages, complete } from "~/lib/vendor-portal/stages";
import { StageEvidence } from "./StageEvidence";

export function JobStatus({ job }: { job: VendorJob }) {
  return (
    <strong className="job-status" data-view={job.view}>
      {job.status}
    </strong>
  );
}

function Documents({
  documents,
  url,
  job,
}: {
  documents: JobDetails["documents"];
  url: string;
  job: VendorJob;
}) {
  if (job.view === "past" && !documents.length) return null;
  return (
    <section className="job-documents" aria-label="Documents">
      <h2>Documents</h2>
      {documents.map((file) => {
        const href = url + "/files/document-" + file.id;
        const label = file.isPO ? "Purchase order" : file.name;
        return (
          <div key={file.id} className="job-document">
            <FileText size={18} aria-hidden />
            <span>
              {label}
              {file.tags && (
                <small>
                  {["Uploaded by your shop", ...file.tags].join(" · ")}
                </small>
              )}
            </span>
            {file.previewable && (
              <a
                href={href + "?view=1"}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={"View " + label}
              >
                View
              </a>
            )}
            <a download href={href} aria-label={"Download " + label}>
              <Download size={17} aria-hidden /> Download
            </a>
          </div>
        );
      })}
      {job.view === "current" && (
        <DocumentUpload url={url} orderNumber={job.orderNumber} />
      )}
    </section>
  );
}

function Packages() {
  const [packages, setPackages] = useState<string[]>([""]);
  return (
    <>
      {packages.map((carrier, i) => (
        <fieldset key={i} className="job-package">
          <legend className="sr-only">Package {i + 1}</legend>
          <label>
            Carrier
            <select
              name="carrier"
              required
              value={carrier}
              onChange={(event) =>
                setPackages(
                  packages.map((code, index) =>
                    index === i ? event.target.value : code,
                  ),
                )
              }
            >
              <option value="">Select carrier</option>
              {CARRIERS.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          {carrier === "OTHER" ? (
            <label>
              Carrier name
              <input required name="carrierName" maxLength={80} />
            </label>
          ) : (
            <input type="hidden" name="carrierName" value="" />
          )}
          <label>
            Tracking number
            <input name="trackingNumber" required maxLength={100} />
          </label>
          {i === packages.length - 1 && i > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={"Remove package " + (i + 1)}
              onClick={() => setPackages(packages.slice(0, -1))}
            >
              <X size={16} />
            </Button>
          )}
        </fieldset>
      ))}
      {packages.length < 25 && (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="px-0"
          onClick={() => setPackages([...packages, ""])}
        >
          <Plus size={16} /> Add package
        </Button>
      )}
    </>
  );
}

function UpdateStage({
  stage,
  url,
  job,
}: {
  stage: (typeof stages)[number];
  url: string;
  job: VendorJob;
}) {
  const fetcher = useFetcher<{ error?: string }>();
  const busy = fetcher.state !== "idle";
  if (!stage?.next) return null;
  const shipping = stage.next === "Shipped";
  const generating = stage.next === "Ready_for_shipping";
  return (
    <>
      {stage.required.map((kind) => (
        <StageEvidence
          key={kind}
          kind={kind}
          ids={job.evidence?.[kind]}
          url={url}
        />
      ))}
      {shipping && job.packingSlipId && (
        <div className="ready-slip">
          <FileText size={18} />
          <strong>Packing slip</strong>
          <a
            href={url + "/files/document-" + job.packingSlipId + "?view=1"}
            target="_blank"
            rel="noopener noreferrer"
          >
            View
          </a>
          <a href={url + "/files/document-" + job.packingSlipId} download>
            Download
          </a>
        </div>
      )}
      <fetcher.Form method="post" action={url}>
        <input type="hidden" name="intent" value="advance" />
        <input type="hidden" name="next" value={stage.next} />
        <fieldset disabled={busy}>
          {shipping && <Packages />}
          {!busy && fetcher.data?.error && (
            <p role="alert" className="warning">
              {fetcher.data.error}
            </p>
          )}
          <div className="mt-4">
            <Button
              className="advance-job"
              type="submit"
              disabled={busy || !complete(stage.required, job.evidence)}
            >
              {busy ? (generating ? "Generating…" : "Saving…") : stage.action}
              {shipping ? <Truck size={17} /> : <ArrowRight size={16} />}
            </Button>
          </div>
        </fieldset>
      </fetcher.Form>
    </>
  );
}

function ContactShopSupport({ url }: { url: string }) {
  const fetcher = useFetcher<{ sent?: boolean; error?: string }>();
  const busy = fetcher.state !== "idle";
  const [composing, setComposing] = useState(true);
  return (
    <details className="job-contact">
      <summary>
        <MessageSquare size={17} aria-hidden /> Contact Subtract
      </summary>
      {!composing && fetcher.data?.sent && !busy ? (
        <div role="status">
          Sent. Replies will appear in Notifications.{" "}
          <button type="button" onClick={() => setComposing(true)}>
            Send another
          </button>
        </div>
      ) : (
        <fetcher.Form
          method="post"
          action={url}
          onSubmit={() => setComposing(false)}
        >
          <input type="hidden" name="intent" value="report" />
          <label>
            Topic
            <select name="kind" required defaultValue="">
              <option disabled value="">
                Choose a topic
              </option>
              <option value="delay">Report a delay</option>
              <option value="problem">Report a problem</option>
              <option value="question">Request clarification</option>
            </select>
          </label>
          <label>
            Message
            <textarea
              name="message"
              rows={4}
              maxLength={2000}
              required
              placeholder="Include any changes to your expected ship date."
            />
          </label>
          {!busy && fetcher.data?.error && (
            <p role="alert">{fetcher.data.error}</p>
          )}
          <Button type="submit" disabled={busy}>
            {busy ? "Sending…" : "Send message"}
          </Button>
        </fetcher.Form>
      )}
    </details>
  );
}

export function JobWorkspace({
  job,
  details,
  url,
}: {
  job: VendorJob;
  details: JobDetails;
  url: string;
}) {
  const current = stages.findIndex((stage) => stage.label === job.status);
  const active = job.view === "current";
  return (
    <div className="job-workspace">
      <section aria-label="Job status">
        <div className="job-status-heading" aria-live="polite">
          <h2>Job status</h2>
          {active && (
            <span className="compact-stage" aria-hidden>
              {job.status}
            </span>
          )}
          {active ? (
            <ol className="job-stages" aria-label="Progress">
              {stages.map((stage, i) => (
                <li
                  key={stage.label}
                  aria-current={current === i ? "step" : undefined}
                  data-done={i < current}
                >
                  <span>
                    {i < current ? <Check size={13} aria-hidden /> : i + 1}
                  </span>
                  {stage.label}
                </li>
              ))}
            </ol>
          ) : (
            <JobStatus job={job} />
          )}
        </div>
        {details.tracking.length > 0 && (
          <ul className="job-tracking" aria-label="Tracking">
            {details.tracking.map(({ carrier, name, number }) => {
              const href = getTrackingUrl(carrier, number);
              return (
                <li key={number}>
                  <Truck size={17} aria-hidden />
                  {name || getCarrierLabel(carrier) || "Tracking"}{" "}
                  {href ? (
                    <a href={href} target="_blank" rel="noopener noreferrer">
                      {number}
                    </a>
                  ) : (
                    <span>{number}</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {active && job.status === "Ready for shipping" && (
          <div className="job-ship-to">
            <strong>Ship to</strong>
            {details.shipTo ? (
              <address>
                {[
                  details.shipTo.recipient,
                  formatAddressForLabel(details.shipTo.address),
                ]
                  .filter(Boolean)
                  .join("\n")}
              </address>
            ) : (
              <p>Confirm the shipping address with Subtract before shipping.</p>
            )}
          </div>
        )}
        {active && (
          <UpdateStage
            key={job.status}
            stage={stages[current]}
            url={url}
            job={job}
          />
        )}
        {active && <ContactShopSupport url={url} />}
      </section>
      <Documents url={url} job={job} documents={details.documents} />
    </div>
  );
}
