import { is, type SQL } from "drizzle-orm";
import {
  getTableConfig,
  getViewConfig,
  PgDialect,
  PgPolicy,
  PgRole,
  PgTable,
} from "drizzle-orm/pg-core";
import { expect, it } from "vitest";
import { JOB_BOARD_EVENT_TYPES } from "~/lib/job-board/types";
import { portalGrants, portalViews } from "~/lib/portal/grants";
import * as schema from "./schema";

type Linked = PgPolicy & { _linkedTable: PgTable };
const exported = Object.values(schema);
const publicTables = exported
  .flatMap((value) => (is(value, PgTable) ? [getTableConfig(value)] : []))
  .filter((table) => (table.schema ?? "public") === "public");
const text = (rule: SQL | undefined) => new PgDialect().sqlToQuery(rule!).sql;
const policies = exported.filter((value): value is Linked => is(value, PgPolicy));

it.each(publicTables)("enables RLS without client policies on public.$name", (table) => {
  expect(table.enableRLS).toBe(true);
  // Portal policies are exported and linked, so none may hide in a table.
  expect(table.policies).toEqual([]);
});

it("declares one ordinary restricted role", () => {
  expect(exported.filter((value) => is(value, PgRole))).toEqual([schema.portalRole]);
  expect(schema.portalRole).toMatchObject({ name: "subtract_portal", inherit: false });
});

it.each(policies)("$name applies only to the portal role and one command", (policy) => {
  expect(policy.to).toBe(schema.portalRole);
  expect(["select", "insert", "update"]).toContain(policy.for);
  // Drizzle Kit writes bound values into the policy as $1.
  for (const rule of [policy.using, policy.withCheck])
    if (rule) expect(new PgDialect().sqlToQuery(rule).params).toEqual([]);
});

it("has a policy for exactly the commands the role is granted", () => {
  const granted = portalGrants.flatMap(({ table, select, insert, update }) =>
    [select && "select", insert && "insert", update && "update"]
      .filter(Boolean)
      .map((command) => getTableConfig(table).name + " " + command),
  );
  const declared = policies.map(
    (policy) => getTableConfig(policy._linkedTable).name + " " + policy.for,
  );
  expect(declared.sort()).toEqual(granted.sort());
});

it.each(portalViews.map((view) => getViewConfig(view)))("$name answers only a live shop on the portal role", (view) => {
  const { sql, params } = new PgDialect().sqlToQuery(view.query!);
  expect(params).toEqual([]);
  for (const check of [
    "current_user = 'subtract_portal'",
    "current_setting('app.portal_user_id', true)",
    "current_setting('app.portal_account_id', true)",
    `"portal_memberships"."revoked_at" is null`,
  ])
    expect(sql).toContain(check);
});

it("keeps the board events in step with the app", () => {
  const view = text(getViewConfig(schema.portalOrderChanges).query);
  const events = text(schema.portalEventsRead.using);
  for (const type of Object.values(JOB_BOARD_EVENT_TYPES)) {
    expect(view).toContain(`'${type}'`);
    expect(events).toContain(`'${type}'`);
  }
  expect(events).toContain(`"event_type" = '${JOB_BOARD_EVENT_TYPES.POSTED}'`);
});

it("keeps status and assignment metadata from the portal", () => {
  expect(text(schema.portalEventsRead.using)).not.toMatch(/status_change|vendor_assigned/);
  expect(Object.keys(getViewConfig(schema.portalOrderChanges).selectedFields)).toEqual([
    "entityId", "eventType", "createdAt",
  ]);
});

it("lets a shop link and record only its new uploads", () => {
  for (const policy of [schema.portalOrderAttachmentsInsert, schema.portalEventsInsert])
    expect(text(policy.withCheck)).toContain("portal_new_uploads");
  // The view recognizes a new file by this time, so nobody may choose it.
  expect(text(schema.portalAttachmentsInsert.withCheck)).toContain(`"created_at" = localtimestamp`);
});
