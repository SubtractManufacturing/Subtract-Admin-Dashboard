import Breadcrumbs from "~/components/Breadcrumbs";
import {
  json,
  unstable_createMemoryUploadHandler,
  unstable_parseMultipartFormData,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import {
  Form,
  Link,
  useLoaderData,
  useActionData,
  useNavigation,
} from "@remix-run/react";
import { useState } from "react";
import { requireAuth, withAuthHeaders } from "~/lib/auth.server";
import { assertAuthorized } from "~/lib/authorization/authorize";
import { transfer, TransferError } from "~/lib/organizations/transfer.server";
import {
  MAX_BYTES,
  settings,
  requireCondition,
} from "~/lib/organizations/transfer-format.server";

const message = (e: unknown) =>
  e instanceof TransferError
    ? e.message
    : "Transfer unavailable. Check the key file, upload size and database state, then preview again.";
export async function loader({ request }: LoaderFunctionArgs) {
  const { actor, headers } = await requireAuth(request);
  assertAuthorized(actor, "cutover.transfer");
  headers.set("Cache-Control", "private, no-store");
  try {
    return withAuthHeaders(
      json({ here: settings().here, error: null }),
      headers,
    );
  } catch (e) {
    return withAuthHeaders(json({ here: null, error: message(e) }), headers);
  }
}
export async function action({ request }: ActionFunctionArgs) {
  const { actor, headers } = await requireAuth(request);
  assertAuthorized(actor, "cutover.transfer");
  headers.set("Cache-Control", "private, no-store");
  try {
    const length = Number(request.headers.get("Content-Length"));
    requireCondition(
      length > 0 && length <= MAX_BYTES + 16384,
      "Choose a .cutover file up to 4 MiB.",
    );
    const data = await unstable_parseMultipartFormData(
      request,
      unstable_createMemoryUploadHandler({ maxPartSize: MAX_BYTES }),
    );
    const file = data.get("bundle"),
      intent = data.get("intent");
    requireCondition(
      file &&
        typeof file !== "string" &&
        (intent === "preview" || intent === "apply"),
      "Select a review file.",
    );
    const confirm = intent === "apply";
    if (confirm)
      requireCondition(
        data.get("confirm") === "yes",
        "Confirm the import first.",
      );
    const report = await transfer(
      Buffer.from(await file.arrayBuffer()),
      { userId: actor.userId, email: actor.email },
      confirm
        ? {
            token: String(data.get("token")),
            destination: String(data.get("destination")),
          }
        : undefined,
    );
    return withAuthHeaders(json({ report, error: null }), headers);
  } catch (e) {
    return withAuthHeaders(
      json({ report: null, error: message(e) }, { status: 409 }),
      headers,
    );
  }
}
const card =
  "rounded-lg border border-gray-200 bg-white dark:bg-gray-800 dark:border-gray-700 p-5 space-y-3";
const input = "block w-full rounded border border-gray-400 p-2 bg-transparent";
const button =
  "rounded bg-blue-700 px-4 py-2 text-white font-semibold disabled:opacity-50";
const fields = {
  displayName: "Display name",
  companyName: "Company",
  contactName: "Contact",
};
export default function Transfer() {
  const { here, error } = useLoaderData<{
    here: string | null;
    error: string | null;
  }>();
  const result = useActionData<{
    report: Awaited<ReturnType<typeof transfer>> | null;
    error: string | null;
  }>();
  const busy = useNavigation().state !== "idle";
  const [changed, setChanged] = useState(false);
  const [selectedStatus, setFilter] = useState("");
  const report = changed ? null : result?.report;
  const filter = (selectedStatus === "new"
    ? report?.arrivals.length
    : report?.rows.some((row) => row.status === selectedStatus))
    ? selectedStatus
    : "";
  return (
    <main className="mx-auto max-w-6xl space-y-5 p-5 break-words text-gray-900 dark:text-gray-100">
      <Breadcrumbs items={[{ label: "Dashboard", href: "/" }, { label: "Cutover", href: "/cutover" }, { label: "Transfer reviews" }]} />
      <h1 className="text-2xl font-bold">Review export and import</h1>
      {error ? (
        <p role="alert" className={card}>
          {error}
        </p>
      ) : (
        <>
          <p>
            Connected database <strong data-testid="destination">{here}</strong>
            . Transfer runs in Shadow with maintenance off. No records are
            merged.
          </p>
          <section className={card}>
            <h2 className="text-lg font-semibold">Export decisions</h2>
            <p>
              Download encrypted names, reviews and group plans. Keep the file
              private. Enter the intended destination’s identifier from this
              page on that database.
            </p>
            <form
              action="/cutover/export"
              method="get"
              className="flex flex-wrap items-end gap-3"
            >
              <label>
                Target database
                <input
                  name="target"
                  required
                  className={input}
                  autoComplete="off"
                />
              </label>
              <button className={button}>Download export</button>
            </form>
          </section>
          <Form
            method="post"
            encType="multipart/form-data"
            className={card}
            onSubmit={() => setChanged(false)}
          >
            <h2 className="text-lg font-semibold">Import decisions</h2>
            <p>
              Preview is read-only. Applying writes eligible corrections to the
              current Customer and Vendor records and records approvals under
              your login.
            </p>
            <label className="block">
              Encrypted file (4 MiB maximum)
              <input
                name="bundle"
                type="file"
                accept=".cutover"
                required
                disabled={busy}
                onChange={() => {
                  setChanged(true);
                  setFilter("");
                }}
                className={input}
              />
            </label>
            <button
              className={button}
              name="intent"
              value="preview"
              disabled={busy}
              formNoValidate
            >
              Preview import
            </button>
            {busy && <p role="status">Checking decisions…</p>}
            {!changed && result?.error && (
              <p role="alert" className="font-semibold text-red-600">
                {result.error}
              </p>
            )}
            {report && (
              <section
                key={report.token}
                className="space-y-4"
                data-testid="transfer-report"
              >
                <h2 className="text-lg font-semibold">
                  {report.applied ? "Import complete" : "Read-only preview"} ·{" "}
                  {report.mode}
                </h2>
                <p>
                  From {report.source} · {report.exportedAt} · Intended for{" "}
                  {report.target} · Connected to <strong>{report.here}</strong>
                </p>
                <p>
                  Review rows · {report.rows.length} · Group plans ·{" "}
                  {report.groups.length}
                </p>
                <p className="font-semibold">
                  {report.eligible} decisions{" "}
                  {report.applied ? "applied" : "eligible"}
                </p>
                <ul className="flex flex-wrap gap-2">
                  {Object.entries(report.counts).map(([key, n]) => (
                    <li className="rounded border px-2 py-1" key={key}>
                      {key} · {n}
                    </li>
                  ))}
                </ul>
                <p>
                  Only corrections, approvals and eligible draft or approved
                  groups are applied. Review holds, conflicts and new arrivals
                  manually.
                </p>
                <label className="block">
                  Filter records by decision
                  <select
                    className={input}
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  >
                    <option value="">All records</option>
                    {[...new Set(report.rows.map((r) => r.status))].map(
                      (status) => (
                        <option key={status} value={status}>
                          {status} ({report.counts[status]})
                        </option>
                      ),
                    )}
                    {report.arrivals.length > 0 && (
                      <option value="new">
                        New ({report.arrivals.length})
                      </option>
                    )}
                  </select>
                </label>
                <div className="overflow-auto max-h-96">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr>
                        <th>Record</th>
                        <th>Decision</th>
                        <th>Destination before</th>
                        <th>Source proposal</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.rows
                        .filter((r) => !filter || r.status === filter)
                        .map((row) => (
                          <tr key={row.key} className="border-t align-top">
                            <th className="pr-3">{row.key}</th>
                            <td>
                              {row.status} {row.reason}
                            </td>
                            {[row.before, row.after].map((values, i) => (
                              <td key={i} className="pr-3">
                                {values
                                  ? Object.entries(fields).map(
                                      ([key, title]) => (
                                        <p
                                          key={key}
                                          className={
                                            key in row.changes
                                              ? "font-bold"
                                              : ""
                                          }
                                        >
                                          {title} ·{" "}
                                          {values[key as keyof typeof fields] ??
                                            "—"}
                                        </p>
                                      ),
                                    )
                                  : "Missing"}
                              </td>
                            ))}
                          </tr>
                        ))}
                      {(!filter || filter === "new") &&
                        report.arrivals.map((row) => (
                          <tr key={row.key}>
                            <th>{row.key}</th>
                            <td>New</td>
                            <td>{row.name}</td>
                            <td>—</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
                {report.groups.map(({ plan, status, existing }, i) => (
                  <details key={i}>
                    <summary>
                      {plan.keys.join(", ")} · {status}
                    </summary>
                    {existing.map((p) => (
                      <p key={p.survivor}>
                        Destination · {p.keys.join(", ")} · {p.status} ·
                        Survivor {p.survivor} · {p.note}
                      </p>
                    ))}
                    <p>
                      Proposed survivor · {plan.survivor} · {plan.status}
                    </p>
                    <p>{plan.note}</p>
                    {Object.entries(plan.sources).map(([k, v]) => (
                      <p key={k}>
                        {k} · {v}
                      </p>
                    ))}
                    {Object.entries(plan.contacts.into).map(([k, v]) => (
                      <p key={k}>
                        Contact {k} → {v}
                      </p>
                    ))}
                    {Object.entries(plan.contacts.fields).map(
                      ([key, choices]) => (
                        <p key={key}>
                          {key} ·{" "}
                          {Object.entries(choices)
                            .map(([k, v]) => k + " from " + v)
                            .join(", ")}
                        </p>
                      ),
                    )}
                  </details>
                ))}
                {report.applied ? (
                  <p role="status">
                    <Link className="underline" to="/cutover">
                      Run Sync and Check
                    </Link>{" "}
                    to reconcile the copy. Confirm zero differences and run Sync
                    again to verify zero repairs.
                  </p>
                ) : (
                  report.eligible > 0 && (
                    <fieldset disabled={busy} className="space-y-3">
                      <input type="hidden" name="token" value={report.token} />
                      <label className="block">
                        Type {report.here} to confirm the destination
                        <input
                          required
                          className={input}
                          name="destination"
                          autoComplete="off"
                        />
                      </label>
                      <label className="block">
                        <input
                          type="checkbox"
                          name="confirm"
                          value="yes"
                          required
                        />{" "}
                        I reviewed these changes and authorize the eligible
                        writes.
                      </label>
                      <button name="intent" value="apply" className={button}>
                        Apply eligible decisions
                      </button>
                    </fieldset>
                  )
                )}
              </section>
            )}
          </Form>
        </>
      )}
    </main>
  );
}
