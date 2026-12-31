# Portal manual review

Use a test environment with synthetic orders, a test mailbox and isolated file storage. Both the staff preview and the portal can update orders. Use test destinations for outbound mail and Discord. Keep customer files and real shop addresses out of this exercise.

## Automated browser tests

Run these before the walkthrough. `npm run test:e2e:portal` opens Chromium against a portal that is **already running** on your computer. Tests tagged `@mobile` run a second time at Pixel 7 size. The suite has its own `playwright.portal.config.ts` and `e2e/portal` folder. It is independent of PR 215's root `playwright.config.ts` and `e2e/specs`.

### What it needs

- **A dedicated PostgreSQL database on `localhost`.** Never use a shared or existing development database, because the tests add and delete rows. It needs the current schema and the portal role, grants, membership and policies described in [portal database access](portal-database.md#before-rollout). Have a developer prepare it. Do not loosen permissions or skip checks to get a run through.
- **An open baseline.** The database's cutover state must be `unlocked` with the maintenance gate off. Otherwise every portal page returns 503.
- **No Discord webhook.** Leave both the **Action Items** and **Job Board** webhooks unset in that database. The suite refuses to run if either is saved, because the Dibs test could post to a real channel.
- **One local Supabase Auth service for both sites, and Mailpit**, set up as in [sign-in setup](portal-auth.md#local-review-without-real-email). Put `PORTAL_ORIGIN` and `PORTAL_DEV_MAILBOX_URL` in the ignored `.env.local`. The suite creates and deletes sign-ins, so it takes `SUPABASE_URL` and both keys **from the shell only** and refuses an address that is not on this computer. It does not read `_FILE` variants.

### Run it

Use a production build of the code under test. Start it with `node` directly: `npm run dev` pushes the schema and `npm start` runs migrations. These commands are for PowerShell.

**In each terminal, first run the [local settings block](portal-auth.md#existing-windows-setup)** and continue only if it prints **Ready**. It fills in the local sign-in service, the database and `PUBLIC_APP_URL` for that window. It also works with an older `.env.local` that still has `PORTAL_SUPABASE_*` keys, and refuses hosted addresses. It asks for the connection string, which keeps it out of shell history. Enter the same one in both terminals.

```powershell
# Once per checkout
npx playwright install chromium

# Terminal 1, after the local settings block: the app
npm run build
$env:HOST = "127.0.0.1"; $env:PORT = "5173"; $env:NODE_ENV = "production"
npm run db:verify-permissions   # read-only, must pass
node --env-file=.env.local node_modules/@remix-run/serve/dist/cli.js build/server/index.js

# Terminal 2, after the local settings block: the tests
npm run test:e2e:portal
npm run test:e2e:portal -- --project=mobile   # @mobile tests only
```

`PORTAL_ORIGIN` must match the server, here `http://portal.localhost:5173`. `PORTAL_E2E_DATABASE_URL` is read only from the shell and must be the server's `DATABASE_URL`. Use `localhost` or `127.0.0.1` with no query string, such as `?sslmode=…`. The suite refuses parameters and addresses that are not on this computer, but cannot tell whether the two match. The command leaves out `.env` so the server does not pick up real email or storage credentials. The worker is not needed.

Each test creates its own shops, jobs and sign-in, then removes them. Stopping a run midway can leave some behind. Password recovery is limited to 5 requests in 15 minutes, so restart the server if repeated runs hit the limit.

### What it covers

- Sign-in, return to a job link, logout and password recovery by email
- One person with staff and portal access: MFA setup and codes on the staff site, separate sign-out, and losing one kind of access while keeping the other
- Job lists, search, job details and Dibs up to pending approval
- Refused pages and downloads for another shop, and access revoked during a session
- Someone with a portal sign-in accepting an invitation to a second shop, the used link being refused, switching between the two shops, and keeping one after losing the other

The invitation is added straight to the database. Sending one from the staff form, its email and signing up as a new person still need manual review. So do staff invitations, staff password recovery, staff pages and approval, customer accounts, uploads and production steps, drawings and 3D previews, real file contents, Access History and other browsers. Use the walkthrough below. Still try another shop's saved file URLs by hand, because the test jobs have no stored files.

## Before the walkthrough

- Confirm the test database has the current schema, the restricted portal role, its grants and its policies. See [database setup and verification](portal-database.md#before-rollout). A schema push alone leaves the role without the grants needed to load a job.
- Follow [sign-in setup](portal-auth.md) for the shared Supabase project, its email templates, the portal hostname and the test mailbox. Keep public registration disabled. Sign in as the administrator and set up MFA before starting.
- Use separate browser profiles for the administrator, Lee and Sam. Have a phone available for the upload step.
- Prepare two vendors, North Mill and South Mill, and a Customer Account for North Mill. Give each shop a different assigned order with a drawing, CAD model and PO. Publish a third job to the board.
- Use the staff Dev preview to copy each assigned job path and one direct file path per shop. Open them on the portal hostname for the isolation checks. Use only these test records.

## Walkthrough

| Step | Action | Expected result |
| --- | --- | --- |
| 1 | In **Admin Console → Users → Portal users**, invite Lee and Sam to North Mill's Vendor Account. Try the same page with a regular staff login. | Only authorized administrators can manage access. Neither invitation changes a staff record. |
| 2 | Reissue Lee's invitation. Try the old link, then accept the new one and revisit it. Have Sam accept separately. | Only the latest link works, once. Lee and Sam have separate sign-ins. Check that app and proxy request logs contain no invitation tokens. |
| 3 | Invite Lee to North Mill's Customer Account and accept using the same identity. | Lee can switch accounts without a password change. Sam sees only the vendor dashboard. Customer access grants no quoting, ordering or payment permissions. |
| 4 | As Lee, open North Mill's assigned job, view a drawing and model and download the ZIP. Switch accounts and use Back. | Job details belong to the selected vendor. Customer pages display no vendor pay, files or cached job details. |
| 5 | As Sam, open South Mill's saved job and download URLs. Try the staff console on the portal hostname. | No other shop's job data, download, storage link or staff page is returned. |
| 6 | Claim the board job as Sam and approve it as staff. From a phone, upload a setup photo and start production. | The pending job disappears from the board. Approval makes the PO available. Staff can identify the shop and the purpose of the photo. |
| 7 | Open Access History. Change the current CAD revision as staff, then download a fresh ZIP. | Sign-ins and file requests are attributable. The first packet retains the previous revision and the new packet includes the current one. Order history stays focused on business changes. |
| 8 | Start another upload as Lee. In the admin browser revoke only Lee's Vendor membership. Try to finish the upload, change status and download the PO again. | No new vendor operation succeeds after revocation. Lee retains Customer access. Sam keeps working. Staff retain the job and existing documents. |
| 9 | Use password recovery for Lee. Sign in with the new password and retry the old vendor link. | The old password fails, Lee's other sessions end and recovery grants no new membership. The recovery link works once and its token stays out of request logs. |
| 10 | Create a pending vendor invite, suspend the Vendor Account, then retry the invite and Sam's open session. | Both lose access. Staff can see outstanding work and the audit trail. Restoring the account must leave individually revoked memberships revoked. |

## Shared sign-in checks

Use test people only. These cover one person with both kinds of access.

| Step | Action | Expected result |
| --- | --- | --- |
| 1 | Invite a new person as staff. Before they accept, try to sign in as them and try portal recovery for their address. Then accept from the email. | They stay pending until they accept. Afterwards they sign in and must set up MFA before any staff page opens. |
| 2 | Invite that person to North Mill's Vendor Account and accept. | They use their existing password, which stays the same. Staff access is unaffected. |
| 3 | Invite Sam as staff. | The app asks the administrator to confirm. Sam keeps the same password and vendor access, and must set up MFA. |
| 4 | Sign in to the staff site, then the portal, in one browser. Sign out of each in turn. | The other site stays signed in. Signing in to the portal first does not work the same way: the staff code ends that portal session. |
| 5 | Choose **Forgot your password?** on the portal for someone who is active staff. Follow the email. | It leads to the staff page, which asks for their authenticator code. The new password works on both sites, and staff sign-in still needs a code. |
| 6 | Delete Sam's staff access, then invite Sam again. | Sam keeps vendor access throughout. The new invitation needs confirmation and gives the User role. |
| 7 | Rehearse the [lost authenticator steps](portal-auth.md#lost-or-replaced-authenticator) with a test person. | While the person is disabled, the old password, an open session on each site and an unused reset link all stop working. Only then is the authenticator removed. Staff pages stay closed until a new one is set up. |

## Additional checks

- **Two invitation tabs.** In a fresh browser profile, open two different pending invitations. Submit the older tab. Expect a warning that nothing changed. Verify both invitations remain pending under **Admin Console → Users → Invitations**, then reopen the intended link and accept it.
- **Duplicate vendors.** Preview merging two test businesses that both have Vendor Accounts. Confirm that pending Dibs, unanswered reports and unfinished jobs on the Account being archived are flagged. Check that only staff with portal administration rights see membership and invitation counts. Cancel the merge.
- **Phone layout.** Open a new invitation and a password reset on a phone. Check that the on-screen keyboard leaves the controls reachable and that the password manager recognizes the new password fields.

Record the environment, branch, step number and result for each failure. Omit passwords, invitation and recovery links, signed URLs and session cookies from screenshots and notes.

Run the [database and isolation checks](portal-access.md#acceptance-tests-before-a-pilot) before onboarding a real shop. A successful walkthrough alone cannot establish database isolation.
