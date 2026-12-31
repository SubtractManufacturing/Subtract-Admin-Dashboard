import {
  json,
  redirect,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import { Link, useFetcher, useLoaderData } from "@remix-run/react";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import Button from "~/components/admin/Button";
import AdminPageHeader from "~/components/admin/PageHeader";
import PortalSetupWarning from "~/components/admin/PortalSetupWarning";
import Modal from "~/components/shared/Modal";
import { requireStaff } from "~/lib/auth.server";
import { canUserAccessAdminConsole } from "~/lib/featureFlags";
import { isUuid } from "~/lib/organizations/types";
import {
  cancelPortalInvite,
  invitePortalUser,
  loadPortalAccount,
  PortalAccessError,
  reissuePortalInvite,
  revokePortalMembership,
  setPortalSuspended,
} from "~/lib/portal/memberships.server";
import { PortalEmailError } from "~/lib/portal/email.server";
import { portalProblem } from "~/lib/portal/readiness.server";
import { isSameOriginPost } from "~/lib/route-actions/origin.server";

export const headers = () => ({ "Cache-Control": "private, no-store" });

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { actor, headers } = await requireStaff(request);
  headers.set("Cache-Control", "private, no-store");
  if (!(await canUserAccessAdminConsole(actor.role))) {
    throw redirect("/", { headers });
  }
  const data = await loadPortalAccount(params.accountId ?? "");
  if (!data) throw new Response("Not found", { status: 404, headers });
  return json({ ...data, setupProblem: await portalProblem() }, { headers });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const { actor, headers } = await requireStaff(request);
  headers.set("Cache-Control", "private, no-store");
  const fail = (error: string, status: number) =>
    json({ ok: false as const, error }, { status, headers });
  if (
    !isSameOriginPost(request) ||
    !(await canUserAccessAdminConsole(actor.role))
  ) {
    return fail("You cannot change portal access.", 403);
  }

  const { accountId = "" } = params;
  const form = await request.formData();
  const intent = form.get("intent");
  const id = String(form.get("id") ?? "");
  const targeted =
    intent === "reissue" || intent === "cancel" || intent === "revoke";
  if (!isUuid(accountId) || (targeted && !isUuid(id))) {
    return fail("Not found.", 404);
  }

  const staff = { userId: actor.userId, email: actor.email };
  try {
    switch (intent) {
      case "invite":
        await invitePortalUser(staff, accountId, String(form.get("email") ?? ""));
        break;
      case "reissue":
        await reissuePortalInvite(staff, accountId, id);
        break;
      case "cancel":
        await cancelPortalInvite(staff, accountId, id);
        break;
      case "revoke":
        await revokePortalMembership(staff, accountId, id);
        break;
      case "suspend":
      case "restore":
        await setPortalSuspended(staff, accountId, intent === "suspend");
        break;
      default:
        return fail("Unknown action.", 400);
    }
  } catch (error) {
    if (error instanceof PortalAccessError || error instanceof PortalEmailError) {
      return fail(error.message, 409);
    }
    // Driver errors can include query parameters.
    console.error("Could not change portal access", intent);
    return fail("Something went wrong. Reload the page to see the current access.", 500);
  }
  return json({ ok: true as const }, { headers });
}

const permissions = {
  vendor:
    "See the published job board, claim jobs, and view, update and download files for jobs assigned to this shop.",
  customer:
    "Sign in to this customer account. It does not allow accepting quotes, placing orders or paying.",
};

const changes = {
  invited: "Invited",
  reissued: "Invitation reissued",
  canceled: "Invitation canceled",
  accepted: "Invitation accepted",
  revoked: "Access revoked",
  suspended: "Portal access suspended",
  restored: "Portal access restored",
};

const muted = "text-xs text-gray-500 dark:text-gray-400";
const linkStyle =
  "font-medium text-[#840606] hover:underline dark:text-red-400";
const panel =
  "rounded-xl border border-gray-200 bg-white dark:border-slate-700 dark:bg-slate-800";
const row =
  "flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 px-4 py-3 last:border-0 dark:border-slate-700";

const utc = (value: string) =>
  `${value.slice(0, 10)} ${value.slice(11, 16)} UTC`;

type Pending = {
  intent: "invite" | "reissue" | "cancel" | "revoke" | "suspend" | "restore";
  title: string;
  button: string;
  fields?: Record<string, string>;
  body: ReactNode;
};

function Confirm({
  pending,
  onClose,
  onDone,
}: {
  pending: Pending;
  onClose: () => void;
  onDone: () => void;
}) {
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const result = busy ? undefined : fetcher.data;
  useEffect(() => {
    if (result?.ok) onDone();
  }, [result, onDone]);

  return (
    <Modal isOpen onClose={onClose} title={pending.title}>
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value={pending.intent} />
        {Object.entries(pending.fields ?? {}).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        <div className="space-y-3 text-sm text-gray-700 dark:text-gray-200">
          {pending.body}
        </div>
        {result && !result.ok && (
          <p role="alert" className="mt-4 text-sm text-red-700 dark:text-red-400">
            {result.error}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-3">
          <Button type="button" variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button
            type="submit"
            disabled={busy}
            variant={
              ["revoke", "suspend", "cancel"].includes(pending.intent)
                ? "danger"
                : "primary"
            }
          >
            {busy ? "Working…" : pending.button}
          </Button>
        </div>
      </fetcher.Form>
    </Modal>
  );
}

function OpenOrders({ orders }: { orders: string[] }) {
  if (!orders.length) return <p>This account has no unfinished orders.</p>;
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200">
      <p className="font-medium">
        {orders.length === 1
          ? "1 unfinished order"
          : `${orders.length} unfinished orders`}
      </p>
      <p className="mt-1">
        {orders.slice(0, 10).map((order, index) => (
          <span key={order}>
            {index > 0 && ", "}
            <Link to={`/orders/${order}`} target="_blank" rel="noreferrer" className="underline">
              {order}
            </Link>
          </span>
        ))}
        {orders.length > 10 && ` and ${orders.length - 10} more`}
      </p>
      <p className="mt-1">These stay assigned. Reassign them yourself if needed.</p>
    </div>
  );
}

export default function PortalAccountAccess() {
  const {
    account,
    members,
    invitations,
    changes: history,
    openOrders,
    people,
    setupProblem,
  } = useLoaderData<typeof loader>();
  const [pending, setPending] = useState<Pending | null>(null);
  const [inviteKey, setInviteKey] = useState(0);
  const close = useCallback(() => setPending(null), []);
  const canInvite = !account.archived && !account.suspendedAt;

  function reviewInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = String(new FormData(event.currentTarget).get("email")).trim();
    setPending({
      intent: "invite",
      title: "Review invitation",
      button: "Send invitation",
      fields: { email },
      body: (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
            <dt className="text-gray-500 dark:text-gray-400">Person</dt>
            <dd className="break-all">{email}</dd>
            <dt className="text-gray-500 dark:text-gray-400">Business</dt>
            <dd>{account.name}</dd>
            <dt className="text-gray-500 dark:text-gray-400">Account type</dt>
            <dd className="capitalize">{account.type}</dd>
            <dt className="text-gray-500 dark:text-gray-400">Can</dt>
            <dd>{permissions[account.type]}</dd>
          </dl>
          <p>They get an email with a link that works once and expires in 7 days.</p>
        </>
      ),
    });
  }

  const done = useCallback(() => {
    setInviteKey((key) => key + 1);
    close();
  }, [close]);

  return (
    <div className="mx-auto md:max-w-[calc(100vw-16rem)]">
      <AdminPageHeader
        breadcrumbs={[
          { label: "Admin", href: "/admin" },
          { label: "Users", href: "/admin/users" },
          { label: "Portal users", href: "/admin/users/portal" },
          { label: account.name },
        ]}
      />
      <div className="max-w-5xl space-y-8 px-4 py-6 text-sm text-gray-900 sm:px-6 lg:px-10 lg:py-8 dark:text-white">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold">{account.name}</h1>
            <p className="mt-1 text-gray-500 dark:text-gray-400">
              <span className="capitalize">{account.type}</span> account ·{" "}
              <Link
                className={linkStyle}
                to={`/${account.type}s/${account.accountId}`}
              >
                View {account.type}
              </Link>
            </p>
          </div>
          {account.suspendedAt ? (
            <Button
              onClick={() =>
                setPending({
                  intent: "restore",
                  title: "Restore portal access",
                  button: "Restore access",
                  body: (
                    <>
                      <p>
                        {members.length
                          ? "These people can use this account again:"
                          : "Nobody currently has access. You can invite people after restoring."}
                      </p>
                      <ul className="list-disc pl-5">
                        {members.map((member) => (
                          <li key={member.id}>{member.email}</li>
                        ))}
                      </ul>
                      {invitations.some((invite) => !invite.expired) && (
                        <p>Pending invitations will work again too.</p>
                      )}
                      <p>Anyone revoked individually stays revoked.</p>
                    </>
                  ),
                })
              }
            >
              Restore access
            </Button>
          ) : (
            <Button
              variant="secondary"
              onClick={() =>
                setPending({
                  intent: "suspend",
                  title: "Suspend portal access",
                  button: "Suspend access",
                  body: (
                    <>
                      <p>
                        Everyone at {account.name} loses access to this{" "}
                        {account.type} account immediately, and pending
                        invitations stop working. Orders, files and history are
                        kept.
                      </p>
                      <OpenOrders orders={openOrders} />
                    </>
                  ),
                })
              }
            >
              Suspend access
            </Button>
          )}
        </div>

        {(account.archived || account.suspendedAt) && (
          <p className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-red-800 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
            {account.archived
              ? "This account is archived, so nobody can use it in the portal."
              : `Portal access was suspended ${utc(account.suspendedAt!)}. Nobody can use this account until it is restored.`}
          </p>
        )}

        {canInvite && <PortalSetupWarning problem={setupProblem} />}

        {canInvite && (
          <section aria-labelledby="invite-heading">
            <h2 id="invite-heading" className="mb-3 text-base font-semibold">
              Invite someone
            </h2>
            <form
              key={inviteKey}
              onSubmit={reviewInvite}
              className="flex flex-wrap items-center gap-3"
            >
              <input
                aria-label="Email"
                placeholder="name@company.com"
                className="w-80 max-w-full rounded-md border border-gray-300 bg-white px-3 py-2 dark:border-slate-600 dark:bg-slate-800"
                type="email"
                name="email"
                list="portal-people"
                autoComplete="off"
                maxLength={320}
                required
              />
              <datalist id="portal-people">
                {people.map((email) => (
                  <option key={email} value={email} />
                ))}
              </datalist>
              <Button type="submit">Review invitation</Button>
            </form>
            <p className={`mt-2 ${muted}`}>
              Someone who already uses the portal or the staff site keeps their
              password and adds this account. Invited staff must finish their
              staff setup first.
            </p>
          </section>
        )}

        <section aria-labelledby="people-heading">
          <h2 id="people-heading" className="mb-3 text-base font-semibold">
            People with access
          </h2>
          <ul className={panel}>
            {members.map((member) => (
              <li key={member.id} className={row}>
                <div>
                  <p className="break-all font-medium">{member.email}</p>
                  <p className={muted}>
                    Since {utc(member.createdAt)}
                    {member.otherAccounts.length > 0 &&
                      ` · Also ${member.otherAccounts
                        .map(({ name, type }) => `${name} (${type})`)
                        .join(", ")}`}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={`Revoke access for ${member.email}`}
                  onClick={() =>
                    setPending({
                      intent: "revoke",
                      title: "Revoke access",
                      button: "Revoke access",
                      fields: { id: member.id },
                      body: (
                        <>
                          <p>
                            {member.email} loses access to {account.name} (
                            {account.type}) immediately.
                            {member.otherAccounts.length > 0 &&
                              " Their other accounts are not affected."}
                          </p>
                          <p>
                            {members.length > 1
                              ? "Other people at this account keep their access."
                              : "Nobody else can use this account."}
                          </p>
                          <OpenOrders orders={openOrders} />
                        </>
                      ),
                    })
                  }
                >
                  Revoke
                </Button>
              </li>
            ))}
            {!members.length && (
              <li className="px-4 py-3 text-gray-500 dark:text-gray-400">
                Nobody has access.
              </li>
            )}
          </ul>
        </section>

        {invitations.length > 0 && (
          <section aria-labelledby="invitations-heading">
            <h2 id="invitations-heading" className="mb-3 text-base font-semibold">
              Pending invitations
            </h2>
            <ul className={panel}>
              {invitations.map((invite) => (
                <li key={invite.id} className={row}>
                  <div>
                    <p className="break-all font-medium">{invite.email}</p>
                    <p className={muted}>
                      {invite.sentAt
                        ? `Sent ${utc(invite.sentAt)}`
                        : "Email not confirmed as sent"}
                      {" · "}
                      {invite.expired ? "Expired" : "Expires"}{" "}
                      {utc(invite.expiresAt)}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    {canInvite && (
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={`Reissue invitation for ${invite.email}`}
                        onClick={() =>
                          setPending({
                            intent: "reissue",
                            title: "Reissue invitation",
                            button: "Send new link",
                            fields: { id: invite.id },
                            body: (
                              <p>
                                {invite.email} gets a new link. The previous one
                                stops working.
                              </p>
                            ),
                          })
                        }
                      >
                        Reissue
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={`Cancel invitation for ${invite.email}`}
                      onClick={() =>
                        setPending({
                          intent: "cancel",
                          title: "Cancel invitation",
                          button: "Cancel invitation",
                          fields: { id: invite.id },
                          body: <p>The link sent to {invite.email} stops working.</p>,
                        })
                      }
                    >
                      Cancel
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section aria-labelledby="history-heading">
          <h2 id="history-heading" className="mb-3 text-base font-semibold">
            Recent changes
          </h2>
          <ul className={panel}>
            {history.map((change) => (
              <li key={change.id} className={row}>
                <div>
                  <p className="break-all">
                    {changes[change.action]}
                    {change.email && ` · ${change.email}`}
                  </p>
                  {!!change.openOrders?.length && (
                    <p className={muted}>
                      Unfinished orders at the time: {change.openOrders.join(", ")}
                    </p>
                  )}
                </div>
                <p className={muted}>
                  {change.actorEmail || change.actorId} · {utc(change.createdAt)}
                </p>
              </li>
            ))}
            {!history.length && (
              <li className="px-4 py-3 text-gray-500 dark:text-gray-400">
                No changes yet.
              </li>
            )}
          </ul>
        </section>
      </div>
      {pending && (
        <Confirm pending={pending} onClose={close} onDone={done} />
      )}
    </div>
  );
}
