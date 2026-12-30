import { json, redirect, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, Link, useLoaderData } from "@remix-run/react";
import Button from "~/components/admin/Button";
import AdminPageHeader from "~/components/admin/PageHeader";
import { loadAccessHistory } from "~/lib/access-history.server";
import { requireStaff } from "~/lib/auth.server";
import { canUserAccessAdminConsole } from "~/lib/featureFlags";

export const headers = () => ({ "Cache-Control": "private, no-store" });

export async function loader({ request }: LoaderFunctionArgs) {
  const { actor, headers } = await requireStaff(request);
  headers.set("Cache-Control", "private, no-store");
  if (!(await canUserAccessAdminConsole(actor.role))) {
    throw redirect("/", { headers });
  }
  return json(await loadAccessHistory(new URL(request.url).searchParams), {
    headers,
  });
}

const views = [
  { key: "files", title: "Portal files" },
  { key: "sign-ins", title: "Sign-ins" },
] as const;

const actions = {
  preview: "Preview request",
  download: "Download request",
  packet: "Packet request",
};

const linkStyle =
  "font-medium text-[#840606] hover:underline dark:text-red-400";
const muted = "text-xs text-gray-500 dark:text-gray-400";

function Timestamp({ value }: { value: string }) {
  return (
    <time dateTime={value} className="whitespace-nowrap tabular-nums">
      {value.slice(0, 10)} <span className={muted}>{value.slice(11, 19)}</span>
    </time>
  );
}

type FileRow = Extract<
  Awaited<ReturnType<typeof loadAccessHistory>>,
  { view: "files" }
>["rows"][number];

function FileInfo({
  row,
}: {
  row: Pick<FileRow, "fileName" | "details" | "action">;
}) {
  const { details, fileName, action } = row;
  const entries = details.map(({ name, revision, version }, index) => (
    <li key={index}>
      {name}
      {revision && <span className={muted}> · Rev {revision}</span>}
      {version != null && <span className={muted}> · Version {version}</span>}
    </li>
  ));
  if (action !== "packet")
    return entries.length ? <ul>{entries}</ul> : fileName || "—";
  return (
    <>
      {fileName || "Job packet"}
      {entries.length > 0 && (
        <details className="mt-1">
          <summary className={`cursor-pointer ${linkStyle}`}>
            {entries.length} {entries.length === 1 ? "file" : "files"}
          </summary>
          <ul className="mt-1 space-y-1">{entries}</ul>
        </details>
      )}
    </>
  );
}

export default function AccessHistory() {
  const data = useLoaderData<typeof loader>();
  const { view, filter, source } = data;
  const files = view === "files";
  const field = files ? "job" : "email";
  const columns = files
    ? ["Time (UTC)", "Person", "Account", "Job", "Request", "File"]
    : ["Time (UTC)", "Email entered", "Site", "Sign-in result"];

  function pageLink(direction: "older" | "newer") {
    const params = new URLSearchParams({
      view,
      [direction]: String(data[direction]),
    });
    if (filter) params.set(field, filter);
    if (source) params.set("source", source);
    return "?" + params;
  }

  return (
    <div className="mx-auto md:max-w-[calc(100vw-16rem)]">
      <AdminPageHeader
        breadcrumbs={[
          { label: "Admin", href: "/admin" },
          { label: "Access History" },
        ]}
      />
      <div className="px-4 py-6 text-sm text-gray-900 sm:px-6 lg:px-10 lg:py-8 dark:text-white">
        <h1 className="text-2xl font-semibold">Access History</h1>
        <nav
          aria-label="Access history"
          className="mt-6 flex gap-6 border-b border-gray-200 dark:border-slate-700"
        >
          {views.map(({ key, title }) => (
            <Link
              key={key}
              to={`?view=${key}`}
              aria-current={view === key ? "page" : undefined}
              className={`-mb-px border-b-2 pb-3 font-medium no-underline ${
                view === key
                  ? "border-[#840606] text-[#840606] dark:border-red-400 dark:text-red-400"
                  : "border-transparent text-gray-500 hover:border-gray-300 dark:text-gray-400"
              }`}
            >
              {title}
            </Link>
          ))}
        </nav>
        <p className="mt-4 text-gray-500 dark:text-gray-400">
          {files
            ? "These requests show when the server prepared a file. They cannot confirm whether anyone received or opened it."
            : "Attempts recorded by the staff and portal login forms. A successful sign-in alone does not establish access to staff tools or a particular account."}
        </p>
        <Form
          method="get"
          key={view + filter + source}
          className="my-4 flex flex-wrap items-center gap-3"
        >
          <input type="hidden" name="view" value={view} />
          <label htmlFor="history-filter" className="font-medium">
            {files ? "Job number" : "Email"}
          </label>
          <input
            id="history-filter"
            className="w-64 max-w-full rounded-md border border-gray-300 bg-white px-3 py-2 dark:border-slate-600 dark:bg-slate-800"
            type={files ? "search" : "email"}
            name={field}
            defaultValue={filter}
            maxLength={files ? 100 : 320}
          />
          {!files && (
            <>
              <label htmlFor="history-source" className="font-medium">
                Site
              </label>
              <select
                id="history-source"
                name="source"
                defaultValue={source ?? ""}
                className="rounded-md border border-gray-300 bg-white py-2 pl-3 pr-8 dark:border-slate-600 dark:bg-slate-800"
              >
                <option value="">All sites</option>
                <option value="staff">Staff</option>
                <option value="portal">Portal</option>
              </select>
            </>
          )}
          <Button type="submit">Filter</Button>
          {(filter || source) && (
            <Link to={`?view=${view}`} className={linkStyle}>
              Clear
            </Link>
          )}
        </Form>

        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white dark:border-slate-700 dark:bg-slate-800">
          <table
            className="w-full text-left"
            aria-label={
              files ? "Portal file requests" : "Sign-in attempts"
            }
          >
            <thead className="bg-gray-50 text-xs text-gray-500 dark:bg-slate-900 dark:text-gray-400">
              <tr>
                {columns.map((column) => (
                  <th
                    key={column}
                    scope="col"
                    className="whitespace-nowrap px-4 py-3 font-medium"
                  >
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-slate-700 [&_td]:px-4 [&_td]:py-3 [&_td]:align-top">
              {data.view === "files"
                ? data.rows.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <Timestamp value={row.createdAt} />
                      </td>
                      <td className="break-words">
                        {row.email || row.userId}
                        <p className={muted}>
                          {row.source === "staff"
                            ? "Staff preview"
                            : "Portal user"}
                        </p>
                      </td>
                      <td>
                        {row.accountName || row.accountId}
                        <p className={`capitalize ${muted}`}>
                          {row.accountType}
                        </p>
                      </td>
                      <td>{row.job}</td>
                      <td>{actions[row.action]}</td>
                      <td className="min-w-44 break-all">
                        <FileInfo row={row} />
                      </td>
                    </tr>
                  ))
                : data.rows.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <Timestamp value={row.createdAt} />
                      </td>
                      <td className="break-all">{row.email}</td>
                      <td>{row.source === "portal" ? "Portal" : "Staff"}</td>
                      <td
                        className={
                          row.success
                            ? "text-green-700 dark:text-green-400"
                            : "text-red-700 dark:text-red-400"
                        }
                      >
                        {row.success ? "Succeeded" : "Failed"}
                      </td>
                    </tr>
                  ))}
              {!data.rows.length && (
                <tr>
                  <td
                    colSpan={columns.length}
                    className="text-center text-gray-500 dark:text-gray-400"
                  >
                    {files
                      ? "No file requests found."
                      : "No sign-in attempts found."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <nav aria-label="History pages" className="mt-4 flex justify-between">
          {data.newer && (
            <Link className={linkStyle} to={pageLink("newer")}>
              Newer
            </Link>
          )}
          {data.older && (
            <Link className={`ml-auto ${linkStyle}`} to={pageLink("older")}>
              Older
            </Link>
          )}
        </nav>
      </div>
    </div>
  );
}
