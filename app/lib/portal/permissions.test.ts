import { getTableName, is } from "drizzle-orm";
import { getViewConfig, PgPolicy, type PgTable } from "drizzle-orm/pg-core";
import type postgres from "postgres";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "~/lib/db/schema";
import { portalGrants, portalIdentityTables, portalViews } from "./grants";
import { verifyPortalPermissions } from "./permissions.server";

// Answers each catalog query with the rows of a correct database, which tests
// then break. permissions.integration.test.ts covers the SQL itself.
function healthy() {
  const tables = [...portalGrants.map(({ table }) => table), ...portalIdentityTables];
  return {
    version: 170000,
    resources: [
      ...tables.map((table) => ({ name: getTableName(table), kind: "r", rls: true })),
      ...portalViews.map((view) => ({ name: getViewConfig(view).name, kind: "v", rls: false })),
      ...portalGrants.flatMap(({ sequence }) => (sequence ? [{ name: sequence, kind: "S", rls: false }] : [])),
    ],
    owners: [{ filtered: [] as string[], invokers: [] as string[], blocked: [] as string[] }],
    grantable: [{ names: [] as string[] }],
    outsiders: [] as { outsider: string; names: string[] }[],
    role: [{
      attributes: [] as string[], parents: [] as string[], owner: false, usage: true, create: false,
      can_set: true, inherits: false, exposed: [] as string[],
    }],
    privileges: [
      ...portalGrants.flatMap(({ table, select, insert, update, sequence }) => {
        const object = getTableName(table);
        return [
          ...(select ? [{ object, privilege: "SELECT", columns: select.map((column) => column.name) }] : []),
          ...(update ? [{ object, privilege: "UPDATE", columns: update.map((column) => column.name) }] : []),
          ...(insert ? [{ object, privilege: "INSERT", columns: ["*"] }] : []),
          ...(sequence ? [{ object: sequence, privilege: "USAGE", columns: ["*"] }] : []),
        ];
      }),
      ...portalViews.map((view) => {
        const { name, selectedFields } = getViewConfig(view);
        return {
          object: name, privilege: "SELECT",
          columns: Object.values(selectedFields).map((field) => (field as { name: string }).name),
        };
      }),
    ],
    policies: Object.values(schema)
      .filter((value): value is PgPolicy & { _linkedTable: PgTable } => is(value, PgPolicy))
      .map((policy) => ({
        name: policy.name, table: getTableName(policy._linkedTable), command: policy.for!.toUpperCase(),
        permissive: true, roles: ["subtract_portal"], using: Boolean(policy.using), check: Boolean(policy.withCheck),
        open: false,
      })),
    active: [{ switched: true, bypassed: [] as string[] }],
    switchError: undefined as unknown,
  };
}

let state: ReturnType<typeof healthy>;
const queries: { text: string; values: unknown[] }[] = [];

const sql = Object.assign(
  async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    queries.push({ text, values });
    if (text.includes("server_version_num")) return [{ version: state.version }];
    if (text.includes("security_invoker")) return state.owners;
    if (text.includes("aclexplode")) return state.grantable;
    if (text.includes("has_any_column_privilege")) return state.outsiders;
    if (text.includes("pg_auth_members")) return state.role;
    if (text.includes("has_column_privilege")) return state.privileges;
    if (text.includes("pg_policies")) return state.policies;
    if (text.includes("set_config('role'")) {
      if (state.switchError) throw state.switchError;
      return [];
    }
    if (text.includes("row_security_active")) return state.active;
    if (text.includes("relrowsecurity as rls")) return state.resources;
    throw new Error("Unexpected query: " + text);
  },
  { savepoint: (work: (nested: unknown) => unknown) => work(sql) },
);
const begin = vi.fn((_mode: string, work: (tx: unknown) => unknown) => work(sql));
const verify = () => verifyPortalPermissions({ begin } as unknown as postgres.Sql);

beforeEach(() => {
  state = healthy();
  queries.length = 0;
  begin.mockClear();
});

it("accepts the declared permissions in one read-only transaction", async () => {
  expect(await verify()).toEqual([]);
  expect(begin).toHaveBeenCalledExactlyOnceWith("read only", expect.any(Function));
  expect(queries[0].text).toContain("statement_timeout");
  // Nothing may run as the app after the switch.
  expect(queries.at(-2)!.text).toContain("set_config('role'");
});

it("covers every portal table, view and sequence", async () => {
  await verify();
  const { values } = queries.find(({ text }) => text.includes("relrowsecurity as rls"))!;
  expect([...(values[0] as string[])].sort()).toEqual(state.resources.map(({ name }) => name).sort());
  expect(values[0]).toHaveLength(15 + 3 + 6 + 2);
});

it.each([[160000, false], [170000, true]])("on version %i asks about MAINTAIN: %s", async (version, asks) => {
  state.version = version;
  expect(await verify()).toEqual([]);
  expect(JSON.stringify(queries).includes("MAINTAIN")).toBe(asks);
});

it("stops on a version without SET memberships", async () => {
  state.version = 150000;
  expect(await verify()).toEqual(["The portal needs PostgreSQL 16 or later."]);
  expect(queries).toHaveLength(1);
});

it("reports a missing role without asking for its privileges", async () => {
  state.role = [];
  expect(await verify()).toEqual([expect.stringContaining("Role subtract_portal does not exist")]);
  expect(queries.some(({ text }) => text.includes("has_column_privilege"))).toBe(false);
});

describe("reports", () => {
  const policy = (name: string) => state.policies.find((row) => row.name === name)!;
  const privilege = (object: string, name: string) =>
    state.privileges.find((row) => row.object === object && row.privilege === name)!;

  it.each<[string, () => void, string]>([
    ["row security off on an identity table", () => {
      state.resources.find(({ name }) => name === "portal_invitations")!.rls = false;
    }, "Row security is off on public.portal_invitations"],
    ["a view in place of a table", () => {
      state.resources.find(({ name }) => name === "portal_invitations")!.kind = "v";
    }, "Table public.portal_invitations is missing"],
    ["an app login that row security filters", () => { state.owners[0].filtered = ["orders"]; },
      "Row security filters the app's login on orders"],
    ["a security_invoker view", () => { state.owners[0].invokers = ["portal_shop"]; },
      "security_invoker is on for portal_shop"],
    ["a view owner that row security filters", () => { state.owners[0].blocked = ["portal_shop"]; },
      "Row security filters the owner of portal_shop"],
    ["grant options", () => { state.grantable[0].names = ["orders", "schema public"]; },
      "but can on orders, schema public"],
    ["a policy that allows everything", () => { policy("portal_orders_read").open = true; },
      "Policy portal_orders_read on public.orders has a rule that is just \"true\""],
    ["Data API access", () => {
      state.outsiders = [{ outsider: "anon", names: ["orders", "portal_shop"] }];
    }, "anon must have no access to portal resources, but has some on orders, portal_shop"],
    ["PUBLIC access", () => {
      state.outsiders = [{ outsider: "public", names: ["portal_shop"] }];
    }, "Revoke all privileges on them from PUBLIC."],
    ["unsafe attributes", () => { state.role[0].attributes = ["LOGIN", "BYPASSRLS"]; }, "has LOGIN, BYPASSRLS"],
    ["a parent role", () => { state.role[0].parents = ["postgres"]; }, "belongs to postgres"],
    ["ownership", () => { state.role[0].owner = true; }, "must not own anything"],
    ["no schema access", () => { state.role[0].usage = false; }, "missing USAGE on schema public"],
    ["schema creation", () => { state.role[0].create = true; }, "must not have CREATE on schema public"],
    ["no SET membership", () => { state.role[0].can_set = false; }, "WITH INHERIT FALSE, SET TRUE"],
    ["an inheriting login", () => { state.role[0].inherits = true; }, "must not inherit subtract_portal"],
    ["a Data API member", () => { state.role[0].exposed = ["anon"]; }, "anon must not be a member"],
    ["a missing column", () => { privilege("orders", "SELECT").columns.shift(); }, "is missing SELECT on orders (id)."],
    ["an extra column", () => { privilege("orders", "SELECT").columns.push("total_price", "notes"); },
      "must not have SELECT on orders (notes, total_price)."],
    ["insert on only some columns", () => { privilege("attachments", "INSERT").columns = ["id"]; },
      "is missing INSERT on attachments."],
    ["an extra table privilege", () => {
      state.privileges.push({ object: "orders", privilege: "MAINTAIN", columns: ["*"] });
    }, "must not have MAINTAIN on orders."],
    ["an identity table privilege", () => {
      state.privileges.push({ object: "portal_memberships", privilege: "SELECT", columns: ["email"] });
    }, "must not have SELECT on portal_memberships (email)."],
    ["an extra sequence privilege", () => {
      state.privileges.push({ object: "vendor_job_feedback_id_seq", privilege: "UPDATE", columns: ["*"] });
    }, "must not have UPDATE on vendor_job_feedback_id_seq."],
    ["a missing sequence privilege", () => {
      state.privileges = state.privileges.filter(({ object }) => object !== "vendor_job_feedback_id_seq");
    }, "is missing USAGE on vendor_job_feedback_id_seq."],
    ["a missing policy", () => {
      state.policies = state.policies.filter(({ name }) => name !== "portal_orders_read");
    }, "Policy portal_orders_read on public.orders is missing"],
    ["a policy with the wrong command", () => { policy("portal_orders_read").command = "ALL"; },
      "must be for SELECT, but is for ALL"],
    ["a policy for other roles", () => { policy("portal_orders_read").roles.push("anon"); },
      "applies to subtract_portal, anon"],
    ["a restrictive declared policy", () => { policy("portal_orders_read").permissive = false; }, "must be permissive"],
    ["a policy without its rules", () => {
      Object.assign(policy("portal_orders_update"), { using: false, check: false });
    }, "has no USING or WITH CHECK rule"],
    ["an extra permissive policy", () => {
      state.policies.push({ ...policy("portal_orders_read"), name: "open", roles: ["public"] });
    }, "Policy open on public.orders is not in schema.ts"],
    ["a switch without effect", () => { state.active[0].switched = false; }, "had no effect"],
    ["bypassed row security", () => { state.active[0].bypassed = ["orders"]; }, "bypasses row security on orders"],
    ["a refused switch", () => { state.switchError = { code: "42501" }; }, "refused to switch"],
  ])("%s", async (_name, damage, message) => {
    damage();
    expect(await verify()).toEqual([expect.stringContaining(message)]);
  });

  it("only the missing table, not its grants too", async () => {
    state.resources = state.resources.filter(({ name }) => name !== "portal_access_logs");
    state.privileges = state.privileges.filter(({ object }) => object !== "portal_access_logs");
    expect(await verify()).toEqual([expect.stringContaining("Table public.portal_access_logs is missing")]);
  });
});

it("ignores extra policies that cannot widen the role's access", async () => {
  const base = state.policies[0];
  state.policies.push(
    { ...base, name: "staff", roles: ["authenticated"] },
    { ...base, name: "narrow", roles: ["public"], permissive: false },
  );
  expect(await verify()).toEqual([]);
});

it("passes on unexpected database errors", async () => {
  state.switchError = { code: "57014" };
  await expect(verify()).rejects.toEqual({ code: "57014" });
});
