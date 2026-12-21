# Organizations Release B review

**Release gate open for personal review only.** Record the reviewer's decision, build revision, findings and retest before merge or deployment. The two previews use separate disposable databases and buckets. Never use either preview to access a shared database, rehearse a production restore or sign off a backup.

## Open the previews

| Role | Switch | Post-Unlock |
|---|---|---|
| Admin | [Sign in](http://127.0.0.1:3911/__role/Admin) | [Sign in](http://127.0.0.2:3912/__role/Admin) |
| Dev | [Sign in](http://127.0.0.1:3911/__role/Dev) | [Sign in](http://127.0.0.2:3912/__role/Dev) |
| User | [Sign in](http://127.0.0.1:3911/__role/User) | [Sign in](http://127.0.0.2:3912/__role/User) |

Each link sets a synthetic identity for that host and opens Customers. Switching roles replaces that host's cookie. The local harness serves the identity endpoint separately from Remix. It runs the built app with the normal staff, role and database checks. The post-Unlock database is seeded directly in its final state. It does not represent a restore or prove grouping. No email, Stripe, production queue or external identity credentials are supplied.

## Personal review checklist

| Area | Review in both previews | Additional checks |
|---|---|---|
| Customers | Open /customers, search Northline Tools, inspect both people, change sorting and open a detail page. Open /customers/1 and verify the UUID redirect. | In Switch keep both accounts distinct. Rename Morgan Reed and check that the Contact stays Morgan. |
| Vendors | Open /vendors, Copper Mill and /vendors/1. Inspect the person, terms, order history and files. | Post-Unlock also lists Northline as a Vendor under the same Organization. Follow both role links. |
| Contacts and addresses | Review the profile editor and the billing and shipping fields. | Switch hides extra records, website, main phone, second role and merge actions. Post-Unlock inspect Taylor River, add a second address and change the default. |
| Merge | Check /customers/merge as User and Admin. | User receives 403. Admin and Dev receive 409 in Switch. In the other preview inspect duplicates, field conflicts, survivor selection and Contact merge. Merge last because it changes the sample. |
| CRM | Open /crm, inspect the fixture call, add a communication and revisit the Customer. | Check that Switch records remain representable on a legacy Customer. Vendor-only communications must be refused. |
| Quotes and Orders | Open /quotes/1 and /orders/O-101. Inspect the Aluminum fixture, parties, totals, email recipient and print layouts. | Preview a quotation, purchase order, invoice and packing slip. Inspect names, both addresses and line wrapping. Open the generated PDF from Order files. Avoid sending mail or calling a payment provider. |
| Cutover | Check /cutover as User, Dev and Admin. Review group navigation and stage text. | Expect 403 for User. Switch should show zero differences. Avoid pausing the shared review instance. The other preview should show frozen legacy records. |

Run `node scripts/check-organizations-preview.mjs` with both servers up to repeat role and direct request checks. It checks both detail routes, denied contact and address mutations, second accounts, organization-only fields, merge requests, quote and order data and the CRM list. The script expects the original sample names and links. Review the actual page layouts separately.

## Repeat locally on Windows

Use Node 22, Java 25, Chrome and a disposable PostgreSQL 16 cluster. Run from this worktree. No repository environment file is needed. The preview process clears inherited application settings before importing application code. Do not start the regular app or worker for this review.

1. Install dependencies with `npm ci` and build with `npm run build` in a clean shell. The build does not need production credentials.
2. If the current PostgreSQL and S3Mock services are still running, reuse them. Otherwise the following PowerShell example creates a fresh local cluster and starts S3Mock. Use these ports only for the disposable services. The loopback cluster trusts local connections and must contain synthetic data only.

```powershell
$root = Join-Path $env:TEMP ("org-qa-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $root
npm install --prefix $root @embedded-postgres/windows-x64@16.16.0-beta.19 --no-audit --no-fund
$bin = Join-Path $root 'node_modules/@embedded-postgres/windows-x64/native/bin'
& "$bin/initdb.exe" -D "$root/data" -U postgres -A trust -E UTF8 --locale=C
& "$bin/pg_ctl.exe" -D "$root/data" -o "-p 56483 -h 127.0.0.1" -l "$root/postgres.log" start
curl.exe -fsSL https://repo.maven.apache.org/maven2/com/adobe/testing/s3mock/5.2.3/s3mock-5.2.3-exec.jar -o "$root/mock.jar"
$mock = Start-Process java -ArgumentList '-jar mock.jar --server.address=127.0.0.1 --http.port=56489 --server.port=56490' -WorkingDirectory $root -WindowStyle Hidden -PassThru
```

3. After S3Mock starts, run these commands in separate terminals. Each invocation creates a new randomly named database and bucket. The harness runs the migrations through 0025, seeds records, reviews and syncs them and enters Switch. Only the second harness sets the fixture stage to Unlocked.

```powershell
node --import tsx scripts/organizations-preview.mjs switch
node --import tsx scripts/organizations-preview.mjs unlocked
```

4. For a reset stop the two Node commands and repeat step 3. Once review is complete stop the two commands, stop the S3Mock process launched for this session and run `& "$bin/pg_ctl.exe" -D "$root/data" stop`. Previous disposable databases remain inside that test cluster. Never reuse the QA clone or a production connection string.

## Integration inventory

Release B starts at v1.9.0 (6b0463a). Application changes were selectively ported from origin/feat/organizations-accounts at a746f16. This is a source integration onto A, without changing the draft branch or replaying its old deployment plan. The 109 initially imported application and test paths include the UUID data layer, profile editors, CRM, merge service, authorization consumers, email resolution, RFQ, order and quote pages, documents and test helpers. The existing authorization registry and Events page were combined with A's changes. The A schema, review transfer, Sync, Check and group planning remain in place. The superseded backfill, reconciliation page, their three tests, old schema changes and package scripts were excluded. Migration 0025 adds Switch audit storage, contact Discord IDs and transaction address snapshots.

| Paths | Compatibility check |
|---|---|
| Web startup, staff authorization, RFQ webhook, queue startup | Shadow blocks ordinary staff and intake. Elevated cutover tools remain reachable. Verify 503 and queue recovery through a real restart. |
| Organizations accounts, Customer and Vendor forms, CSV and Stripe address import | UUID reads use the shared account projection. Switch maps the affected party inside the transaction. Compare legacy display-name fallbacks, aliases, terms, address roles and archive state. |
| Quotes, Orders, Parts, duplication, conversion and RFQ commit | Check both legacy and account references after creation, reassignment and clearing an optional Vendor. Confirm conversion and duplicate paths retain the right accounts. |
| Files, CRM, Notes, Events, Action Items | Compare attachment ownership, communication IDs and numeric references before Unlock. Validate UUID references, archived histories and active match review metadata after Unlock. |
| RFQ matching, receipt scanning, notifications, Stripe, job board, emails and documents | Verify a Vendor-only match creates a separate Customer during Switch. Verify integer external IDs during Switch, customerAccountId after Unlock, delayed legacy deliveries and unknown-ID failures. |
| Unlock and merge | Check stale plans, duplicate Contacts and aliases, shared files, multi-member field choices, surviving account UUIDs, Notes and histories. Confirm only folded accounts archive. |

## Operational holds

- Obtain personal UI sign-off. Resolve staffing for both snapshots, verify the backup method, agree whether other releases are frozen during the soak, and coordinate webhook and Stripe consumers. Schedule a separately authorized restored-copy rehearsal.
- Apply additive migration 0025 before starting B. Unlock captures the current defaults before group merges. Earlier historical addresses cannot be reconstructed from those defaults.
- In the Unlocked preview, open Q-102 before resolving O-101. Verify that the simulated checkout address on O-101 can be selected for Q-102 without changing the customer default. Try a one-off address on Q-101 and verify it stays off the customer profile. Promote the O-101 address and check that a new quote defaults to it while older documents retain their own addresses.
- Verify a vendor with a Discord ID through Switch and Unlock. Change the primary contact and check that the job board uses the new primary’s ID or falls back to the vendor name if blank. Switch back and verify the original ID.
- Verify the restricted switch_audit table created by migration 0025. Check RLS, grants, append access, retention and backup coverage. Confirm that an audit write failure aborts the business transaction. Never expose before and after payloads through staff Events.
- Review coverage of every write, including in-flight worker handlers, side effects and raw queries. A request or job admission check alone cannot prove that a drain waits for its final commit. Finish independent daily request reconciliation and a replay rehearsal with later valid edits. Profile repair is limited to representable differences, rechecks the displayed differences and aborts on residual drift.
- Pause intake and drain all old processes before the snapshot. Recheck late arrivals, review fingerprints and approved plans without importing or resetting decisions. The reported production baseline was 189 of 189 reviewed, eleven approved groups and zero differences. These are observations, never hard-coded thresholds. Validate Check again under lock. Keep groups separate through Switch.
- Rehearse real A rollback and re-entry on an isolated restore. Reconcile RFQ receipts against the ledger and scan twice. Exercise a missed notification, RFQ import, conversion, Stripe checkout and the five-working-day soak. Verify old links during and after account folds. Audit daily before attempting a rollback.
- Before the pre-Unlock drain, pause external intake, stop worker consumers gracefully, remove web replicas from ordinary traffic and wait for in-flight requests and jobs to finish. Keep only the operator path available. Verify the snapshot separately. The confirmation records the operator's assertion and identifier. It cannot verify provider completion or restorability. A failed attempt must leave Switch gated. To abort a pause, type RESUME on the cutover dashboard and choose Cancel pause. This invalidates the drain in Switch or Shadow. Reconcile writes and take a fresh snapshot after a new drain before retrying Unlock. Check approved blank terms and addresses against the plan. Verify multi-member plan results independently before allowing the one-way step. Release C remains separate.
