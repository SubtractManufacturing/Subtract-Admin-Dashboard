import { APP_TIMEZONE } from "~/lib/business-days";
import {
  json,
  redirect,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import {
  Link,
  useLoaderData,
  useSearchParams,
  useActionData,
  useSubmit,
  useNavigation,
} from "@remix-run/react";
import { useState, useMemo } from "react";
import Breadcrumbs from "~/components/Breadcrumbs";
import Button from "~/components/shared/Button";
import { requireAuth, withAuthHeaders } from "~/lib/auth.server";
import { assertAuthorized } from "~/lib/authorization/authorize";
import {
  loadGroups,
  saveGroup,
  GroupError,
} from "~/lib/organizations/groups.server";
import {
  decisions,
  planContacts,
  contactMatches,
  contactFields,
  type ContactPlan,
  label,
  personText,
  addressText,
  suggestGroups,
  roles,
  type GroupRow,
  type Sources,
  type Field,
} from "~/lib/organizations/groups";

export async function loader({ request }: LoaderFunctionArgs) {
  const { actor, headers } = await requireAuth(request);
  assertAuthorized(actor, "cutover.groups");
  return withAuthHeaders(json(await loadGroups()), headers);
}
export async function action({ request }: ActionFunctionArgs) {
  const { actor, headers } = await requireAuth(request);
  assertAuthorized(actor, "cutover.groups");
  try {
    const form = await request.formData();
    const payload = JSON.parse(String(form.get("group")));
    await saveGroup(payload, actor.userId);
    return withAuthHeaders(redirect("/cutover/groups"), headers);
  } catch (error) {
    if (error instanceof SyntaxError)
      return withAuthHeaders(
        json({ error: "Invalid group." }, { status: 400 }),
        headers,
      );
    if (!(error instanceof GroupError)) throw error;
    return withAuthHeaders(
      json({ error: error.message }, { status: error.status }),
      headers,
    );
  }
}

const card =
  "min-w-0 space-y-4 rounded-lg border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800 sm:p-5";
const muted = "text-sm text-gray-600 dark:text-gray-400";
const heading = "text-lg font-semibold";
const control =
  "block mt-1 w-full rounded-md border border-gray-300 bg-white p-2 text-sm font-normal dark:border-gray-600 dark:bg-gray-900";
const link = "font-semibold text-blue-700 hover:underline dark:text-blue-300";
const primary =
  "rounded bg-gray-800 px-4 py-2 font-semibold text-white hover:bg-gray-900 dark:bg-blue-700";
const warning =
  "rounded-md bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200";

type Data = Awaited<ReturnType<typeof loadGroups>>;
type Plan = Data["plans"][number];
const path = "/cutover/groups";
function memberLabel(rows: GroupRow[], key: string) {
  const row = rows.find((r) => r.key === key);
  if (row) return label(row) + " · " + row.displayName;
  const [type, id] = key.split(":");
  return (
    (type === "customer" ? "Customer" : "Vendor") + " #" + id + " (unavailable)"
  );
}
export default function Groups() {
  const data = useLoaderData<Data>();
  const [params] = useSearchParams();
  const id = params.get("edit");
  const error = useActionData<{ error: string }>();
  const plan = data.plans.find((p) => p.id === id);
  const { progress: p } = data;
  return (
    <div className="mx-auto max-w-7xl space-y-5 break-words px-4 pb-12 pt-3 text-gray-900 dark:text-gray-100 sm:px-6 lg:px-10">
      <Breadcrumbs
        items={[
          { label: "Dashboard", href: "/" },
          { label: "Cutover", href: "/cutover" },
          { label: "Groups", href: id ? path : undefined },
        ]}
      />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">
            {id ? (id === "new" ? "New group" : "Review group") : "Organization groups"}
          </h1>
          <p className={muted}>
            Plan which records belong together. Only approved groups with
            unchanged members apply at Unlock.
          </p>
        </div>
        {!id && data.editable && (
          <Link className={primary} to="?edit=new">
            New group
          </Link>
        )}
      </div>
      {!data.editable && !error ? (
        <p className={warning}>
          Planning is only available in Shadow and Switch with maintenance off.
        </p>
      ) : id ? (
        plan || id === "new" || error ? (
          <Editor
            key={params.toString()}
            data={data}
            plan={plan}
            initial={params.getAll("member")}
          />
        ) : (
          <Link className={link} to={path}>
            Plan unavailable. Return to groups
          </Link>
        )
      ) : (
        <>
          <section className={card}>
            <h2 className={heading}>Active records at Unlock</h2>
            <dl className="grid gap-3 sm:grid-cols-3">
              {[
                ["Organizations", p.organizations],
                ["Contacts", p.contacts],
                ["Accounts", p.accounts],
              ].map(([title, count]) => (
                <div
                  key={title}
                  className="rounded-md bg-gray-50 p-3 dark:bg-gray-900"
                >
                  <dt className={muted}>{title}</dt>
                  <dd className="text-xl font-semibold tabular-nums">
                    {p.total} → {count}
                  </dd>
                </div>
              ))}
            </dl>
            <p className={muted}>
              Before → after · {p.approved} approved · {p.drafts} drafts ·{" "}
              {p.stale} need review
            </p>
          </section>
          <section className={card}>
            <h2 className={heading}>Saved groups</h2>
            {!data.plans.length && (
              <p className={muted}>
                No plans yet. Start a group or review a suggestion below.
              </p>
            )}
            {data.plans.map((group) => (
              <article
                key={group.id}
                className="space-y-1 border-t pt-3 dark:border-gray-700"
                data-status={group.status}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link className={link} to={"?edit=" + group.id}>
                    {data.rows.find(
                      (r) => r.key === (group.sources.name ?? group.survivor),
                    )?.name || "Review group"}{" "}
                    · {group.keys.length} members
                  </Link>
                  <span
                    className={
                      group.status === "Needs review"
                        ? warning
                        : group.status === "Approved"
                          ? "text-sm font-semibold text-green-700 dark:text-green-400"
                          : muted
                    }
                  >
                    {group.status}
                  </span>
                </div>
                <p className={muted}>
                  {group.keys.map((k) => memberLabel(data.rows, k)).join(" / ")}
                </p>
                {group.approvedAt && (
                  <p className={muted}>
                    Last approved by {group.approvedBy} ·{" "}
                    {new Date(group.approvedAt).toLocaleString("en-US", { timeZone: APP_TIMEZONE })}
                  </p>
                )}
                {group.note && <p className="text-sm">{group.note}</p>}
              </article>
            ))}
          </section>
          <Suggestions data={data} />
        </>
      )}
    </div>
  );
}
function Suggestions({ data }: { data: Data }) {
  const [limit, setLimit] = useState(8);
  const free = data.rows.filter(
    (r) => !data.plans.some((p) => p.keys.includes(r.key)),
  );
  const byKey = new Map(free.map((r) => [r.key, r]));
  const pairs = suggestGroups(free);
  return (
    <section className={card}>
      <h2 className={heading}>Suggested pairs ({pairs.length})</h2>
      <p className={muted}>
        Unassigned records ranked by shared details. Free email domains are
        ignored. Review each pair before saving.
      </p>
      {pairs.slice(0, limit).map((pair) => (
        <div
          key={pair.keys.join("|")}
          className="flex flex-wrap items-center justify-between gap-3 border-t pt-3 dark:border-gray-700"
        >
          <div className="min-w-0">
            <p className="font-medium">
              {pair.keys
                .map((k) => {
                  const r = byKey.get(k)!;
                  return r.displayName + " (" + label(r) + ")";
                })
                .join(" + ")}
            </p>
            <p className={muted}>{pair.reasons.join(" / ")}</p>
          </div>
          <Link
            className={link}
            to={"?edit=new&member=" + pair.keys.join("&member=")}
          >
            Review pair
          </Link>
        </div>
      ))}
      {pairs.length > limit && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => setLimit(limit + 20)}
        >
          Show more pairs
        </Button>
      )}
    </section>
  );
}

function Editor(props: { data: Data; plan?: Plan; initial: string[] }) {
  // A failed submission revalidates the loader. Keep the reviewed values and
  // their revision together until the reviewer reloads or leaves the editor.
  const [{ data, plan, initial }] = useState(props);
  const submit = useSubmit();
  const error = useActionData<{ error: string }>();
  const busy = useNavigation().state !== "idle";
  const blocked = !props.data.editable || (plan && props.plan?.revision !== plan.revision);
  const disabled = busy || !!blocked;
  const [query, setQuery] = useState("");
  const [note, setNote] = useState(plan?.note ?? "");
  const [sources, setSources] = useState<Sources>(
    plan && plan.status !== "Needs review" ? plan.sources : {},
  );
  const available = useMemo(
    () =>
      data.rows.filter(
        (r) =>
          !data.plans.some((p) => p.id !== plan?.id && p.keys.includes(r.key)),
      ),
    [data, plan],
  );
  const [keys, setKeys] = useState(() =>
    available
      .filter((r) => (plan?.keys ?? initial).includes(r.key))
      .map((r) => r.key),
  );
  const [survivor, setSurvivor] = useState(plan?.survivor ?? "");
  const selected = available.filter((r) => keys.includes(r.key));
  const matches = available.filter(
    (r) =>
      !keys.includes(r.key) &&
      [label(r), r.key, r.displayName, r.name, r.person, r.phone, ...r.aliases]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const [contacts, setContacts] = useState<ContactPlan>(
    plan && plan.status !== "Needs review"
      ? plan.contacts
      : { into: {}, fields: {} },
  );
  const people = planContacts(selected, contacts);
  const options = decisions(
    selected,
    survivor,
    sources,
    people.groups.map((g) => g.person),
  );
  const kind = options.find((o) => o.field === "kind")?.selected;
  const needsOne =
    selected.find((r) => r.key === kind)?.kind === "individual" &&
    people.groups.length !== 1;
  function assign(key: string, target: string) {
    const into = { ...contacts.into };
    const fields = { ...contacts.fields };
    delete fields[into[key] ?? key];
    if (target) {
      into[key] = target;
      delete fields[target];
    } else delete into[key];
    setContacts({ into, fields });
    setSources({ ...sources, primary: undefined });
  }
  const ready = keys.length >= 2 && keys.includes(survivor);
  const complete =
    ready &&
    people.valid &&
    people.complete &&
    !needsOne &&
    options.every((o) => o.selected) &&
    options.some((o) => o.field === "name");
  function toggle(key: string) {
    setKeys(
      keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key],
    );
    if (survivor === key) setSurvivor("");
    setSources({});
    setContacts({ into: {}, fields: {} });
  }
  function save(intent: "draft" | "approve" | "remove") {
    if (disabled) return;
    const ref = plan ? { id: plan.id, revision: plan.revision } : null;
    if (
      intent === "remove" &&
      !window.confirm("Remove this plan and release its members?")
    )
      return;
    const group =
      intent === "remove"
        ? { intent, ...ref }
        : {
            intent,
            plan: ref,
            note,
            survivor,
            sources,
            contacts,
            members: selected.map(({ key, fingerprint }) => ({
              key,
              fingerprint,
            })),
          };
    submit({ group: JSON.stringify(group) }, { method: "post" });
  }
  return (
    <>
      {plan?.status === "Needs review" && (
        <div className={warning} data-testid="group-changes">
          <strong>Review changes before approval.</strong>
          {plan.detail && <p>{plan.detail}</p>}
          {plan.changed.length > 0 && (
            <ul className="my-2 list-disc pl-5">
              {plan.changed.map((key) => (
                <li key={key}>{memberLabel(data.rows, key)}</li>
              ))}
            </ul>
          )}
          {plan.keys.some(
            (key) => !data.rows.some((row) => row.key === key),
          ) && <p>Saving removes unavailable members from the plan.</p>}
          <p>Check the current values and resolve any differences again.</p>
        </div>
      )}
      <fieldset disabled={disabled} className="grid min-w-0 items-start gap-5 lg:grid-cols-2">
        <div className="min-w-0 space-y-5">
          <section className={card}>
            <h2 className={heading}>1. Choose members ({keys.length})</h2>
            <p className={muted}>
              Select the radio button beside the surviving Organization.
              Changing membership resets field choices.
            </p>
            {selected.map((r) => (
              <div
                key={r.key}
                className="flex items-center justify-between gap-2 rounded-md bg-blue-50 p-3 dark:bg-blue-950"
              >
                <label className="min-w-0 flex-1 cursor-pointer">
                  <input
                    type="radio"
                    name="survivor"
                    value={r.key}
                    checked={survivor === r.key}
                    onChange={() => {
                      setSurvivor(r.key);
                      setSources({
                        ...sources,
                        customerAccount: undefined,
                        vendorAccount: undefined,
                      });
                    }}
                  />{" "}
                  <strong>{r.displayName}</strong>
                  <span className={"block " + muted}>
                    {label(r)} · {personText(r)}
                  </span>
                </label>
                <button className={link} onClick={() => toggle(r.key)}>
                  Remove
                </button>
              </div>
            ))}
            <label className="block text-sm font-semibold">
              Search unassigned Customers and Vendors
              <input
                type="search"
                placeholder="Name, email, phone or ID"
                className={control}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <div className="max-h-60 divide-y overflow-auto dark:divide-gray-700">
              {!matches.length && (
                <p className={muted}>No available records match.</p>
              )}
              {matches.map((r) => (
                <button
                  key={r.key}
                  data-add={r.key}
                  onClick={() => {
                    toggle(r.key);
                    setQuery("");
                  }}
                  className="flex w-full items-center justify-between gap-3 p-2 text-left hover:bg-gray-50 dark:hover:bg-gray-700"
                >
                  <span className="min-w-0">
                    {r.displayName}
                    <span className={"block " + muted}>
                      {label(r)} · {personText(r)}
                    </span>
                  </span>
                  <span className={link + " shrink-0 whitespace-nowrap"}>
                    + Add
                  </span>
                </button>
              ))}
            </div>
          </section>
          {ready && (
            <section className={card}>
              <h2 className={heading}>2. Review contacts</h2>
              <p className={muted}>
                Combine records only when they belong to the same person. All
                email addresses stay with that person.
              </p>
              {contactMatches(selected).map(({ keys: pair, reasons }) => (
                <p key={pair.join("/")} className={muted}>
                  Possible match ·{" "}
                  {pair
                    .map((k) => label(selected.find((r) => r.key === k)!))
                    .join(" and ")}{" "}
                  · {reasons.join(", ")}
                </p>
              ))}
              {selected.map((row) => {
                const retained = people.groups.find(
                  (g) => g.person.key === row.key,
                );
                return (
                  <div
                    key={row.key}
                    className="space-y-2 border-t pt-3 text-sm"
                  >
                    <p className="font-semibold">
                      {label(row)} · {personText(row)}
                    </p>
                    {retained && retained.members.length > 1 ? (
                      <p className={muted}>
                        Keeping this contact for{" "}
                        {retained.members.map(label).join(", ")}. Separate those
                        records to change the survivor.
                      </p>
                    ) : (
                      <select
                        className={control}
                        aria-label={"Contact for " + label(row)}
                        data-contact={row.key}
                        value={contacts.into[row.key] ?? ""}
                        onChange={(e) => assign(row.key, e.target.value)}
                      >
                        <option value="">Keep separate</option>
                        {people.groups
                          .filter((g) => g.person.key !== row.key)
                          .map(({ person }) => (
                            <option key={person.key} value={person.key}>
                              Combine with {label(person)} ·{" "}
                              {personText(person)}
                            </option>
                          ))}
                      </select>
                    )}
                    {retained?.choices
                      .filter((c) => c.conflict)
                      .map(({ field, pool, source }) => (
                        <label key={field} className="block font-semibold">
                          {contactFields[field]}
                          <select
                            className={control}
                            data-contact-field={field}
                            value={source ?? ""}
                            onChange={(e) =>
                              setContacts({
                                ...contacts,
                                fields: {
                                  ...contacts.fields,
                                  [row.key]: {
                                    ...contacts.fields[row.key],
                                    [field]: e.target.value,
                                  },
                                },
                              })
                            }
                          >
                            <option value="" disabled>
                              Choose a source…
                            </option>
                            {pool.map((r) => (
                              <option key={r.key} value={r.key}>
                                {label(r)} · {r[field]}
                              </option>
                            ))}
                          </select>
                        </label>
                      ))}
                  </div>
                );
              })}
              {needsOne && (
                <p className={warning}>
                  An individual must have one contact. Combine the same person’s
                  records or review the Organization kind.
                </p>
              )}
            </section>
          )}
          {ready && (
            <section className={card}>
              <h2 className={heading}>3. Resolve differences</h2>
              {options
                .filter((o) => o.conflict)
                .map((o) => (
                  <label key={o.field} className="block text-sm font-semibold">
                    {o.title}
                    <select
                      className={control}
                      data-field={o.field}
                      value={o.selected ?? ""}
                      onChange={(e) =>
                        setSources({ ...sources, [o.field]: e.target.value })
                      }
                    >
                      <option value="" disabled>
                        Choose a source…
                      </option>
                      {o.options.map((v) => (
                        <option key={v.key} value={v.key}>
                          {label(selected.find((r) => r.key === v.key)!)} ·{" "}
                          {v.text}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              {!options.some((o) => o.field === "name") && (
                <p className={warning}>
                  Correct a name in the review list before approval.
                </p>
              )}
            </section>
          )}
        </div>
        <section className={card}>
          <h2 className={heading}>Unlock preview</h2>
          {ready ? (
            <Preview
              people={people}
              rows={selected}
              survivor={survivor}
              options={options}
            />
          ) : (
            <p className={muted}>
              Add at least two records and select a survivor to preview the
              group.
            </p>
          )}
          <label className="block text-sm font-semibold">
            Review note (optional)
            <textarea
              className={control}
              maxLength={2000}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          {plan?.approvedAt && (
            <p className={warning}>
              Saving a draft clears the previous approval.
            </p>
          )}
          {error && (
            <p role="alert" className={warning}>
              {error.error}
            </p>
          )}
          {ready && !complete && (
            <p className={muted}>Resolve all differences before approving.</p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button
              disabled={!complete || disabled}
              data-testid="approve-group"
              className="disabled:opacity-50"
              onClick={() => save("approve")}
            >
              {plan?.approvedAt ? "Reapprove group" : "Approve group"}
            </Button>
            <Button
              disabled={!ready || disabled}
              data-testid="draft-group"
              className="disabled:opacity-50"
              variant="secondary"
              onClick={() => save("draft")}
            >
              Save draft
            </Button>
            <Link to={path} className={link}>
              Cancel
            </Link>
          </div>
          {plan && (
            <Button
              variant="danger"
              size="sm"
              disabled={disabled}
              onClick={() => save("remove")}
            >
              Remove plan
            </Button>
          )}
        </section>
      </fieldset>
    </>
  );
}
function Preview({
  people,
  rows,
  survivor,
  options,
}: {
  rows: GroupRow[];
  survivor: string;
  people: ReturnType<typeof planContacts>;
  options: ReturnType<typeof decisions>;
}) {
  const source = (field: Field) =>
    options.find((o) => o.field === field)?.selected;
  const value = (field: Field) =>
    options
      .find((o) => o.field === field)
      ?.options.find((v) => v.key === source(field))?.text ?? "Choose a source";
  const active = roles.filter((type) => rows.some((r) => r.type === type));
  return (
    <div className="space-y-4 text-sm" data-testid="group-preview">
      <div className="rounded-md bg-gray-50 p-3 dark:bg-gray-900">
        <strong className="text-base">{value("name")}</strong> · {value("kind")}
        <p>Survivor · {label(rows.find((r) => r.key === survivor)!)}</p>
        <p className={muted}>
          Organizations {rows.length} → 1 · Contacts {rows.length} →{" "}
          {people.groups.length} · Accounts {rows.length} → {active.length}
        </p>
      </div>
      <div>
        <h3 className="font-semibold">Contacts retained</h3>
        {people.groups.map(({ person: r, members, choices }) => (
          <p key={r.key}>
            {choices.some((c) => c.conflict && !c.chosen) && (
              <strong>Resolve contact fields · </strong>
            )}
            {personText(r)}{" "}
            {source("primary") === r.key && <strong>· Primary</strong>}
            <span className={"block " + muted}>
              {members.map(label).join(" + ")} ·{" "}
              {r.aliases.join(", ") || "No email"}
            </span>
          </p>
        ))}
      </div>
      <div>
        <h3 className="font-semibold">Addresses retained</h3>
        <p>Default shipping · {value("shipping")}</p>
        {rows.map((r) => (
          <div key={r.key} className={muted}>
            {r.billing && (
              <p>
                {label(r)} billing · {addressText(r.billing)}
              </p>
            )}
            {r.shipping && (
              <p>
                {label(r)} shipping · {addressText(r.shipping)}
              </p>
            )}
          </div>
        ))}
      </div>
      {active.map((type) => {
        const keep = source(`${type}Account`);
        return (
          <div key={type} className="border-t pt-3 dark:border-gray-700">
            <h3 className="font-semibold capitalize">{type} account</h3>
            {rows
              .filter((r) => r.type === type)
              .map((r) => (
                <p key={r.key}>
                  {label(r)} ·{" "}
                  {!keep
                    ? "Pending"
                    : keep === r.key
                      ? keep === survivor
                        ? "Stays active"
                        : "Transfers and stays active"
                      : "Folds into " +
                        label(rows.find((row) => row.key === keep)!) +
                        " and is archived"}
                </p>
              ))}
            <p>Terms · {value(`${type}Terms`)}</p>
            <p>Billing · {value(`${type}Billing`)}</p>
            {type === "vendor" &&
              options
                .filter(
                  (o) =>
                    ["discordId", "legacyAddress", "notes"].includes(o.field) &&
                    value(o.field) !== "None",
                )
                .map((o) => (
                  <p key={o.field}>
                    {o.title} · {value(o.field)}
                  </p>
                ))}
          </div>
        );
      })}
      <p className={muted}>
        Files and history move to the survivor. Quotes, Orders and Parts follow
        the active account for their role.
      </p>
    </div>
  );
}
