import {
  json,
  type LoaderFunctionArgs,
  type MetaFunction,
} from "@remix-run/node";
import { Link, useLoaderData } from "@remix-run/react";
import { ArrowLeft } from "lucide-react";
import { Shell, titles } from "~/components/vendor-portal/shell";
import { JobCard } from "~/components/vendor-portal/JobCard";
import { Button } from "~/components/ui/button";
import { requireVendorPortal, notFound } from "~/lib/vendor-portal/gate.server";
import { loadJobs } from "~/lib/vendor-portal/jobs.server";
export {
  links,
  headers,
  ErrorBoundary,
} from "~/components/vendor-portal/shell";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, vendor, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  if (!params.orderNumber) notFound(headers);
  const jobs = await loadJobs(actor, { orderNumber: params.orderNumber });
  if (jobs.length !== 1) notFound(headers);
  return json({ vendor, job: jobs[0] }, { headers });
}
export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: (data?.job.orderNumber ?? "Unavailable") + " · Subtract" },
];
export default function VendorJobPage() {
  const { vendor, job } = useLoaderData<typeof loader>();
  return (
    <Shell vendor={vendor} view={job.view}>
      <Button variant="link" asChild className="my-3 px-0">
        <Link to={"/v/" + vendor.id + "/" + job.view}>
          <ArrowLeft size={16} />
          {titles[job.view]}
        </Link>
      </Button>
      <JobCard
        key={vendor.id + job.orderNumber}
        job={job}
        accountId={vendor.id}
        detail
      />
    </Shell>
  );
}
