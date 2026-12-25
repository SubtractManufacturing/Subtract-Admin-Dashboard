import { useRef, useState } from "react";
import { Link, useFetcher } from "@remix-run/react";
import { ArrowRight, ChevronDown, Clock3, Download } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "~/components/ui/collapsible";
import type { JobDetails, VendorJob } from "~/lib/vendor-portal/types";
import { feedbackDate, feedbackSummary } from "~/lib/vendor-portal/feedback";
import { FeedbackDialog, PutBack } from "./FeedbackDialog";
import { JobWorkspace, JobStatus } from "./JobWorkspace";
import { JobFacts } from "./JobFacts";
import { PartList, type Preview } from "./PartList";
import { PartViewerDialog } from "./PartViewerDialog";

export function JobCard({
  job,
  accountId,
  detail = false,
  details,
  onMove,
}: {
  job: VendorJob;
  accountId: string;
  detail?: boolean;
  details?: JobDetails | null;
  onMove?: (hidden: boolean) => void;
}) {
  const [selection, select] = useState<{
    index: number;
    trigger: HTMLElement;
    drawingId?: string;
  } | null>(null);
  const preview: Preview = (index, trigger, drawingId) =>
    select({ index, trigger, drawingId });
  const [open, setOpen] = useState(detail);
  const url =
    "/v/" + accountId + "/jobs/" + encodeURIComponent(job.orderNumber);
  const last = job.feedback?.last;
  const status = useRef<HTMLDivElement>(null);
  const base = url + "/files/";
  const summary = job.view !== "board" && !detail;
  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <Card
        className="order-card"
        role="group"
        aria-label={"Job " + job.orderNumber}
      >
        <JobFacts
          job={job}
          base={base}
          url={detail ? undefined : url}
          preview={preview}
        />
        {details && !job.reserved && (
          <JobWorkspace job={job} details={details} url={url} />
        )}
        {(summary || job.reserved) && (
          <div className="order-tools" data-pending={job.reserved}>
            {job.reserved ? (
              <strong className="pending-dibs" role="status">
                <Clock3 size={16} aria-hidden />
                Dibs · Pending approval
              </strong>
            ) : (
              <JobStatus job={job} />
            )}
            {summary && (
              <Button variant="link" size="sm" asChild>
                <Link to={url}>
                  View job <ArrowRight size={16} />
                </Link>
              </Button>
            )}
          </div>
        )}
        {job.view === "board" && (
          <div
            className="feedback-line"
            ref={status}
            tabIndex={-1}
            role="status"
          >
            {last && (
              <p>
                Your feedback: {feedbackSummary(last) || last.comment} ·{" "}
                {feedbackDate(last.createdAt)}
              </p>
            )}
            {job.feedback?.notInterested && (
              <div>
                <strong>Not interested</strong>
                <PutBack
                  url={url}
                  onSaved={() =>
                    onMove ? onMove(false) : status.current?.focus()
                  }
                />
              </div>
            )}
          </div>
        )}
        {!summary && (
          <div className="order-tools">
            {detail || !job.parts.length ? (
              <strong>{job.parts.length ? "Parts" : "No parts listed"}</strong>
            ) : (
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={
                    (open ? "Hide" : "Show") + " parts for " + job.orderNumber
                  }
                >
                  <ChevronDown size={18} className={open ? "rotate-180" : ""} />
                  {open ? "Hide" : "Show"}{" "}
                  {job.parts.length === 1 ? "part" : "parts"}
                </Button>
              </CollapsibleTrigger>
            )}
            <div className="job-actions">
              {job.view === "board" && (
                <FeedbackDialog job={job} url={url} onMove={onMove} />
              )}
              <Button asChild variant="outline" size="sm">
                <a
                  download
                  href={url + "/packet"}
                  aria-label={`Download ZIP for ${job.orderNumber}`}
                >
                  <Download size={16} /> Download ZIP
                </a>
              </Button>
              {job.view === "board" && <Dibs url={url} />}
            </div>
          </div>
        )}
        {!summary && !!job.parts.length && (
          <CollapsibleContent>
            <PartList
              parts={job.parts}
              nda={job.nda}
              base={base}
              preview={preview}
            />
          </CollapsibleContent>
        )}
        {selection && (
          <PartViewerDialog
            selection={{ ...selection, job, base }}
            close={() => select(null)}
          />
        )}
      </Card>
    </Collapsible>
  );
}

function Dibs({ url }: { url: string }) {
  const fetcher = useFetcher<{ reserved: boolean }>();
  return (
    <fetcher.Form method="post" action={url}>
      <Button
        type="submit"
        name="intent"
        value="dibs"
        disabled={fetcher.state !== "idle"}
        title="Reserve this whole job pending staff approval"
      >
        {fetcher.state !== "idle" ? "Reserving…" : "Dibs"}
      </Button>
      {fetcher.data?.reserved === false && (
        <p role="alert">Job no longer available.</p>
      )}
    </fetcher.Form>
  );
}
