import { useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import type { VendorJob, View } from "~/lib/vendor-portal/types";
import { PutBack } from "./FeedbackDialog";
import { JobCard } from "./JobCard";
import { titles } from "./shell";

const pageSize = 20;
export function JobList({
  jobs,
  view,
  accountId,
}: {
  jobs: VendorJob[];
  view: View;
  accountId: string;
}) {
  const [query, setQuery] = useState("");
  const [high, setHigh] = useState(false);
  const [limit, setLimit] = useState(pageSize);
  const [hidden, setHidden] = useState(false);
  const [move, setMove] = useState<{ number: string; hidden: boolean }>();
  const status = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (move) status.current?.focus();
  }, [move]);
  const count = jobs.filter((job) => job.feedback?.notInterested).length;
  const needle = query.trim().toLowerCase();
  const results = jobs.filter(
    (job) =>
      !!job.feedback?.notInterested === hidden &&
      (!needle ||
        [
          job.orderNumber,
          job.status,
          ...job.parts.flatMap((p) => [p.name, p.material]),
        ].some((value) => value?.toLowerCase().includes(needle))),
  );
  if (view !== "past")
    results.sort((a, b) =>
      high
        ? Number(b.vendorPay ?? -1) - Number(a.vendorPay ?? -1)
        : (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"),
    );
  return (
    <>
      <div className="bar">
        <h1>{titles[view]}</h1>
        <div className="tools">
          <Input
            type="search"
            placeholder="Search jobs or parts"
            aria-label="Search jobs"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(pageSize);
            }}
          />
          {view === "board" && (count > 0 || hidden) && (
            <div className="sort" role="group" aria-label="Board filter">
              {["Open", "Not interested (" + count + ")"].map((label, i) => (
                <Button
                  key={label}
                  size="sm"
                  variant="ghost"
                  aria-pressed={hidden === !!i}
                  onClick={() => {
                    setHidden(!!i);
                    setLimit(pageSize);
                    setMove(undefined);
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
          )}
          {view === "board" && (
            <div className="sort" role="group" aria-label="Sort jobs">
              {["Due first", "Highest pay"].map((label, i) => (
                <Button
                  key={label}
                  size="sm"
                  variant="ghost"
                  aria-pressed={high === !!i}
                  onClick={() => {
                    setHigh(!!i);
                    setLimit(pageSize);
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="grid gap-4">
        {move && (
          <div
            className="feedback-status"
            ref={status}
            tabIndex={-1}
            role="status"
          >
            {move.number}{" "}
            {move.hidden
              ? "moved to Not interested."
              : "put back on your board."}
            {move.hidden && (
              <PutBack
                undo
                url={
                  "/v/" + accountId + "/jobs/" + encodeURIComponent(move.number)
                }
                onSaved={() => setMove({ number: move.number, hidden: false })}
              />
            )}
          </div>
        )}
        {results.slice(0, limit).map((job) => (
          <JobCard
            key={job.orderNumber}
            job={job}
            accountId={accountId}
            onMove={(next) =>
              setMove({ number: job.orderNumber, hidden: next })
            }
          />
        ))}
        {!results.length && (
          <p role="status">
            {needle
              ? "No matching jobs."
              : hidden
                ? "No jobs marked Not interested."
                : count
                  ? "All jobs are under Not interested."
                  : "No jobs here yet."}
          </p>
        )}
        {limit < results.length && (
          <Button variant="outline" onClick={() => setLimit(limit + pageSize)}>
            Show more ({results.length - limit} remaining)
          </Button>
        )}
      </div>
    </>
  );
}
