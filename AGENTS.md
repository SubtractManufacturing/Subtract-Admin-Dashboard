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
