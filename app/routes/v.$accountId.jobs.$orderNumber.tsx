import {
  json,
  redirect,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
  type MetaFunction,
} from "@remix-run/node";
import { Link, useLoaderData } from "@remix-run/react";
import { ArrowLeft } from "lucide-react";
import {
  Shell,
  titles,
  useReservationRefresh,
} from "~/components/vendor-portal/shell";
import { JobCard } from "~/components/vendor-portal/JobCard";
import { Button } from "~/components/ui/button";
import { requireVendorPortal, notFound } from "~/lib/vendor-portal/gate.server";
import { loadJobs } from "~/lib/vendor-portal/jobs.server";
import { loadJobDetails } from "~/lib/vendor-portal/details.server";
import { advanceJob } from "~/lib/vendor-portal/progress.server";
import { uploadJobDocuments } from "~/lib/vendor-portal/uploads.server";
import { reserveJob } from "~/lib/job-board/reservations.server";
import { reportJob, unreadCount } from "~/lib/vendor-portal/updates.server";
export {
  links,
  headers,
  ErrorBoundary,
} from "~/components/vendor-portal/shell";

export async function action({ request, params }: ActionFunctionArgs) {
  const { actor, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  if (
    request.method !== "POST" ||
    request.headers.get("Origin") !== new URL(request.url).origin ||
    !params.orderNumber
  )
    notFound(headers);
  if (
    request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("multipart/form-data")
  )
    return uploadJobDocuments(actor, params.orderNumber, request, headers);
  const form = await request.formData();
  if (form.get("intent") === "report")
    return reportJob(actor, params.orderNumber, form, headers);
  if (form.get("intent") === "advance")
    return advanceJob(actor, params.orderNumber, form, headers);
  if (form.get("intent") !== "dibs") notFound(headers);
  const reserved = await reserveJob(actor, params.orderNumber);
  if (!reserved) return json({ reserved }, { status: 409, headers });
  return redirect(
    `/v/${actor.vendorAccountId}/jobs/${encodeURIComponent(params.orderNumber)}`,
    { status: 303, headers },
  );
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, vendor, profile, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  if (!params.orderNumber) notFound(headers);
  const jobs = await loadJobs(actor, { orderNumber: params.orderNumber });
  if (jobs.length !== 1) notFound(headers);
  const job = jobs[0];
  const details =
    job.view === "board" || job.reserved
      ? null
      : await loadJobDetails(actor, params.orderNumber, headers);
  return json(
    { vendor, profile, job, details, unread: await unreadCount(actor) },
    { headers },
  );
}
export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: (data?.job.orderNumber ?? "Unavailable") + " · Subtract" },
];
export default function VendorJobPage() {
  const { vendor, profile, job, details, unread } =
    useLoaderData<typeof loader>();
  useReservationRefresh(job.view === "board" || !!job.reserved);
  return (
    <Shell vendor={vendor} profile={profile} view={job.view} unread={unread}>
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
        details={details}
      />
    </Shell>
  );
}
