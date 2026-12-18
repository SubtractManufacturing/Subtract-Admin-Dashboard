import {
  normalizeCompanyName,
  normalizeContactName,
  normalizePhoneDigits,
} from "../customer-normalize";
import { isFreeEmailDomain } from "./free-email-domains";
import type {
  LegacyType,
  MappedAddress,
  OrganizationKindValue,
} from "./mapping";

export type GroupRow = {
  key: string;
  type: LegacyType;
  id: number;
  fingerprint: string;
  displayName: string;
  companyName: string | null;
  contactName: string | null;
  name: string;
  kind: OrganizationKindValue;
  person: string | null;
  title: string | null;
  phone: string | null;
  email: string | null;
  aliases: string[];
  shipping: MappedAddress | null;
  billing: MappedAddress | null;
  terms: string | null;
  discordId: string | null;
  notes: string | null;
  legacyAddress: string | null;
};

export const roles = ["customer", "vendor"] as const;
export const fields = [
  "name",
  "kind",
  "primary",
  "shipping",
  "customerAccount",
  "vendorAccount",
  "customerTerms",
  "vendorTerms",
  "customerBilling",
  "vendorBilling",
  "discordId",
  "notes",
  "legacyAddress",
] as const;
export type Field = (typeof fields)[number];
// Each source identifies a typed legacy member. Missing sources are allowed only in drafts.
export type Sources = Partial<Record<Field, string>>;
export type GroupChoices = {
  version: 1 | 2;
  contacts: ContactPlan;
  revision: string;
  sources: Sources;
  fingerprints: Record<string, string>;
};

export const label = (r: GroupRow) =>
  (r.type === "customer" ? "Customer" : "Vendor") + " #" + r.id;
export const addressText = (a: MappedAddress | null) =>
  a &&
  [
    ["Line 1", a.line1], ["Line 2", a.line2], ["City", a.city],
    ["State", a.state], ["Postal code", a.postalCode], ["Country", a.country],
  ]
    .filter(([, value]) => value != null)
    .map(([field, value]) => field + ": " + (value || "(blank)"))
    .join(" · ");
export const personText = (r: GroupRow) =>
  [r.person, r.title, r.email, r.phone].filter(Boolean).join(" · ") ||
  "Unnamed contact";

type Decision = {
  field: Field;
  title: string;
  conflict: boolean;
  options: { key: string; text: string }[];
  selected?: string;
};
export function decisions(
  rows: GroupRow[],
  survivor: string,
  sources: Sources,
  people = rows,
) {
  const result: Decision[] = [];
  function add(
    field: Field,
    title: string,
    pool: GroupRow[],
    value: (row: GroupRow) => unknown,
    format?: (row: GroupRow) => string | null,
  ) {
    if (!pool.length) return;
    const options = pool.map((r) => ({
      key: r.key,
      text: (format ? format(r) : String(value(r) ?? "")) || "None",
    }));
    const same = pool.every(
      (r) => JSON.stringify(value(r)) === JSON.stringify(value(pool[0])),
    );
    const selected =
      options.find((o) => o.key === sources[field])?.key ??
      (same ? pool[0].key : undefined);
    result.push({ field, title, conflict: !same, options, selected });
  }
  add(
    "name",
    "Organization name",
    rows.filter((r) => r.name.trim()),
    (r) => r.name,
  );
  add("kind", "Organization kind", rows, (r) => r.kind);
  add("primary", "Primary contact", people, (r) => r.key, personText);
  add(
    "shipping",
    "Default shipping",
    rows,
    (r) => r.shipping,
    (r) => addressText(r.shipping),
  );
  for (const role of roles) {
    const pool = rows.filter((r) => r.type === role);
    const owner = pool.find((r) => r.key === survivor);
    const title = role === "customer" ? "Customer" : "Vendor";
    add(
      `${role}Account`,
      title + " account to keep",
      owner ? [owner] : pool,
      (r) => r.key,
      (r) => r.displayName,
    );
    add(`${role}Terms`, title + " terms", pool, (r) => r.terms);
    add(
      `${role}Billing`,
      title + " billing",
      pool,
      (r) => r.billing,
      (r) => addressText(r.billing),
    );
    if (role === "vendor") {
      add("discordId", "Discord ID", pool, (r) => r.discordId);
      add(
        "legacyAddress",
        "Vendor address (legacy)",
        pool,
        (r) => r.legacyAddress,
      );
      add("notes", "Vendor notes", pool, (r) => r.notes);
    }
  }
  return result;
}

export function suggestGroups(rows: GroupRow[]) {
  return suggestPairs(rows, "organization");
}
export function contactMatches(rows: GroupRow[]) {
  return suggestPairs(rows, "contact");
}

function suggestPairs(rows: GroupRow[], scope: "organization" | "contact") {
  const signals = new Map<string, { weight: number; keys: string[] }>();
  for (const r of rows) {
    const add = (kind: string, value: string | null, weight: number) => {
      if (!value) return;
      const reason = kind + " · " + value;
      const entry = signals.get(reason) ?? { weight, keys: [] };
      if (!entry.keys.includes(r.key)) entry.keys.push(r.key);
      signals.set(reason, entry);
    };
    if (scope === "organization")
      add("Company", normalizeCompanyName(r.companyName), 4);
    add("Contact", normalizeContactName(r.contactName?.trim() || r.person), 2);
    add("Phone", normalizePhoneDigits(r.phone), 8);
    for (const email of r.aliases) {
      add("Email", email, 16);
      const domain = /^[^@\s]+@([^@\s]+\.[^@\s]+)$/.exec(email)?.[1];
      if (scope === "organization" && domain && !isFreeEmailDomain(domain))
        add("Domain", domain, 32);
    }
  }
  const pairs = new Map<
    string,
    { keys: string[]; score: number; reasons: string[] }
  >();
  for (const [reason, { weight, keys }] of signals) {
    for (let i = 0; i < keys.length; i++)
      for (const b of keys.slice(i + 1)) {
        const key = keys[i] + "|" + b;
        const pair = pairs.get(key) ?? {
          keys: [keys[i], b],
          score: 0,
          reasons: [],
        };
        pair.score += weight;
        pair.reasons.push(reason);
        pairs.set(key, pair);
      }
  }
  return [...pairs.values()].sort((a, b) => b.score - a.score);
}

export const contactFields = {
  person: "Contact name",
  title: "Job title",
  email: "Primary email",
  phone: "Phone",
};
type ContactField = keyof typeof contactFields;
export type ContactSources = Partial<Record<ContactField, string>>;
export type ContactPlan = {
  // Map directly to a surviving Contact. No chains or cycles.
  into: Record<string, string>;
  fields: Record<string, ContactSources>;
};

export function planContacts(rows: GroupRow[], plan: ContactPlan) {
  const { into, fields } = plan;
  const roots = rows.filter((r) => !into[r.key]);
  const valid =
    Object.entries(into).every(
      ([from, to]) =>
        rows.some((r) => r.key === from) && roots.some((r) => r.key === to),
    ) && Object.keys(fields).every((key) => roots.some((r) => r.key === key));
  const groups = roots.map((root) => {
    const members = rows.filter(
      (r) => r.key === root.key || into[r.key] === root.key,
    );
    const person = {
      ...root,
      aliases: [...new Set(members.flatMap((r) => r.aliases))].sort(),
    };
    const choices = (Object.keys(contactFields) as ContactField[]).map(
      (field) => {
        const pool = members.filter((r) => r[field]);
        const source = fields[root.key]?.[field];
        const conflict = new Set(pool.map((r) => r[field])).size > 1;
        const chosen = source
          ? pool.find((r) => r.key === source)
          : conflict
            ? undefined
            : pool[0];
        person[field] = chosen?.[field] ?? null;
        return { field, pool, conflict, source, chosen };
      },
    );
    return { person, members, choices };
  });
  return {
    groups,
    valid:
      valid &&
      groups.every((g) => g.choices.every((c) => !c.source || c.chosen)),
    complete: groups.every((g) =>
      g.choices.every((c) => !c.conflict || c.chosen),
    ),
  };
}
