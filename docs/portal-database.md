# Restricted portal database access

Portal members reach the database through a role that sees one shop at a time. It is a second check behind the app's own authorization, as described in [shared portal access](portal-access.md). Staff pages, the Dev preview and the worker keep using the normal connection.

## How the role is selected

`withPortalDatabase(userId, accountId, work)` in `app/lib/portal/db.server.ts` runs `work` in one transaction on the app's existing connection pool:

1. Check the live membership and lock it. Revoked, suspended, archived and non-vendor access gets a 403. A revocation that arrives later waits for this transaction.
2. Record the person and Account, then switch to `subtract_portal`. All of these settings end with the transaction, so the pooled connection returns with no role or identity.
3. Confirm that PostgreSQL is applying row security to every portal table. If it is not, stop.
4. Run `work`. The shared `db` uses this transaction for everything `work` calls.

Pass a user ID from a verified session. Inside `work`:

- Await everything. A query that starts after the transaction ends gets an error. It never falls back to the normal connection.
- Keep storage, PDFs, email and Discord outside. PostgreSQL closes a transaction left idle for 10 seconds.
- Wrap a query that may fail in `db.transaction`. Any other database error cancels the whole call, even if caught.
- Do not nest calls.

## What the role can see

The policies are at the end of `app/lib/db/schema.ts`. Each one requires a live shop: a current membership of a vendor Account that is not suspended or archived, in an Organization that is not archived. Without a person and an Account, every table is empty.

| Data | Access |
| --- | --- |
| Orders | Open jobs that no other shop holds, and the shop's own jobs unless archived. The role can lock open jobs but only change the status of its own. |
| Parts, current CAD and drawings | Those on visible jobs |
| Files on an order | Documents recorded for this shop, and extras from the job's latest board post |
| New uploads and packing slips | The signed-in person can link and record a file only in the transaction that adds it, and only on the shop's current job |
| Dibs, feedback and notices | The shop's own. New rows must name the signed-in person. |
| Order events | On visible jobs: this shop's purchase orders, uploads and packing slips, and the latest board post. Status and assignment events show only their type and time. |
| Access log | Add entries only |

`app/lib/portal/grants.ts` lists the columns. Customer pricing, notes, contacts and staff accounts are left out. Event titles and staff emails are too.

Six views run as their owner to answer narrow questions that the policies would otherwise block:

- `portal_shop` identifies the live shop.
- `portal_job_holds` says whether a job is held, without naming the other shop.
- `portal_notice_orders` gives the order number on an old notice.
- `portal_shipments` gives the shipping destination for the shop's own jobs in inspection. The customer's name is looked up on the normal connection after this view returns the job.
- `portal_order_changes` says when a visible job last changed status, shop or posting. Event metadata can name other shops, so it is left out.
- `portal_new_uploads` lists files the signed-in person added in the current transaction. Recording a document event opens its file to the shop, so the event may only name one of these. Otherwise a shop could open a file left on the job by an earlier shop.

These views are empty on the normal connection. Code shared with the Dev preview must also check the tables directly, as `jobEvidence` does.

To add a file, insert the attachment, link it to the order, then record the event. Use separate statements in one transaction and leave `created_at` to its default.

## Before rollout

Everything below goes into **one migration that a developer generates and reviews by hand** once the PR is ready to merge. Agents must not generate, write or edit it. Drizzle generates only step 1. The developer adds the rest to the same migration, so CI and every environment match.

1. **Role, views and policies.** Do not create the role by hand first, or the migration will fail because it already exists.
2. **Grants for `subtract_portal`.** It needs use of the `public` schema, the column and table privileges in `portalGrants`, use of the two sequences named there, and read access to the views in `portalViews`. It must hold nothing else, and none of it `WITH GRANT OPTION`.
3. **Membership for the app's login.** The login in `DATABASE_URL` needs an explicit membership that lets it switch to the role without inheriting it: `GRANT subtract_portal TO <app login> WITH INHERIT FALSE, SET TRUE`. This needs PostgreSQL 16 or later, where creating a role does not give its creator that right. `npm start` applies migrations with the app's own login, so `CURRENT_USER` names it there. Name the login if migrations run as someone else. A superuser can switch without the membership, so a working portal on a superuser login does not prove it is there.
4. **Restrictions on the 26 portal resources.** Revoke every privilege on them from `PUBLIC`, `anon` and `authenticated`. They are the 15 tables in `portalGrants`, the 3 in `portalIdentityTables`, the 6 views and the 2 sequences. Supabase grants new tables, views and sequences to `anon` and `authenticated` by default, and the views run as their owner. Those two roles exist on Supabase and in CI. A plain Postgres database needs them too, unless the migration checks for them before naming them.

Then check what the migration cannot settle:

- **Ownership.** The login that runs migrations should own the tables and views. The app and worker logins must own the tables or bypass row security. Otherwise staff pages and background jobs lose their data as soon as row security is on. `db:verify-permissions` checks this for the app's login on the 18 portal tables. Check the other tables by hand.
- **Worker login.** `db:verify-permissions` checks only the login it connects with. If the worker's `DATABASE_URL` or `DATABASE_DIRECT_URL` uses another login, check that login's access by hand.
- **Other tables.** The restrictions cover only the 26 resources. Keep the Data API disabled and review `anon` and `authenticated` grants on the rest separately. Supabase's advisor may flag the views because they run as their owner. They return nothing to any role except `subtract_portal`.

`subtract_portal` must not be able to sign in, inherit, bypass row security, own anything or belong to another role.

### Check the permissions

`npm run db:verify-permissions` compares the database with `grants.ts` and `schema.ts`. It works in a read-only transaction and never fixes anything. It exits with 0 only if it finished and found no problems. Otherwise it lists each problem, or says why it could not check, without showing connection details.

| Area | What must be true |
| --- | --- |
| Role | It has none of the abilities ruled out above, and holds exactly the declared privileges without being able to grant them to others. |
| App login | It has the explicit membership, does not inherit the role and can switch to it. Row security does not filter it on the portal tables. |
| Views | They run as their owner, so `security_invoker` is off. The owner owns the tables they read or bypasses row security. Otherwise shops see nothing. |
| Other roles | `PUBLIC`, `anon` and `authenticated` have no access to the 26 resources. |
| Row security | It is on for all 18 portal tables and applies to the role. |
| Policies | Each one in `schema.ts` exists with its rules, for the right command and role. No rule is just `true`, and no extra policy gives the role more access. |

- It uses `DATABASE_URL`, or the file in `DATABASE_URL_FILE`. **The file wins**, including one named in `.env`, so make sure neither points at the wrong database. Use the app's own login, because the membership and row security checks apply to whoever connects.
- The same command works inside the production container.
- **Migration Check** in `pr-checks.yml` runs it on a new PostgreSQL 16 database after applying the committed migrations. That database first gets `anon`, `authenticated` and Supabase's default grants, so a missing restriction fails the PR. If it fails, correct the migration. Do not add grants to the workflow. CI connects as a superuser, which bypasses row security, so only a run with the real login proves the ownership checks.

Apart from rejecting a plain `true`, it does not judge what a policy rule says. The [isolation tests](#verification) cover that.

### If the permissions are wrong at startup

When `PORTAL_ORIGIN` is set, the web server runs the same check once as it starts. If it finds a problem or cannot finish within 30 seconds, **only the portal closes**. Portal pages return 503, invitations are blocked, and **Admin Console → Users** says why. Staff pages, the Dev preview and the worker keep running. The server log lists every problem.

Signing out is the one exception. `POST /portal/logout` still ends the session, because it never uses the database. It accepts only forms posted from the portal itself.

The result lasts until the app restarts. After fixing the database, run `npm run db:verify-permissions`, then restart the app. Permissions that break while the app is running are not noticed until the next start, but `withPortalDatabase` still confirms the role and row security on every call.

### Development databases

`npm run dev` pushes the schema, so it creates the role and views but not the grants, membership or restrictions. The portal stays closed until a developer adds them and restarts the app. The Dev preview still works. Push also creates the policies **without their rules**: Drizzle Kit 0.31.10 leaves out every `USING` and `WITH CHECK` expression. PostgreSQL then denies every row without an error, so a shop sees an empty board while the Dev preview, which uses the normal connection, still lists jobs. `drizzle.config.ts` lists the role so that later pushes recognize it. **A developer still needs to confirm that a second push succeeds.** This was checked only by reading Drizzle Kit's source.

After a push creates a policy, or a policy changes in `schema.ts`, a developer must add the rules from `schema.ts` to the development database. Pushing again does not add them, because push does not compare policy rules. It also ignores edits to an existing view. Migration generation includes the rules and detects those edits.

To find policies that push left empty, run this read-only query. It should return no rows:

```sql
select tablename, policyname, cmd from pg_policies
where 'subtract_portal' = any(roles)
  and ((cmd <> 'INSERT' and qual is null) or (cmd in ('INSERT', 'UPDATE') and with_check is null));
```

## Verification

`app/lib/portal/db.integration.test.ts` runs against a migrated database on the local computer or in CI. It never creates the role or grants, so it fails until the migration has them. It checks the role's attributes, compares its actual privileges with `grants.ts`, checks that every policy has its rules, and covers isolation, pooled connections, late queries, revocation, forged writes, borrowed files and hidden event details.

After deploying to staging, repeat the [rollout checks](portal-access.md#database-rollout-checks) through the real connection pooler, with two shops and an ordinary Supabase token. The tests cannot prove the hosted grants, ownership or pooler behavior.

## Limits

- The role shares the app's login, so SQL injection could switch back to the normal role. A separate portal login and connection pool would prevent that.
- The role can see the IDs of all files linked to a visible order, but not their names or storage keys.
- Policies read whole sets of visible jobs and parts. Measure file and document queries again as order volume grows.
