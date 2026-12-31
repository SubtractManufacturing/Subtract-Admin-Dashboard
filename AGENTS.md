# Database migrations

- Make schema changes in `app/lib/db/schema.ts` and keep those edits. When the
  feature is ready to merge, a developer runs `npm run db:generate` manually,
  reviews the migration, and commits it.
- Never run `npm run db:generate`, `drizzle-kit generate`, or an equivalent.
  Never generate, handwrite, edit, or delete migrations, migration SQL,
  snapshots, or journal entries, including files under `drizzle/`.
- Report migration drift or failed migration checks to the developer. Never
  auto-fix them, revert schema changes to silence checks, or bypass safeguards
  with another config, environment changes, or changes to CI.
- `npm run dev` runs `predev`, which pushes the schema to the configured
  database with `drizzle-kit push`. Never start dev or run `npm run db:push`
  to work around these rules.

# Portal database permissions

- `app/lib/portal/grants.ts` is the only list of what the `subtract_portal` role
  may access. When portal code needs another column, table or view, update it
  together with the policies in `app/lib/db/schema.ts`.
- Drizzle does not generate grants. A developer adds them to the one reviewed
  migration, along with the role membership and the revocations in
  `docs/portal-database.md#before-rollout`. Tell the developer when a change
  needs one of these. The migration rules above still apply.
- `npm run db:verify-permissions` is read-only and checks the database in
  `DATABASE_URL`. The Migration Check job runs it after applying the committed
  migrations.
- Report its problems to the developer. Never auto-fix them by changing the
  database or CI, loosening the verifier or `grants.ts`, or bypassing the
  portal's startup check. Permission changes that a developer explicitly
  requests are fine.

# Test database safety

- Run `npm test` by default. It excludes `*.integration.test.ts` and needs no
  database. `npm test -- <path>` keeps that exclusion.
- Never run Vitest directly with a directory or partial name filter. It can
  match integration tests, and Vitest loads `.env`, which may hold credentials
  for a hosted or shared database.
- Run tests that write to a database only against a disposable local one. First
  verify that its host is this computer and that it is disposable. Then running
  Vitest directly with explicit integration test filenames is fine.
- Set `DATABASE_URL` and `DATABASE_DIRECT_URL` explicitly in the shell for that
  run. Never rely on `.env`. Make sure no `DATABASE_URL_FILE` or
  `DATABASE_DIRECT_URL_FILE` is set, including in `.env`, because the file wins.
- Use a different target only when a developer specifically directs it.
- If a test writes to an unintended database, stop and tell the developer. Do
  not clean up on your own.
