import { json, redirect, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, Link, useLoaderData } from "@remix-run/react";
import Button from "~/components/admin/Button";
import AdminPageHeader from "~/components/admin/PageHeader";
import PortalSetupWarning from "~/components/admin/PortalSetupWarning";
import UsersTabs from "~/components/admin/UsersTabs";
import { requireStaff } from "~/lib/auth.server";
import { canUserAccessAdminConsole } from "~/lib/featureFlags";
import { listPortalInvitations } from "~/lib/portal/memberships.server";
import { portalProblem } from "~/lib/portal/readiness.server";

export const headers = () => ({ "Cache-Control": "private, no-store" });

export async function loader({ request }: LoaderFunctionArgs) {
  const { actor, headers } = await requireStaff(request);
  headers.set("Cache-Control", "private, no-store");
  if (!(await canUserAccessAdminConsole(actor.role))) {
    throw redirect("/", { headers });
  }
  const search =
    new URL(request.url).searchParams.get("q")?.trim().slice(0, 200) ?? "";
  return json(
    {
      search,
      setupProblem: await portalProblem(),
      ...(await listPortalInvitations(search)),
    },
    { headers },
  );
}

const muted = "text-xs text-gray-500 dark:text-gray-400";
const linkStyle =
  "font-medium text-[#840606] hover:underline dark:text-red-400";
const badge = "rounded px-2 py-1 text-xs font-semibold capitalize";
const badges = {
  pending:
    "bg-yellow-50 text-yellow-700 dark:bg-yellow-900/20 dark:text-yellow-400",
  expired: "bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-400",
  canceled: "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300",
};

const utc = (value: string) =>
  `${value.slice(0, 10)} ${value.slice(11, 16)} UTC`;

export default function PortalInvitations() {
  const { invitations, search, setupProblem, truncated } =
    useLoaderData<typeof loader>();
  return (
    <div className="mx-auto md:max-w-[calc(100vw-16rem)]">
      <AdminPageHeader
        breadcrumbs={[
          { label: "Admin", href: "/admin" },
          { label: "Users", href: "/admin/users" },
          { label: "Invitations" },
        ]}
      />
      <div className="px-4 py-6 text-sm text-gray-900 sm:px-6 lg:px-10 lg:py-8 dark:text-white">
        <UsersTabs current="invitations" />
        <h1 className="text-2xl font-semibold">Invitations</h1>
        <p className="mt-2 text-gray-500 dark:text-gray-400">
          Portal invitations that have not been accepted. Open an account to
          reissue or cancel one. Staff invitations appear as pending under{" "}
          <Link to="/admin/users" className={linkStyle}>
            Staff
          </Link>
          .
        </p>
        <PortalSetupWarning problem={setupProblem} />
        <Form
          method="get"
          key={search}
          className="my-4 flex flex-wrap items-center gap-3"
        >
          <input
            aria-label="Business or email"
            placeholder="Business or email"
            className="w-72 max-w-full rounded-md border border-gray-300 bg-white px-3 py-2 dark:border-slate-600 dark:bg-slate-800"
            type="search"
            name="q"
            defaultValue={search}
            maxLength={200}
          />
          <Button type="submit">Search</Button>
          {search && (
            <Link to="?" className={linkStyle}>
              Clear
            </Link>
          )}
        </Form>
        <ul
          aria-label="Portal invitations"
          className="rounded-xl border border-gray-200 bg-white dark:border-slate-700 dark:bg-slate-800"
        >
          {invitations.map((invite) => (
            <li
              key={invite.id}
              className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 px-4 py-3 last:border-0 dark:border-slate-700"
            >
              <div className="min-w-0">
                <p className="break-all font-medium">{invite.email}</p>
                <p className="mt-0.5">
                  {invite.name} ({invite.type})
                  {invite.accountStatus && (
                    <span className="text-red-700 dark:text-red-400">
                      {" · "}Account {invite.accountStatus}
                    </span>
                  )}
                </p>
                <p className={`mt-0.5 ${muted}`}>
                  {invite.sentAt
                    ? `Sent ${utc(invite.sentAt)}`
                    : "Email not confirmed as sent"}
                  {" · "}
                  {invite.canceledAt
                    ? `Canceled ${utc(invite.canceledAt)}`
                    : `${invite.status === "expired" ? "Expired" : "Expires"} ${utc(invite.expiresAt)}`}
                </p>
              </div>
              <div className="flex items-center gap-4">
                <span className={`${badge} ${badges[invite.status]}`}>
                  {invite.status}
                </span>
                <Link
                  to={`/admin/users/portal/${invite.accountId}`}
                  aria-label={`Manage ${invite.email} at ${invite.name} (${invite.type})`}
                  className={linkStyle}
                >
                  Manage
                </Link>
              </div>
            </li>
          ))}
          {!invitations.length && (
            <li className="px-4 py-3 text-center text-gray-500 dark:text-gray-400">
              {search ? "No matching invitations." : "No open or canceled invitations."}
            </li>
          )}
        </ul>
        {truncated && (
          <p className="mt-3 text-gray-500 dark:text-gray-400">
            Showing the first 100 invitations. Search to narrow the list.
          </p>
        )}
      </div>
    </div>
  );
}
