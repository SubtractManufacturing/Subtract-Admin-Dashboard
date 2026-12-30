import { json, redirect, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, Link, useLoaderData } from "@remix-run/react";
import Button from "~/components/admin/Button";
import AdminPageHeader from "~/components/admin/PageHeader";
import PortalSetupWarning from "~/components/admin/PortalSetupWarning";
import UsersTabs from "~/components/admin/UsersTabs";
import { requireStaff } from "~/lib/auth.server";
import { canUserAccessAdminConsole } from "~/lib/featureFlags";
import { listPortalAccounts } from "~/lib/portal/memberships.server";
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
      ...(await listPortalAccounts(search)),
    },
    { headers },
  );
}

const muted = "text-xs text-gray-500 dark:text-gray-400";
const linkStyle =
  "font-medium text-[#840606] hover:underline dark:text-red-400";

export default function PortalUsers() {
  const { accounts, search, setupProblem, truncated } =
    useLoaderData<typeof loader>();
  return (
    <div className="mx-auto md:max-w-[calc(100vw-16rem)]">
      <AdminPageHeader
        breadcrumbs={[
          { label: "Admin", href: "/admin" },
          { label: "Users", href: "/admin/users" },
          { label: "Portal users" },
        ]}
      />
      <div className="px-4 py-6 text-sm text-gray-900 sm:px-6 lg:px-10 lg:py-8 dark:text-white">
        <UsersTabs current="portal" />
        <h1 className="text-2xl font-semibold">Portal users</h1>
        <p className="mt-2 text-gray-500 dark:text-gray-400">
          Find a person or a vendor or customer account. Open the account to
          invite someone or change their access.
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
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white dark:border-slate-700 dark:bg-slate-800">
          <table className="w-full min-w-[36rem] text-left" aria-label="Portal accounts">
            <thead className="bg-gray-50 text-xs text-gray-500 dark:bg-slate-900 dark:text-gray-400">
              <tr>
                {["Business", "Account type", "People", "Status"].map(
                  (column) => (
                    <th key={column} scope="col" className="px-4 py-3 font-medium">
                      {column}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-slate-700 [&_td]:px-4 [&_td]:py-3 [&_td]:align-top">
              {accounts.map((account) => (
                <tr key={account.accountId}>
                  <td>
                    <Link
                      to={`/admin/users/portal/${account.accountId}`}
                      className={linkStyle}
                    >
                      {account.name}
                    </Link>
                  </td>
                  <td className="capitalize">{account.type}</td>
                  <td className="break-all">
                    {account.members.map((email) => (
                      <p key={email}>{email}</p>
                    ))}
                    {account.invited.map((email) => (
                      <p key={email}>
                        {email} <span className={muted}>Invited</span>
                      </p>
                    ))}
                    {!account.members.length && !account.invited.length && "—"}
                  </td>
                  <td>
                    {account.suspendedAt ? (
                      <span className="text-red-700 dark:text-red-400">
                        Suspended
                      </span>
                    ) : account.members.length ? (
                      "Active"
                    ) : (
                      "No access yet"
                    )}
                  </td>
                </tr>
              ))}
              {!accounts.length && (
                <tr>
                  <td
                    colSpan={4}
                    className="text-center text-gray-500 dark:text-gray-400"
                  >
                    {search
                      ? "No matching accounts."
                      : "Nobody has portal access yet. Search for a business to invite someone."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {truncated && (
          <p className="mt-3 text-gray-500 dark:text-gray-400">
            Showing the first 100 accounts. Search to narrow the list.
          </p>
        )}
      </div>
    </div>
  );
}
