# Shared portal access

The [vendor dashboard](vendor-portal.md) supports two entry points. Dev staff can preview a shop from the staff site. Invited users sign in on the portal hostname. The Customer landing page supports switching accounts and grants no access to purchasing data. Use the [manual review checklist](portal-manual-review.md) with test accounts before a pilot.

## One sign-in, explicit access to each Account

Use one portal hostname and reverse-proxy entry point for customers and vendors. Share sign-in, invitation acceptance, password recovery, the account picker, profile and sign-out. Staff use the same sign-in service, but keep the staff site and its session cookies separate. Enforce the host and permitted routes at the proxy and in the app. Send links to a configured portal URL with allowlisted redirects.

Use the existing [Organization and Account model](adr/0013-organizations-contacts-accounts.md). An Organization can buy from Subtract and manufacture for Subtract. Invite each person to a particular Account. A matching Contact, email alias or company domain grants no access.

For example, Lee and Sam both work at North Mill. Lee handles production and purchasing. Sam only handles production. Lee receives separate Vendor and Customer memberships. Sam receives only the Vendor membership. Revoking Lee's Vendor membership leaves Sam's access, Lee's purchasing access and every order intact.

The same person can also work for Subtract. Staff access and each membership are granted and removed separately, and none of them implies another:

| Role | Granted by | Allows |
| --- | --- | --- |
| Staff (User, Admin or Dev) | A staff invitation and an active staff record | The staff site, with MFA |
| Vendor | An accepted invitation to one Vendor Account | That shop's board, jobs and files |
| Customer | An accepted invitation to one Customer Account | The Customer landing page. No purchasing data yet. |

| Available memberships after sign-in | Landing behavior |
| --- | --- |
| None | Deny portal access and end the portal session. Allow a valid invitation to be accepted through its own restricted flow. |
| One | Open the appropriate vendor or customer home. |
| Several | Show only active memberships, labeled by organization and account type. Recheck the selected account on every request. |

Keep business permissions separate. A vendor can see published board information and its assigned work. A customer can eventually see its own purchases and documents. Never combine those permissions or reuse a staff order response in the portal. Membership alone must never authorize sending quotes, committing purchases or ordering on net terms.

## Admin Console only for access management

In **Admin Console → Users → Portal users**, search for a person or business and select its Vendor or Customer Account. Authorized Admin and Dev staff with console access can invite a new or existing user, revoke a membership, or suspend and restore the Account. Review the recipient and the selected Account before sending. Access changes appear in the Account's history.

**Users → Invitations** lists portal invitations that are pending, expired or canceled across all Accounts, with a link to manage each one. It never shows invitation links. A canceled invitation drops off the list once a newer one replaces it. Staff invitations stay under **Users → Staff** as pending. Old `/admin/portal-access` links redirect to `/admin/users/portal`.

These pages warn when the portal is turned off or its sign-in settings are missing. Fix the [portal settings](portal-auth.md#settings) before sending an invitation.

Later, a member could request access for a colleague. Keep requests pending until an administrator approves the specific Account. Password recovery remains self-service.

- Each invite identifies one Account and recipient, expires after seven days, can be canceled and can be accepted only once. Reissuing invalidates the previous link. Anyone who already has a sign-in, including staff, can accept an invitation to the same verified email without replacing their password. Someone with an unfinished staff invitation must finish that first.
- Provide [self-service password recovery](https://supabase.com/docs/guides/auth/passwords) from the shared login. A successful reset changes the one password used on both sites and ends every session. It cannot reactivate a membership, activate a staff invitation or restore staff privileges. Active staff reset it on the staff site.
- Offer **Revoke access** for one membership and **Suspend portal access** for the entire Account. Suspension blocks pending invitations too. Require an explicit decision to restore access. Preserve the Organization, Contacts, Account, orders, assignments, documents and audit trail. Flag outstanding work for staff instead of silently reassigning it.
- Once revocation commits, deny the next request even from an open browser with an unexpired token. Check live account and membership status on each read, write and file request. Recheck before committing long-running writes. Clear account-specific UI and caches when access changes. End the portal session when all access is gone, without ending the person's staff session. Follow [Supabase session guidance](https://supabase.com/docs/guides/auth/sessions) for invalidating sessions and checking session validity.

## Before combining two vendor Accounts

When two Vendor Accounts become one, the surviving Account receives the orders. Memberships and invitations stay with their original Account. A job may appear without its old shop's PO, inspection evidence or packing slip. Outstanding Dibs and replies can also remain attached to the archived Account.

Before confirming a merge, review open jobs, resolve pending reservations and reply to outstanding reports. For work already in production, confirm that the surviving shop has the right instructions and documents and can finish the job. Keep historic uploads and actions attributed to their original shop. Review and invite each person who needs access to the surviving Account.

## Access controls

1. **Share the sign-in, separate the access.** Staff, vendors and customers use one Supabase project per environment. A sign-in alone opens nothing. The staff site requires an active staff record and MFA, and the portal requires a live membership. Never decide access from an email address, a company domain or user metadata. [Every staff member sets up MFA](portal-auth.md#move-an-environment-to-shared-sign-in) before the portal is turned on. Dibs and order events distinguish external activity from an employee using Dev preview.
2. **Inventory database exposure.** Verify grants, exposed schemas, views, functions, policies and actual runtime roles in a test environment. Check existing staff and order tables too. Vendors and customers get the same `authenticated` database role as staff, even when the UI hides those tables. Close unnecessary [Data API access](https://supabase.com/docs/guides/api/securing-your-api) and disable public registration before issuing invitations.
3. **Enforce account boundaries twice.** Use [row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security) on exposed tables and on new portal tables from creation. Route portal reads and writes through a restricted role subject to those policies. The existing direct Drizzle connection needs explicit, transaction-scoped identity and account context. Derive it from a verified session and live membership. Missing context denies access. Never carry a previous request's account across pooled connections. Keep privileged operations separate.
4. **Limit fields and files.** Return only the fields needed by each role. Even a legitimately shared order can contain staff notes, customer pricing and vendor pay. Check the same authorization on the server before serving CAD, PDFs, preview images, meshes and ZIPs.

### Database rollout checks

The application schema enables RLS on public tables without granting client policies. The server uses Drizzle and switches to a restricted role for vendor operations. Table owners and roles with `BYPASSRLS` can still access rows. Review the [role and grant requirements](portal-database.md#before-rollout) and [sign-in configuration](portal-auth.md) together. A schema test verifies the declarations. It cannot verify deployed settings or tenant isolation.

- Keep the Data API disabled while unused. Check grants for both existing and future tables, including table-wide privileges outside RLS. Review grants separately before changing them. See [Supabase API security](https://supabase.com/docs/guides/api/securing-your-api) and [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html).
- Confirm database roles for the web server and worker. Test staff sign-in, job updates, downloads and background jobs in staging with RLS enabled before production rollout.
- Recheck live table flags, effective grants and policies after deployment. Test with an ordinary authenticated identity, an anonymous client and two separate businesses. Keep direct client access closed. Test the server's restricted portal role independently from administrator connections.

## Current files and access history

Staff resolve customer changes directly, select the current CAD revision, update any affected drawings and notify shops directly. Customer submissions never replace production files automatically. Keep the board packet separate from assigned-shop documents such as purchase orders and shipping details.

If a shop downloaded Rev B on Monday and staff make Rev C current on Tuesday, the next CAD download and newly assembled ZIP use Rev C. There is no separate release step. Retain the original revision reference in Monday's access record. A previously downloaded copy cannot be recalled.

Keep sign-in attempts and portal file activity out of the Order event feed. Use the existing login audit for application sign-ins and [Supabase Auth audit logs](https://supabase.com/docs/guides/auth/audit-logs) for authentication and recovery events. A successful credential check does not prove access to a particular Account. Label Dev simulations separately from external activity.

Record one entry when the server issues an authorized preview, individual download or packet response. Include the person, acting Account, job, time, file IDs and version numbers when available. Exclude automatic thumbnails, internal file reads, tokens, storage paths and file contents. Keep the packet manifest on the same row. A response does not prove the transfer finished or the person opened the file.

Use indexed Postgres tables and bounded pages. At 100 jobs per day and 10 recorded file actions per job, the estimate is 365,000 file rows per year. Measure row counts, index size and query times before introducing partitioning or a separate service. Set a retention policy before deleting any history.

## Acceptance tests before a pilot

| Scenario | Required result |
| --- | --- |
| Two shops, two people at one shop, one person with both account types | Each sees only permitted data. Switching accounts clears prior data. |
| Change a job or file ID, request a ZIP directly, or use the Data API with an ordinary portal token | No other shop's private information, internal records or unauthorized mutations. Public board exceptions are explicit. |
| Revoke a member in another tab while a file uploads | The old session cannot finalize the upload, change status or download again. Other members keep access. |
| Suspend a shop with active jobs | All its users lose access to that Account immediately. Staff retain history, attachments and visibility into unfinished work. |
| Replay an invitation, reset a revoked user's password, or merge or archive an Account | No accidental restoration or transfer of access. |
| Change the current CAD revision after a download | The next CAD download and ZIP use the new revision. The earlier audit record retains the previous version. |
| A regular staff member tries to assign access, or a member tries to invite someone | The server refuses the action. Only an authorized administrator can grant membership. |
| Reuse a pooled connection for another Account or omit identity context | No data from the previous request is visible. |
| Open admin pages on the portal hostname or sign in to admin with a portal-only identity | Access is refused, and no staff record or authenticator is created. Approved staff workflows and Dev preview still work. |
| One person has staff and portal access. Sign out of one site, then remove one kind of access. | The other site stays signed in and keeps working. |
| Sign in to the staff site with only a password, including after a reset | Every page, action and download asks for the authenticator code. |
| Invite existing staff to the portal, and an existing portal user to staff | Each keeps one sign-in and their password. An Admin confirms the staff access, and MFA is required. |
| Reset a password through the portal while a staff invitation is pending | The staff invitation stays pending. |
| Delete a staff member who also has a membership | Staff access ends. The sign-in and membership remain. |

For the first milestone, invite two test users to a single vendor, give one a second test membership, verify sign-in and recovery, then revoke one membership with both users signed in. Run the isolation tests with ordinary user credentials before exposing real job files.
