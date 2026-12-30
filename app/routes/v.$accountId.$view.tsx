import {
  json,
  type LoaderFunctionArgs,
  type MetaFunction,
} from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import {
  Shell,
  titles,
  useReservationRefresh,
} from "~/components/vendor-portal/shell";
import { JobList } from "~/components/vendor-portal/JobList";
import { inShop } from "~/lib/vendor-portal/access.server";
import { requireVendorPortal, notFound } from "~/lib/vendor-portal/gate.server";
import { loadJobs } from "~/lib/vendor-portal/jobs.server";
import { unreadCount } from "~/lib/vendor-portal/updates.server";
export {
  links,
  headers,
  ErrorBoundary,
} from "~/components/vendor-portal/shell";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, vendor, source, profile, headers } = await requireVendorPortal(
    request,
    params.accountId,
  );
  const { view } = params;
  if (view !== "board" && view !== "current" && view !== "past")
    notFound(headers);
  const [jobs, unread] = await inShop(actor, () =>
    Promise.all([loadJobs(actor, { view }), unreadCount(actor)]),
  );
  return json({ vendor, source, profile, view, jobs, unread } as const, {
    headers,
  });
}
export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: (data ? titles[data.view] : "Unavailable") + " · Subtract" },
];
export default function VendorJobs() {
  const { vendor, source, profile, view, jobs, unread } =
    useLoaderData<typeof loader>();
  useReservationRefresh(source === "portal" || view !== "past");
  return (
    <Shell
      vendor={vendor}
      source={source}
      profile={profile}
      view={view}
      unread={unread}
    >
      <JobList
        key={vendor.id + view}
        jobs={jobs}
        view={view}
        accountId={vendor.id}
      />
    </Shell>
  );
}
