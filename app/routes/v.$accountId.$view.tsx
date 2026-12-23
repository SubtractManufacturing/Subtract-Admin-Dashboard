import {
  json,
  type LoaderFunctionArgs,
  type MetaFunction,
} from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { Shell, titles } from "~/components/vendor-portal/shell";
import { JobList } from "~/components/vendor-portal/JobList";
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
  const { view } = params;
  if (view !== "board" && view !== "current" && view !== "past")
    notFound(headers);
  return json(
    { vendor, view, jobs: await loadJobs(actor, { view }) } as const,
    { headers },
  );
}
export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: (data ? titles[data.view] : "Unavailable") + " · Subtract" },
];
export default function VendorJobs() {
  const { vendor, view, jobs } = useLoaderData<typeof loader>();
  return (
    <Shell vendor={vendor} view={view}>
      <JobList
        key={vendor.id + view}
        jobs={jobs}
        view={view}
        accountId={vendor.id}
      />
    </Shell>
  );
}
