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

First time only, for the browser layer: `npx playwright install chromium`.

Never put test files under `app/routes/`: flat routes would serve them.

## What runs when

| When | What | Why there |
|---|---|---|
| `git commit` (husky, lint-staged) | ESLint on staged files; unit tests that import them | Seconds, and only what you touched |
| `git push` (husky) | Typecheck; every unit test | No Docker needed; catches what the staged subset missed |
| Every push to a pull request, and master after a merge (`pr-checks.yml`) | Lint, types, migration drift, all Vitest layers with the coverage floor, browser tests in Chromium and mobile, Trivy | Everything that can tell whether this change is safe |
| Pull requests touching the image (`docker-smoke.yml`) | Build the production image, start web and worker, check health | Slow, and only breaks when those files change |
| Nightly (`nightly.yml`) | Browser tests three times in Chromium, Firefox and WebKit; all Vitest tests shuffled in three time zones; known bugs; the test audit; Docker; Trivy | Too slow for every push, or breaks without a push: the date, a flaky test, a new CVE, a new base image |

A failing night opens one GitHub issue and closes it when it passes again. `git commit --no-verify` skips the hooks when you must; CI still runs everything.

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

## Known bugs

`npm run test:bugs` lists every bug pinned by an `it.fails("BUG: …")` test and the reason it fails. It exits non-zero if a marker proves nothing: the test passes, or it fails on something other than an assertion. To fix one, change `it.fails` to `it`, drop the `BUG:` prefix, and fix the code until it is green.

## Many serial tests fail at once

Look at the first integration failure, not at the Sync tests. Sync works on every row in the database, so rows left by one failed test fail all of them.

## Which tests earn their keep

`npm run test:audit` screens for tests that have never caught a regression. "Never failed in CI" is weak evidence, because most breakage is caught on a laptop and GitHub keeps logs for 90 days. So it also empties every block of code a unit test runs and checks that the test notices. Tests that miss that are tried again against small changes, such as a flipped condition, because "does not send the email" holds when the code does nothing. The report (`reports/test-audit.md`) lists:

- **Cannot catch a regression**: the test runs code and passes however that code is broken. Strengthen it, delete it, or accept it with a reason in `scripts/test-audit-allow.json` (`{ "path/to/file.test.ts": { "full test name": "reason" } }`).
- **Files with a record**: red in CI before, or changed by a bug fix.

Each worker needs about 500 MB; `MUTATION_WORKERS=2` limits them. Integration tests are left out, as each mutant would need a database round trip. Check one by hand:

```sh
MUTATION_TESTS=app/lib/quotes.integration.test.ts npx stryker run --mutate app/lib/quotes.ts:700-800 --concurrency 1
```
