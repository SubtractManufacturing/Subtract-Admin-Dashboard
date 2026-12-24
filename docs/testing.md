# Testing

## Layers

| Layer | Where | What is real | Run |
|---|---|---|---|
| Unit and component | `app/**/*.test.ts(x)` next to the code | One module or component. No Postgres, S3 or network. | `npm test` |
| Integration | `app/**/*.integration.test.ts` | Postgres and S3Mock. Files run in parallel on one shared database. | `npm run test:integration` |
| Route | `app/test/routes/*.integration.test.ts` | Loader/action, session cookie, staff gate, authorization, Postgres. | same |
| Serial | `*.serial.integration.test.ts` | Same, for tests that own global rows (cutover stage, feature flags, app settings). One file at a time. | `npm run test:serial` |
| End to end | `e2e/specs/*.spec.ts` | Browser, production build, worker, queue, Postgres, S3Mock. | `npm run build && npm run test:e2e` |

`npm run test:services:up` starts the Postgres and S3 containers (Docker) that every layer below unit needs.

Never put test files under `app/routes/`: flat routes would serve them.

## Outside services

- **Nothing leaves the machine.** `app/test/setup/network-guard.ts` blocks sockets to any other host, in Vitest and in the e2e servers. Tests do not read `.env`.
- **HTTP services** (Supabase Auth, Postmark, Stripe, Discord, Have I Been Pwned, CAD conversion) are mocked by `app/test/mocks/handlers.ts`, shared by Vitest and Playwright. In Vitest call `mockServices()` from `~/test/mocks/server`; `services.calls("postmark")` shows what was sent, and `services.use(http.post(...))` overrides an answer for one test.
- **S3** is the real SDK against S3Mock.
- **Postgres** is real. Do not mock `~/lib/db`.

## Rules for a new test

1. Test behaviour through the public seam: a function's result, rows in the database, the Response, what the user sees, what was sent to a service. Not which internal helper was called.
2. It must fail when the code is wrong. Break the code and watch it go red before you commit; the nightly mutation run checks the same thing.
3. Work out expected values by hand. Never compute them with the code under test.
4. Create your own rows with unique values, and clean them up. In parallel layers never assert on totals, on "the first row", or on shared settings.
5. No fixed sleeps, no real clock where the date matters (`vi.setSystemTime`), no dependence on the machine's time zone.
6. A real bug you are not fixing now: `it.fails("BUG: …")` (Vitest) or `test.fail()` (Playwright) asserting the correct behaviour. It turns red once the bug is fixed.
