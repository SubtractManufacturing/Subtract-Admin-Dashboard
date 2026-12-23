import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import type { VendorJob, View } from "~/lib/vendor-portal/types";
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
  const needle = query.trim().toLowerCase();
  const results = jobs.filter(
    (job) =>
      !needle ||
      [
        job.orderNumber,
        job.status,
        ...job.parts.flatMap((p) => [p.name, p.material]),
      ].some((value) => value?.toLowerCase().includes(needle)),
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
        {results.slice(0, limit).map((job) => (
          <JobCard key={job.orderNumber} job={job} accountId={accountId} />
        ))}
        {!results.length && (
          <p role="status">
            {needle ? "No matching jobs." : "No jobs here yet."}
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
