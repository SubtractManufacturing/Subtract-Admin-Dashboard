import { APP_TIMEZONE } from "~/lib/business-days";
import { repairLegacy, repairToken } from "~/lib/organizations/repair.server";
import { drainSwitch, lastDrainId, resumeWrites, unlock } from "~/lib/organizations/unlock.server";
import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { useState } from "react";

import Breadcrumbs from "~/components/Breadcrumbs";
import Button from "~/components/shared/Button";
import { requireAuth, withAuthHeaders } from "~/lib/auth.server";
import { assertAuthorized } from "~/lib/authorization/authorize";
import { runCheck } from "~/lib/organizations/check.server";
import { loadGroups } from "~/lib/organizations/groups.server";
import type { CheckReport } from "~/lib/organizations/check.server";
import { differencePage } from "~/lib/organizations/difference-page";
import type { DifferenceArea } from "~/lib/organizations/differences";
import { loadReviewRows, reviewProgress } from "~/lib/organizations/review.server";
import { enterSwitch, GateError, getCutoverStage, STAGE_LABELS } from "~/lib/organizations/stage.server";
import {
  getLastSync,
  runSync,
  SyncError,
  type SyncResult,
} from "~/lib/organizations/sync.server";

/**
 * Staged cutover to Organizations (ADR-0014): the status page. Admin and Dev
 * only. Switch and Unlock require separate confirmations.
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const { actor, headers } = await requireAuth(request);
  assertAuthorized(actor, "cutover.view");

  const stage = await getCutoverStage();
  if (stage?.stage === "unlocked") return withAuthHeaders(json({ unlocked: true as const }), headers);
  const [lastSync, check, reviewRows, groups] = await Promise.all([
    getLastSync(),
    runCheck(),
    loadReviewRows(),
    loadGroups(),
  ]);

  return withAuthHeaders(
    json({
      unlocked: false as const,
      drainId: stage?.maintenanceGate ? await lastDrainId() : null,
      stage: stage
        ? { value: stage.stage, label: STAGE_LABELS[stage.stage], changedAt: stage.changedAt, gated: stage.maintenanceGate }
        : null,
      lastSync,
      check: stage?.stage !== "switch" ? check : { ...check, differences: check.differences.map(row => ({
        ...row, repair: row.legacyType && row.legacyId ? repairToken(check.differences,row.legacyType,row.legacyId) : null,
      })) },
      review: reviewProgress(reviewRows),
      groups: groups.progress,
    }),
    headers,
  );
}

export async function action({ request }: ActionFunctionArgs) {
  const { actor, headers } = await requireAuth(request);
  // Refuse non-staff before consuming the body.
  assertAuthorized(actor, "cutover.sync");
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "repair" || intent === "switch" || intent === "drain" || intent === "resume" || intent === "unlock") {
    assertAuthorized(actor, (intent === "switch" || intent === "repair") ? "cutover.switch" : "cutover.unlock");
    try {
      if (intent === "repair") {
        const type = form.get("type");
        const id = Number(form.get("id"));
        if ((type !== "customer" && type !== "vendor") || !Number.isSafeInteger(id) || form.get("confirmation")!=="REPAIR")
          throw new GateError("Confirm the record to repair");
        await repairLegacy(type,id,String(form.get("token") ?? ""),actor);
      } else if (intent === "switch") {
        if (form.get("confirmation") !== "SWITCH") throw new GateError("Type SWITCH to confirm.");
        await enterSwitch(actor);
      } else if (intent === "drain") {
        if (form.get("confirmation") !== "DRAIN") throw new GateError("Type DRAIN to pause writes.");
        await drainSwitch(actor);
      } else if (intent === "resume") {
        await resumeWrites(actor, String(form.get("drainId") ?? ""), String(form.get("confirmation") ?? ""));
      } else {
        const report = await unlock(actor, { drainId: String(form.get("drainId") ?? ""),
          snapshotId: String(form.get("snapshotId") ?? ""), verified: form.get("verified") === "on",
          confirmation: String(form.get("confirmation") ?? "") });
        return withAuthHeaders(json({ ok: true, report }), headers);
      }
      return withAuthHeaders(json({ ok:true }), headers);
    } catch (error) {
      if (!(error instanceof GateError)) throw error;
      return withAuthHeaders(json({ ok:false, error:error.message }, { status:409 }), headers);
    }
  }
  if (intent !== "sync") {
    return withAuthHeaders(json({ ok: false as const, error: "Unknown action" }, { status: 400 }), headers);
  }

  try {
    const result = await runSync({ userId: actor.userId, email: actor.email });
    return withAuthHeaders(json({ ok: true as const, result }), headers);
  } catch (error) {
    if (!(error instanceof SyncError)) throw error;
    return withAuthHeaders(json({ ok: false as const, error: error.message }, { status: 409 }), headers);
  }
}

const formatTime = (value: string | Date | null | undefined) =>
  value ? new Date(value).toLocaleString("en-US", { timeZone: APP_TIMEZONE }) : "never";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const card =
  "rounded-lg border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-700 dark:bg-gray-800";
const heading = "text-lg font-semibold text-gray-900 dark:text-gray-100";
const muted = "text-sm text-gray-600 dark:text-gray-400";

export default function CutoverStatus() {
  const data = useLoaderData<typeof loader>();
  if (data.unlocked) return <UnlockedStatus />;
  return <BeforeUnlock data={data} />;
}

function UnlockedStatus() {
  const result = useActionData<typeof action>();
  return <section className={`${card} mx-4 my-6 space-y-3 sm:mx-6 lg:mx-10`}>
    <Breadcrumbs items={[{ label: "Dashboard", href: "/" }, { label: "Cutover" }]} />
    <h1 className="text-2xl font-semibold">Unlocked</h1>
    <p>Organizations are live. Legacy records are frozen. Recovery requires a verified restore.</p>
    {result && "report" in result && <p>{result.report.applied.length} groups applied, {result.report.held.length} held for review.</p>}
  </section>;
}

function BeforeUnlock({ data }: { data: Exclude<ReturnType<typeof useLoaderData<typeof loader>>, {unlocked:true}> }) {
  const { stage, lastSync, review, groups } = data;
  // Dates arrive as strings; nothing below reads them as Date.
  const check = data.check as unknown as CheckReport;
  const actionData = useActionData<typeof action>() as
    | { ok: true; result: SyncResult }
    | { ok: false; error: string }
    | undefined;
  const navigation = useNavigation();
  const syncing = navigation.state !== "idle" && navigation.formData?.get("intent") === "sync";
  const checking = navigation.state === "loading" && !navigation.formData;
  const [requestedPage, setPage] = useState(1);
  const [filter, setArea] = useState<DifferenceArea | "all">("all");

  const inShadow = stage?.value === "shadow";
  const next = inShadow ? "switch" : stage?.gated ? "unlock" : "drain";
  const ready = stage && check.total === 0 && (!inShadow || review.reviewed === review.total);
  const area = check.byArea.some(row => row.area === filter) ? filter : "all";
  const { page, pages, rows: differences } = differencePage(check.differences, area, requestedPage);

  return (
    <div className="mx-auto max-w-[1920px]">
      <div className="px-10 py-2.5">
        <Breadcrumbs items={[{ label: "Dashboard", href: "/" }, { label: "Cutover" }]} />
      </div>
      <div className="space-y-6 px-4 pb-10 sm:px-6 lg:px-10">
        <header className="space-y-2">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
            Cutover to Organizations
          </h1>
          <p className={`max-w-3xl ${muted}`}>
            Customers and Vendors are moving to Organizations, Contacts and accounts in stages.
            Staff keep using the app as it is. This page shows where the move stands and offers the
            actions that are valid for the current stage.
          </p>
        </header>

        <section aria-labelledby="stage-heading" className={card} data-testid="cutover-stage">
          <h2 id="stage-heading" className={heading}>
            Stage
          </h2>
          <dl className="mt-3 grid gap-4 sm:grid-cols-3">
            <div>
              <dt className={muted}>Current stage</dt>
              <dd className="text-xl font-bold text-gray-900 dark:text-gray-100" data-testid="stage-value">
                {stage ? stage.label : "Not recorded"}
              </dd>
              {stage && <dd className={muted}>since {formatTime(stage.changedAt)}</dd>}
            </div>
            <div>
              <dt className={muted}>Live tables</dt>
              <dd className="font-semibold text-gray-900 dark:text-gray-100" data-testid="live-tables">
                {inShadow
                  ? "The old tables (customers, vendors)"
                  : "Organizations, Contacts and accounts"}
              </dd>
              <dd className={muted}>
                {inShadow
                  ? "Staff access and intake are paused. Complete reviews, Sync and Check before Switch."
                  : "Switch keeps legacy records for rollback. Approved groups remain separate until Unlock."}
              </dd>
            </div>
            <div>
              <dt className={muted}>Old records</dt>
              <dd className="font-semibold text-gray-900 dark:text-gray-100">
                {plural(check.counts.customers, "Customer")}, {plural(check.counts.vendors, "Vendor")}
              </dd>
              <dd className={muted}>
                copied to {plural(check.counts.organizations, "Organization")},{" "}
                {plural(check.counts.contacts, "Contact")}, {plural(check.counts.accounts, "account")}
              </dd>
            </div>
          </dl>
        </section>

        {stage && <section className={card}>
          <h2 className={heading}>{inShadow ? "Switch to Organizations" : stage.gated ? "Verify the snapshot before Unlock" : "Prepare for Unlock"}</h2>
          <p className={muted}>{inShadow
            ? "Confirm all release A writers are stopped, the snapshot is verified and auditing is ready. Groups stay separate."
            : stage.gated ? "Writes are paused. Reconcile final saves and verify the snapshot taken after this pause. Unlock applies approved groups and ends rollback to Shadow."
            : "After the soak and audit review, drain writers before taking the snapshot. This step pauses staff and intake."}</p>
          <Form method="post" className="mt-3 flex flex-wrap items-center gap-3">
            <input type="hidden" name="intent" value={next} />
            {next === "unlock" && <>
              <input type="hidden" name="drainId" value={data.drainId ?? ""} />
              <label>Snapshot ID <input name="snapshotId" required /></label>
              <label><input name="verified" type="checkbox" required /> Snapshot verified</label>
            </>}
            <label>Type {next.toUpperCase()} <input key={next} name="confirmation" required pattern={next.toUpperCase()} /></label>
            <Button type="submit" disabled={(inShadow && stage.gated) || !ready || navigation.state !== "idle"}>{next === "drain" ? "Pause writes" : next === "switch" ? "Switch" : "Unlock"}</Button>
          </Form>
          {stage.gated && data.drainId && <Form method="post" className="mt-4 flex flex-wrap items-center gap-3 border-t pt-4">
            <input type="hidden" name="intent" value="resume" />
            <input type="hidden" name="drainId" value={data.drainId} />
            <p className={muted}>Cancel this pause to allow {stage.label} writes. A new pause and snapshot will be required before Unlock.</p>
            <label>Type RESUME <input name="confirmation" required pattern="RESUME" /></label>
            <Button type="submit" variant="secondary" disabled={navigation.state !== "idle"}>Cancel pause</Button>
          </Form>}
          {actionData && !actionData.ok && <p role="alert">{actionData.error}</p>}
        </section>}
        {inShadow && <section aria-labelledby="sync-heading" className={card} data-testid="cutover-sync">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <h2 id="sync-heading" className={heading}>
                Sync
              </h2>
              <p className={`max-w-2xl ${muted}`}>
                Updates the copy from the old Customers and Vendors, including edits, archives
                and merges made since the last run. It never changes an old record.
              </p>
              <p className={muted} data-testid="last-sync">
                Last Sync:{" "}
                {lastSync
                  ? `${formatTime(lastSync.ranAt)}${lastSync.userEmail ? ` by ${lastSync.userEmail}` : ""}, ${plural(lastSync.applied, "difference")} removed` +
                    (lastSync.notFixable ? `, ${plural(lastSync.notFixable, "difference")} left for investigation` : "")
                  : "never"}
              </p>
            </div>
            <Form method="post">
              <input type="hidden" name="intent" value="sync" />
              <Button type="submit" disabled={!inShadow || syncing}>
                {syncing ? "Syncing…" : "Run Sync"}
              </Button>
            </Form>
          </div>
          {actionData?.ok && actionData.result && (
            <p role="status" data-testid="sync-result" className={actionData.result.notFixable
              ? "mt-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
              : "mt-3 rounded border border-green-300 bg-green-50 p-3 text-sm text-green-900 dark:border-green-800 dark:bg-green-950 dark:text-green-200"}>
              Sync finished: {plural(actionData.result.applied, "difference")} removed
              {actionData.result.appliedByArea.length > 0 &&
                ` (${actionData.result.appliedByArea.map((row) => `${row.label}: ${row.count}`).join(", ")})`}
              .
              {actionData.result.notFixable > 0 &&
                ` ${plural(actionData.result.notFixable, "difference")} left that Sync does not repair.`}
            </p>
          )}
        </section>}

        <section aria-labelledby="check-heading" className={card} data-testid="cutover-check">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <h2 id="check-heading" className={heading}>
                Check
              </h2>
              <p className={`max-w-2xl ${muted}`}>
                Lists all differences, including those Sync cannot repair. Read-only.
              </p>
              <p className={muted}>Checked {formatTime(check.checkedAt)}</p>
            </div>
            <Form method="get">
              <Button type="submit" variant="secondary" disabled={checking}>
                {checking ? "Checking…" : "Check again"}
              </Button>
            </Form>
          </div>

          {check.total === 0 ? (
            <div role="status" data-testid="check-headline" className="mt-4 flex items-start gap-3 rounded-lg border border-green-300 bg-green-50 p-4 text-green-900 dark:border-green-800 dark:bg-green-950 dark:text-green-200">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
              <p className="font-semibold">0 differences. Old and new are equal.</p>
            </div>
          ) : (
            <div role="status" data-testid="check-headline" className="mt-4 flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-semibold">{plural(check.total, "difference")}.</p>
                <p className="text-sm">
                  {check.fixable > 0 && `Sync removes ${check.fixable} of them. `}
                  {check.notFixable > 0 &&
                    `${check.notFixable} ${check.notFixable === 1 ? "is" : "are"} in a shape Sync does not repair; a developer has to look.`}
                </p>
              </div>
            </div>
          )}

          {check.total > 0 && (
            <>
              <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
                <label htmlFor="difference-area" className={muted}>
                  Show
                </label>
                <select
                  id="difference-area"
                  value={area}
                  onChange={(event) => { setArea(event.target.value as DifferenceArea | "all"); setPage(1); }}
                  className="h-9 rounded border border-gray-300 bg-white px-2 text-gray-900 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100"
                >
                  <option value="all">All ({check.total})</option>
                  {check.byArea.map((row) => (
                    <option key={row.area} value={row.area}>
                      {row.label} ({row.count})
                    </option>
                  ))}
                </select>
                {pages > 1 && (
                  <nav aria-label="Check results" className="flex items-center gap-2">
                    <Button type="button" variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
                    <span className={muted} aria-live="polite">Page {page} of {pages}</span>
                    <Button type="button" variant="secondary" disabled={page === pages} onClick={() => setPage(page + 1)}>Next</Button>
                  </nav>
                )}
              </div>
              <ul data-testid="differences" className="mt-3 divide-y divide-gray-200 rounded-lg border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
                {differences.map((difference, index) => (
                  <li key={index} className="flex items-start gap-3 px-4 py-2 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium text-gray-900 dark:text-gray-100">
                        {check.byArea.find((row) => row.area === difference.area)?.label}
                        {difference.legacyId !== null && (
                          <span className="ml-2 font-normal text-gray-500 dark:text-gray-400">
                            {difference.legacyType === "customer" ? "Customer" : "Vendor"} #
                            {difference.legacyId}
                          </span>
                        )}
                        {difference.name && (
                          <span className="ml-2 font-normal text-gray-500 dark:text-gray-400">
                            {difference.name}
                          </span>
                        )}
                        {!difference.fixable && (
                          <span className="ml-2 rounded bg-red-100 px-1.5 py-0.5 text-xs font-semibold text-red-800 dark:bg-red-900 dark:text-red-200">
                            Sync does not repair this
                          </span>
                        )}
                      </p>
                      <p className="break-words text-gray-700 dark:text-gray-300">{difference.detail}</p>
                    </div>
                    {!inShadow && !stage?.gated && "repair" in difference && typeof difference.repair === "string" && (
                      <Form method="post">
                        <input type="hidden" name="intent" value="repair" />
                        <input type="hidden" name="token" value={difference.repair} />
                        <input type="hidden" name="type" value={difference.legacyType ?? ""} />
                        <input type="hidden" name="id" value={difference.legacyId ?? ""} />
                        <label>Type REPAIR for all differences on this record <input name="confirmation" required pattern="REPAIR" /></label>
                        <Button type="submit">Repair legacy profile</Button>
                      </Form>
                    )}
                    {difference.href && (
                      <Link
                        to={difference.href}
                        className="shrink-0 text-blue-600 hover:underline dark:text-blue-400"
                      >
                        Open
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        {inShadow && <section aria-labelledby="review-heading" className={card} data-testid="cutover-review">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <h2 id="review-heading" className={heading}>
                Review list
              </h2>
              <p className={`max-w-2xl ${muted}`}>
                Each active Customer and Vendor beside the Organization, type and Contact it
                becomes. Correct the company and contact names here before staff see the new app.
              </p>
              <p className={muted} data-testid="review-progress">
                {review.reviewed} of {review.total} reviewed
                {review.flaggedUnreviewed > 0 &&
                  `, ${review.flaggedUnreviewed} flagged ${review.flaggedUnreviewed === 1 ? "row" : "rows"} still to review`}
                .
              </p>
            </div>
            <Link
              to="/cutover/review"
              className="rounded border border-gray-800 px-4 py-2 font-semibold text-gray-800 hover:bg-gray-50 dark:border-gray-400 dark:text-gray-200 dark:hover:bg-gray-700/30"
            >
              Open the review list
            </Link>
          </div>
        </section>}

        {inShadow && (
          <section className={card}>
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className={heading}>Review export and import</h2>
                <p className={muted}>Transfer reviewed names, approvals and group plans. Preview differences before applying.</p>
              </div>
              <Link to="/cutover/transfer" className="font-semibold text-blue-700 dark:text-blue-300">Transfer reviews</Link>
            </div>
          </section>
        )}
        <section aria-labelledby="groups-heading" className={card} data-testid="cutover-groups">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <h2 id="groups-heading" className={heading}>Organization groups</h2>
              <p className={muted}>Plan which Customers and Vendors belong together. Nothing merges before Unlock.</p>
              <p className={muted}>{groups.approved} approved · {groups.drafts} drafts · {groups.stale} need review</p>
              <p className={muted}>With current approvals, {groups.total} records become {groups.organizations} Organizations with {groups.contacts} Contacts.</p>
            </div>
            <Link to="/cutover/groups" className="rounded border border-gray-800 px-4 py-2 font-semibold text-gray-800 hover:bg-gray-50 dark:border-gray-400 dark:text-gray-200 dark:hover:bg-gray-700/30">
              Open the groups list
            </Link>
          </div>
        </section>
      </div>
    </div>
  );
}
