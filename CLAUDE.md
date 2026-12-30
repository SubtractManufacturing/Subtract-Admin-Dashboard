# CLAUDE.md

@AGENTS.md

## Project Overview
This is a Remix application for Subtract Manufacturing's admin dashboard.

## Development Commands

### Core Development
- `npm run dev` - Push the schema to the configured database during `predev`, run cutover startup, then start the web server and worker. Check the database target first.
- `npm run build` - Build for production
- `npm run lint` - Run ESLint
- `npm run typecheck` - Run TypeScript type checking (includes test files via tsconfig.test.json)
- `npm run test` - Run unit tests once, excluding `*.integration.test.ts` (no database required)
- `npm run test:watch` - Watch the same unit tests (no database required)
- `npm run test:ci` - Run unit and integration tests, then run the serial integration files one at a time. Use a disposable, migrated Postgres database via `DATABASE_URL` and configure S3Mock as in `.github/workflows/pr-checks.yml`.
- `npm run test:serial` - Run only `*.serial.integration.test.ts` files against the disposable database

### Database Operations
- `npm run db:push` - Push schema changes directly to the configured database, which may be remote
- `npm run db:migrate` - **MANUAL ONLY**. Apply existing migrations to the configured database.
- `npm run db:studio` - Open Drizzle Studio GUI
- `npm run db:verify-permissions` - Read-only check of the portal role's permissions in the configured database. Exits with 1 if it finds a problem or cannot finish. Report problems to the developer. See `docs/portal-database.md`.

## Development Constraints & Rules
- **SOFT DELETES**: All entities use `isArchived` (boolean).
- **ORDER NUMBERS**: Follow pattern `YY[LETTER][5-DIGIT]` (e.g., "25Z00001").

## Architecture
- **Framework**: Remix (Vite)
- **ORM**: Drizzle + PostgreSQL
- **Schema Location**: `/app/lib/db/schema.ts`

## Download Architecture
All file downloads use a unified resource route: `app/routes/_protected.download.$.ts`

### URL Patterns
- `/download/attachment/{id}` — Attachment by ID
- `/download/part/{id}` — Part CAD/STEP file
- `/download/quote-part/{id}` — Quote part CAD file
- `/download/quote/{id}` — Quote bundle ZIP
- `/download/s3/{key}` — Direct S3 key download
- `/download/mesh/{partId}` — Part mesh URL (returns JSON)

### Client Usage
Always use the `useDownload()` hook (`app/hooks/useDownload.ts`) for consistent UX. Downloads happen instantly via fetch + blob without opening new tabs.

```tsx
import { useDownload } from '~/hooks/useDownload';

const { download, isDownloading } = useDownload();

<button onClick={() => download(`/download/attachment/${id}`)}>
  {isDownloading ? 'Downloading...' : 'Download'}
</button>
```

### Adding New Download Types
1. Add a new case to the switch in `app/routes/_protected.download.$.ts`
2. Implement the handler function in the same file
3. Use the unified download URL pattern in client code
