import { getTableName, is } from "drizzle-orm";
import { getViewConfig, PgPolicy, type PgTable } from "drizzle-orm/pg-core";
import type postgres from "postgres";
import * as schema from "~/lib/db/schema";
import { portalGrants, portalIdentityTables, portalViews } from "./grants";

/** postgres.js types its transactions without the call signature they have. */
type Sql = postgres.Sql & Pick<postgres.TransactionSql, "savepoint">;

const role = schema.portalRole.name;
/** Supabase's Data API roles, and PUBLIC, which has_*_privilege also accepts. */
const outsiders = ["public", "anon", "authenticated"];

const tables = [...portalGrants.map(({ table }) => table), ...portalIdentityTables].map(
  (table) => getTableName(table),
);
const views = portalViews.map((view) => getViewConfig(view).name);
const sequences = portalGrants.flatMap(({ sequence }) => sequence ?? []);
const resources = [...tables, ...views, ...sequences];

const policies = Object.values(schema)
  .filter((value): value is PgPolicy & { _linkedTable: PgTable } => is(value, PgPolicy))
  .map((policy) => ({
    name: policy.name,
    table: getTableName(policy._linkedTable),
    command: (policy.for ?? "all").toUpperCase(),
    using: Boolean(policy.using),
    check: Boolean(policy.withCheck),
  }));

/**
 * Compares the database's portal role, grants and policies with grants.ts and
 * schema.ts. Returns one message for each mismatch, or none when all is well.
 * Reads only catalogs, in a read-only transaction, and repairs nothing. Rejects
 * if the database cannot be reached or queried.
 *
 * It checks that policies have their rules and that none is simply `true`, not
 * what else the rules say. It does not look at functions, or at PUBLIC access
 * outside the public schema.
 */
export async function verifyPortalPermissions(client: postgres.Sql): Promise<string[]> {
  const problems: string[] = [];
  await client.begin("read only", async (transaction) => {
    const sql = transaction as unknown as Sql;
    const [{ version }] = await sql<{ version: number }[]>`
      select set_config('statement_timeout', '15000', true),
        current_setting('server_version_num')::int as version`;
    if (version < 160000) {
      problems.push("The portal needs PostgreSQL 16 or later.");
      return;
    }
    // PostgreSQL 16 rejects the name of this privilege.
    const maintain = version >= 170000 ? ["MAINTAIN"] : [];

    const resourceCheck = await checkResources(sql);
    problems.push(
      ...resourceCheck.problems,
      ...(await checkOwners(sql)),
      ...(await checkOutsiders(sql, maintain)),
    );
    const roleCheck = await checkRole(sql);
    problems.push(...roleCheck.problems);
    if (!roleCheck.exists) return;
    problems.push(
      ...(await checkPrivileges(sql, maintain, resourceCheck.found)),
      ...(await checkGrantOptions(sql)),
      ...(await checkPolicies(sql)),
      // Last, because it changes the role for the rest of the transaction.
      ...(await checkSwitch(sql)),
    );
  });
  return problems;
}

/** Every resource exists and every table uses row security. */
async function checkResources(sql: Sql) {
  const rows = await sql<{ name: string; kind: string; rls: boolean }[]>`
    select relname::text as name, relkind::text as kind, relrowsecurity as rls
    from pg_class
    where relnamespace = 'public'::regnamespace and relname = any(${resources}::text[])`;
  const byName = new Map(rows.map((row) => [row.name, row]));
  const problems: string[] = [];
  const found = new Set<string>();
  for (const [label, names, kinds] of [
    ["Table", tables, ["r", "p"]],
    ["View", views, ["v"]],
    ["Sequence", sequences, ["S"]],
  ] as const)
    for (const name of names) {
      const row = byName.get(name);
      if (!row || !kinds.some((kind) => kind === row.kind)) {
        problems.push(`${label} public.${name} is missing. Apply the reviewed migration.`);
        continue;
      }
      found.add(name);
      if (label === "Table" && !row.rls)
        problems.push(`Row security is off on public.${name}. Enable it.`);
    }
  return { problems, found };
}

/**
 * Row security must not filter the app's own login, or staff pages lose their
 * data, nor the owners that the portal views read as, or shops see nothing.
 */
async function checkOwners(sql: Sql) {
  const [held] = await sql<{ filtered: string[]; invokers: string[]; blocked: string[] }[]>`
    with resource as (
      select oid, relname::text as name, relkind, relowner, reloptions from pg_class
      where relnamespace = 'public'::regnamespace and relname = any(${resources}::text[])
    )
    select
      array(select name from resource where relkind in ('r', 'p') and row_security_active(oid) order by 1) as filtered,
      array(select name from resource where relkind = 'v' and exists (
        select 1 from pg_options_to_table(reloptions)
        where option_name = 'security_invoker' and option_value::boolean) order by 1) as invokers,
      array(select name from resource v join pg_roles o on o.oid = relowner
        where relkind = 'v' and not o.rolsuper and not o.rolbypassrls and exists (
          select 1 from pg_rewrite w
          join pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = w.oid and d.refclassid = 'pg_class'::regclass
          join pg_class t on t.oid = d.refobjid
          where w.ev_class = v.oid and t.relrowsecurity
            and (t.relforcerowsecurity or not pg_has_role(o.oid, t.relowner, 'USAGE'))) order by 1) as blocked`;
  const problems: string[] = [];
  if (held.filtered.length)
    problems.push(`Row security filters the app's login on ${held.filtered.join(", ")}. The login must own these tables or have BYPASSRLS.`);
  if (held.invokers.length)
    problems.push(`Portal views must run as their owner, but security_invoker is on for ${held.invokers.join(", ")}. Turn it off.`);
  if (held.blocked.length)
    problems.push(`Row security filters the owner of ${held.blocked.join(", ")}. The owner must own the tables these views read or have BYPASSRLS.`);
  return problems;
}

/** Supabase can grant new tables, views and sequences to its API roles by default. */
async function checkOutsiders(sql: Sql, maintain: string[]) {
  const any = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", ...maintain].join();
  const rows = await sql<{ outsider: string; names: string[] }[]>`
    select outsider, array_agg(relname::text order by relname) as names
    from pg_class c cross join unnest(${outsiders}::text[]) outsider
    where relnamespace = 'public'::regnamespace and relname = any(${resources}::text[])
      and (outsider = 'public' or outsider in (select rolname from pg_roles))
      and case when relkind = 'S' then has_sequence_privilege(outsider, c.oid, 'USAGE, SELECT, UPDATE')
        else has_table_privilege(outsider, c.oid, ${any})
          or has_any_column_privilege(outsider, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES') end
    group by outsider order by outsider`;
  return rows.map(({ outsider, names }) => {
    const [who, from] = outsider === "public" ? ["PUBLIC", "PUBLIC"] : [outsider, `${outsider} and PUBLIC`];
    return `${who} must have no access to portal resources, but has some on ${names.join(", ")}. Revoke all privileges on them from ${from}.`;
  });
}

/** The role is ordinary, and the app's login may switch to it but not inherit it. */
async function checkRole(sql: Sql) {
  // Read the login's memberships themselves, because a superuser passes
  // pg_has_role without one. SET ROLE follows session_user. A login may hold
  // several, such as the admin-only one PostgreSQL gives a role's creator.
  const [held] = await sql<{
    attributes: string[];
    parents: string[];
    owner: boolean;
    usage: boolean;
    create: boolean;
    can_set: boolean;
    inherits: boolean;
    exposed: string[];
  }[]>`
    select
      array_remove(array[
        case when rolsuper then 'SUPERUSER' end, case when rolbypassrls then 'BYPASSRLS' end,
        case when rolcanlogin then 'LOGIN' end, case when rolcreaterole then 'CREATEROLE' end,
        case when rolcreatedb then 'CREATEDB' end, case when rolreplication then 'REPLICATION' end,
        case when rolinherit then 'INHERIT' end], null) as attributes,
      array(select roleid::regrole::text from pg_auth_members where member = r.oid order by 1) as parents,
      exists (select 1 from pg_shdepend where refclassid = 'pg_authid'::regclass and refobjid = r.oid and deptype = 'o'
        and dbid in (0, (select oid from pg_database where datname = current_database()))) as owner,
      has_schema_privilege(r.oid, 'public', 'USAGE') as usage,
      has_schema_privilege(r.oid, 'public', 'CREATE') as create,
      coalesce(login.can_set, false) as can_set,
      coalesce(login.inherits, false) as inherits,
      array(select rolname::text from pg_roles o where rolname = any(${outsiders}::text[])
        and pg_has_role(o.oid, r.oid, 'MEMBER') order by 1) as exposed
    from pg_roles r cross join lateral (
      select bool_or(set_option) as can_set, bool_or(inherit_option) as inherits
      from pg_auth_members join pg_roles m on m.oid = member
      where roleid = r.oid and m.rolname = session_user) login
    where r.rolname = ${role}`;
  if (!held)
    return { exists: false, problems: [`Role ${role} does not exist. Apply the reviewed migration.`] };

  const problems: string[] = [];
  if (held.attributes.length)
    problems.push(`${role} must be an ordinary role, but has ${held.attributes.join(", ")}. Remove with ALTER ROLE.`);
  if (held.parents.length)
    problems.push(`${role} must not belong to other roles, but belongs to ${held.parents.join(", ")}. Revoke that membership.`);
  if (held.owner) problems.push(`${role} must not own anything in this database. Reassign what it owns.`);
  if (!held.usage) problems.push(`${role} is missing USAGE on schema public. Grant it.`);
  if (held.create)
    problems.push(`${role} must not have CREATE on schema public. Revoke it from ${role} and PUBLIC.`);
  if (!held.can_set)
    problems.push(`The app's login has no explicit membership that lets it switch to ${role}. Grant ${role} to it WITH INHERIT FALSE, SET TRUE.`);
  if (held.inherits)
    problems.push(`The app's login must not inherit ${role}. Change its membership to INHERIT FALSE.`);
  if (held.exposed.length)
    problems.push(`${held.exposed.join(" and ")} must not be a member of ${role}. Revoke that membership.`);
  return { exists: true, problems };
}

/** "SELECT on orders" to its columns, or to "*" for a whole-object privilege. */
class Privileges extends Map<string, Set<string>> {
  add(privilege: string, object: string, columns: string[]) {
    const key = `${privilege} on ${object}`;
    this.set(key, new Set([...(this.get(key) ?? []), ...columns]));
  }
  /** What these include that `other` does not, such as "SELECT on orders (notes)". */
  without(other: Privileges) {
    return [...this].flatMap(([key, columns]) => {
      const covered = other.get(key) ?? new Set();
      const extra = covered.has("*") ? [] : [...columns].filter((column) => !covered.has(column)).sort();
      if (!extra.length) return [];
      return extra.includes("*") ? key : `${key} (${extra.join(", ")})`;
    });
  }
}

function declaredPrivileges(found: Set<string>) {
  const declared = new Privileges();
  for (const { table, select, insert, update, sequence } of portalGrants) {
    const name = getTableName(table);
    if (found.has(name)) {
      if (select) declared.add("SELECT", name, select.map((column) => column.name));
      if (update) declared.add("UPDATE", name, update.map((column) => column.name));
      if (insert) declared.add("INSERT", name, ["*"]);
    }
    if (sequence && found.has(sequence)) declared.add("USAGE", sequence, ["*"]);
  }
  for (const view of portalViews) {
    const { name, selectedFields } = getViewConfig(view);
    const columns = Object.values(selectedFields).map((field) => (field as { name: string }).name);
    if (found.has(name)) declared.add("SELECT", name, columns);
  }
  return declared;
}

/**
 * Effective privileges, so grants through PUBLIC count. Extensions in other
 * schemas legitimately grant to PUBLIC, so only the role's own count there.
 */
async function checkPrivileges(sql: Sql, maintain: string[], found: Set<string>) {
  const whole = ["INSERT", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", ...maintain];
  // The second half skips column privileges already reported for a whole table.
  const rows = await sql<{ object: string; privilege: string; columns: string[] }[]>`
    with relation as (
      select c.oid, relkind, nspname = 'public' as portal,
        case when nspname = 'public' then relname::text else nspname || '.' || relname end as object
      from pg_class c join pg_namespace n on n.oid = relnamespace
      where relkind in ('r', 'p', 'v', 'm', 'f', 'S') and nspname <> 'information_schema' and nspname !~ '^pg_'
    )
    select object, privilege, array['*'] as columns
    from relation cross join lateral unnest(
      case when relkind = 'S' then array['USAGE', 'SELECT', 'UPDATE'] else ${whole}::text[] end) privilege
    where case when relkind = 'S'
      then has_sequence_privilege(${role}, oid, privilege) and (portal or not has_sequence_privilege('public', oid, privilege))
      else has_table_privilege(${role}, oid, privilege) and (portal or not has_table_privilege('public', oid, privilege)) end
    union all
    select object, privilege, array_agg(attname::text)
    from relation join pg_attribute on attrelid = oid and attnum > 0 and not attisdropped
    cross join unnest(array['SELECT', 'UPDATE', 'INSERT', 'REFERENCES']) privilege
    where relkind <> 'S' and has_column_privilege(${role}, oid, attnum, privilege)
      and (portal or not has_column_privilege('public', oid, attnum, privilege))
      and (privilege in ('SELECT', 'UPDATE') or not has_table_privilege(${role}, oid, privilege))
    group by object, privilege
    order by object, privilege`;
  const held = new Privileges();
  for (const row of rows) held.add(row.privilege, row.object, row.columns);
  const declared = declaredPrivileges(found);
  return [
    ...declared.without(held).map(
      (privilege) => `${role} is missing ${privilege}. Grant it, and check that any columns named exist.`),
    ...held.without(declared).map(
      (privilege) => `${role} must not have ${privilege}. Revoke it from ${role} and PUBLIC.`),
  ];
}

/** The role may use its privileges but not pass them on. PUBLIC never can. */
async function checkGrantOptions(sql: Sql) {
  const [{ names }] = await sql<{ names: string[] }[]>`
    select array(
      select distinct object from (
        select oid::regclass::text, relacl from pg_class
        union all select attrelid::regclass::text, attacl from pg_attribute where attacl is not null
        union all select 'schema ' || nspname, nspacl from pg_namespace
      ) held(object, acl), aclexplode(acl)
      where is_grantable and grantee = (select oid from pg_roles where rolname = ${role})
      order by object) as names`;
  return names.length
    ? [`${role} must not be able to grant its privileges to others, but can on ${names.join(", ")}. Revoke GRANT OPTION FOR them.`]
    : [];
}

/** Declared policies are intact, and no other policy shows the role more rows. */
async function checkPolicies(sql: Sql) {
  const rows = await sql<{
    name: string;
    table: string;
    command: string;
    permissive: boolean;
    roles: string[];
    using: boolean;
    check: boolean;
    open: boolean;
  }[]>`
    select policyname::text as name, tablename::text as table, cmd as command, permissive = 'PERMISSIVE' as permissive,
      roles::text[] as roles, qual is not null as using, with_check is not null as check,
      coalesce(qual = 'true', false) or coalesce(with_check = 'true', false) as open
    from pg_policies
    where schemaname = 'public' and (tablename = any(${tables}::text[]) or ${role} = any(roles))
    order by tablename, policyname`;
  const label = (policy: { table: string; name: string }) => `Policy ${policy.name} on public.${policy.table}`;
  const held = new Map(rows.map((row) => [label(row), row]));
  const problems: string[] = [];
  for (const policy of policies) {
    const name = label(policy);
    const actual = held.get(name);
    held.delete(name);
    if (!actual) {
      problems.push(`${name} is missing. Create it from schema.ts.`);
      continue;
    }
    if (actual.roles.length !== 1 || actual.roles[0] !== role)
      problems.push(`${name} must apply only to ${role}, but applies to ${actual.roles.join(", ")}.`);
    if (actual.command !== policy.command)
      problems.push(`${name} must be for ${policy.command}, but is for ${actual.command}.`);
    if (!actual.permissive) problems.push(`${name} must be permissive.`);
    const rules = [policy.using && !actual.using && "USING", policy.check && !actual.check && "WITH CHECK"].filter(Boolean);
    if (rules.length)
      problems.push(`${name} has no ${rules.join(" or ")} rule. Add it from schema.ts; drizzle-kit push leaves rules out.`);
    if (actual.open) problems.push(`${name} has a rule that is just "true", so it limits nothing. Replace it from schema.ts.`);
  }
  // Restrictive policies only narrow access, and other roles' do not apply.
  for (const [name, { permissive, roles }] of held)
    if (permissive && (roles.includes(role) || roles.includes("public")))
      problems.push(`${name} is not in schema.ts but can give ${role} more access. Remove it.`);
  return problems;
}

/** The app's login can really switch, and row security then applies. */
async function checkSwitch(sql: Sql) {
  try {
    const [active] = await sql.savepoint(async (savepoint) => {
      const nested = savepoint as unknown as Sql;
      await nested`select set_config('role', ${role}, true)`;
      return nested<{ switched: boolean; bypassed: string[] }[]>`
        select current_user = ${role} as switched,
          array(select relname::text from pg_class
            where relnamespace = 'public'::regnamespace and relname = any(${tables}::text[])
              and relrowsecurity and not row_security_active(oid) order by 1) as bypassed`;
    });
    if (!active.switched) return [`Switching to ${role} had no effect.`];
    if (active.bypassed.length)
      return [`${role} bypasses row security on ${active.bypassed.join(", ")}.`];
    return [];
  } catch (error) {
    // insufficient_privilege. Anything else is unexpected.
    if ((error as { code?: string }).code !== "42501") throw error;
    return [`PostgreSQL refused to switch the app's login to ${role}. Check its membership.`];
  }
}
