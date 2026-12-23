import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "~/components/ui/collapsible";
import type { VendorJob } from "~/lib/vendor-portal/types";
import { JobFacts } from "./JobFacts";
import { PartList } from "./PartList";
import { PartViewerDialog, type Selection } from "./PartViewerDialog";

export function JobCard({
  job,
  accountId,
  detail = false,
}: {
  job: VendorJob;
  accountId: string;
  detail?: boolean;
}) {
  const [selection, select] = useState<Selection | null>(null);
  const [open, setOpen] = useState(detail);
  const reason = useId();
  const url =
    "/v/" + accountId + "/jobs/" + encodeURIComponent(job.orderNumber);
  const base = url + "/files/";
  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <Card
        className="order-card"
        role="group"
        aria-label={"Job " + job.orderNumber}
      >
        <JobFacts job={job} base={base} url={detail ? undefined : url} />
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
          {job.view === "board" && (
            <div className="request" title="Not connected yet">
              <span id={reason}>Not connected yet</span>
              <Button
                variant={detail ? "default" : "outline"}
                disabled
                aria-describedby={reason}
              >
                I’m interested
              </Button>
            </div>
          )}
        </div>
        {!!job.parts.length && (
          <CollapsibleContent>
            <PartList
              parts={job.parts}
              nda={job.nda}
              base={base}
              preview={(index, trigger) =>
                select({ index, trigger, job, base })
              }
            />
          </CollapsibleContent>
        )}
        {selection && (
          <PartViewerDialog selection={selection} close={() => select(null)} />
        )}
      </Card>
    </Collapsible>
  );
}
