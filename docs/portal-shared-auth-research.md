# One Supabase Auth project for staff, vendors and customers

> **Historical research note.** Researched 2026-12-30 and approved the same day. It records why one project was chosen. It describes the code **before** the change, at commit `574ca59`, when staff and the portal used separate projects. Statements about current behavior, code line links and unchecked boxes are kept as written and are not up to date. Follow [sign-in setup](portal-auth.md) and [shared portal access](portal-access.md) instead.

## Decision

**Yes, it is possible, and it is reasonable here if the [release gates](#release-gates) are met.** Supabase would only prove who someone is. The app already decides access from its own tables: staff need an active `users` row, and portal users need a live membership.

Do not just point the portal at the staff project. The app refuses that today ([supabase.server.ts](../app/lib/portal/supabase.server.ts#L38-L42)), and removing the check alone would introduce the problems listed below.

The main cost is that one password reset would cover both sites. Require MFA on the staff site to offset it.

**Check the cost first.** A second project does not need a second subscription. Supabase bills [per organization](https://supabase.com/docs/guides/platform/billing-on-supabase#organization-based-billing), and another Micro project in the same paid organization adds [about $10 a month](https://supabase.com/docs/guides/platform/manage-your-usage/compute#pricing). It needs none of the code changes below, and one portal project would serve both vendors and customers. It is the fallback if the staff MFA work is not worth doing now.

If you choose one project, switch before the first real invitation. Memberships store Supabase user IDs ([schema.ts](../app/lib/db/schema.ts#L1757-L1772)), so moving people between projects later means remapping them.

## What Supabase supports

| Topic | Behavior |
| --- | --- |
| Several kinds of user | Every signed-in user gets the same `authenticated` database role ([users](https://supabase.com/docs/guides/auth/users)). Supabase does not separate staff from vendors. The app must. |
| Same email | One email is one identity, with one password and one set of MFA factors. Creating a duplicate returns `email_exists` ([source][admin-create]). |
| Invitations | Turning off signups blocks [public registration][signup]. The admin API can still create users. |
| Sign-out | The default ends [all of a person's sessions](https://supabase.com/docs/guides/auth/signout#sign-out-and-scopes), on both sites. `local` ends only the current one. |
| MFA | TOTP is [free and on by default](https://supabase.com/docs/guides/auth/auth-mfa/totp) in hosted projects. The app must [enforce it](https://supabase.com/docs/guides/auth/auth-mfa#enforce-rules-for-mfa-logins) by checking for `aal2`, so it can apply to staff only. |
| Settings | Site URL, email templates, rate limits, session limits and signup rules are [set per project](https://supabase.com/docs/guides/auth/general-configuration), so both sites would share them. |

## What already works

- **Authorization.** An unknown identity never becomes staff ([staff-gate.ts](../app/lib/authorization/staff-gate.ts#L42-L56)). Portal access is [read on every request](../app/lib/portal/auth.server.ts#L80-L84). Neither check uses user-editable metadata.
- **Vendor and customer overlap.** One identity can hold several memberships. Future customer logins need no new Auth design.
- **Inviting existing staff to the portal.** The app never replaces their password. They sign in with it and accept ([credentials.server.ts](../app/lib/portal/credentials.server.ts#L143-L153)). Only the wording needs to change.
- **Database isolation.** The restricted role depends on the user and Account, not on which project issued the login ([portal-database.md](portal-database.md#how-the-role-is-selected)).

## What breaks or becomes riskier

### Accounts and invitations

1. **Existing portal users cannot be invited as staff.** Supabase [rejects invitations to confirmed users][invite], so [`inviteUser`](../app/lib/users.admin.server.ts#L18-L28) fails before it saves the staff row.
2. **Deleting staff also deletes their portal login.** [`deleteUser`](../app/lib/users.admin.server.ts#L83-L85) removes the shared identity. Their memberships stay tied to an ID that no longer exists.
3. **The sync script could make every vendor staff.** `npm run sync:users -- --create-missing` adds an active staff row for [every Auth user without one](../scripts/sync-auth-users.ts#L106-L122).
4. **A pending staff invitation can be activated by any staff-site sign-in.** [`syncStaffUser`](../app/lib/users.ts#L57-L68) does not check that the invitation was accepted. Someone could set a password through portal recovery and activate it that way.

### Password recovery

5. **Portal recovery would change the staff password.** [`resetPassword`](../app/lib/portal/credentials.server.ts#L213-L231) uses the admin API. For MFA users, Supabase requires `aal2` when [people change their own password][user-update], but the [admin update][admin-update] has no such check. A mailbox alone could therefore reset a staff password. It could not pass an enforced staff MFA check.
6. **Supabase's own recovery endpoint bypasses the app.** Anyone with the project's publishable key can call [`/recover`][recover] for any address, and that key is [not a secret](https://supabase.com/docs/guides/api/api-keys). Hiding a form or blocking staff emails in the portal is not a security control. This is already true for staff today.
7. **Staff recovery is incomplete.** The staff login has no "Forgot password" link. The reset in Settings returns through [`/auth/callback`](../app/routes/auth.callback.tsx#L27-L35), which signs the person in without asking for a new password.

### Sessions

8. **The two sites would sign each other out.** Staff [logout](../app/routes/logout.tsx) and [staff denial](../app/lib/auth.server.ts#L63-L64) use the global default. The portal also ends sessions globally when someone [has no membership](../app/lib/portal/credentials.server.ts#L82-L85). A staff member who tried the portal login by mistake would be signed out everywhere.
9. **Cookies separate the sites, but the tokens would not.** Different hostnames and cookie names stop normal crossover. A person could still copy their own portal token into the staff cookie. Vendors would fail the staff check. Someone with both roles would pass, so the staff site needs its own `aal2` check.
10. **Staff cookies are weaker than portal cookies.** The staff client sets no cookie options, so the installed `@supabase/ssr` 0.6.1 defaults apply: `httpOnly: false` and no `Secure`. This is an existing issue worth fixing now.

### Data API and shared limits

11. **Vendor tokens could reach the staff project's APIs.** This matters most if that project also hosts the application database, which I did not check. Existing Supabase tables usually [grant access to `authenticated`](https://supabase.com/docs/guides/api/securing-your-api#default-privileges), and the newer opt-in default leaves existing tables unchanged. `schema.ts` enables RLS on every table, but the committed migrations enable it on only 15. Orders, customers and users are not among them.
12. **Portal traffic could block staff sign-in.** Password sign-ins and token refreshes share a [limit per IP address](https://supabase.com/docs/guides/auth/rate-limits), and Supabase sees the app server's address for both sites. [IP forwarding](https://supabase.com/docs/guides/auth/rate-limits/ip-forwarding) fixes this but needs the new secret keys. Supabase plans to deprecate the old `anon` and `service_role` keys in [early 2027](https://supabase.com/docs/guides/api/api-keys), so make both changes together.

## Recommended design

- Use one project per environment. Never share one between production and staging.
- Keep both hostnames, both cookies, the `users` table and the membership table as they are. Do not add role claims, Auth hooks or a combined permissions system.
- Treat one email as one person with one password. Someone who wants separate logins needs separate emails.
- Require MFA for all staff. Leave it optional or off for the portal.

| Situation | Behavior |
| --- | --- |
| Portal invitation to existing staff | Sign in with the current password, then accept |
| Portal invitation to staff who never finished setup | Finish the staff invitation first |
| Staff invitation to an existing portal user | An Admin confirms, the app adds the staff row to the same ID, and the person enrolls in MFA. Their password stays the same. |
| Staff access removed | Disable and archive the `users` row. Keep the Auth identity and any memberships. |
| Portal access revoked | End that membership. Staff access is unaffected. |
| Password reset on either site | Changes the one shared password, ends all sessions and restores no access. The email says so. |

Because removed staff keep their identity, a later staff invitation must explicitly reactivate the archived row. Today the insert silently [does nothing on conflict](../app/lib/users.admin.server.ts#L8-L10).

## Release gates

**Code**

- [ ] Use one set of Supabase settings and replace the "different project" check and its tests.
- [ ] Require `aal2` in the shared staff session check, so every staff page, action and download is covered. Read it from the verified token.
- [ ] Add staff MFA enrollment, sign-in and lost-device steps. Enroll all current staff before the first portal invitation, because a session without MFA can add the [first factor][mfa-enroll].
- [ ] Use `local` sign-out everywhere except after a password reset.
- [ ] Handle staff invitations, removal and reactivation as in the table above.
- [ ] Remove `--create-missing`, or limit it to named users.
- [ ] Give staff a working recovery page and set `HttpOnly` and `Secure` on staff cookies.

**Supabase settings, checked in each environment**

- [ ] Public signups, anonymous sign-ins and unused providers are off.
- [ ] The Data API is [off](https://supabase.com/docs/guides/api/securing-your-api#disable-the-data-api). I found no code that uses it.
- [ ] RLS is on for every table, and `anon` and `authenticated` have no unneeded grants. The Data API switch does not cover [Storage policies](https://supabase.com/docs/guides/storage/security/access-control) or [Realtime](https://supabase.com/docs/guides/realtime/postgres-changes), so check those too. A developer adds any database changes to the reviewed migration.
- [ ] New API keys and IP forwarding are in place.
- [ ] The Site URL and email templates make sense to a vendor who triggers Supabase's own recovery email.

**Tests with ordinary accounts, in staging**

- [ ] A vendor token gets nothing from staff pages, REST, GraphQL, Storage or Realtime.
- [ ] All the situations in the table above work, in both orders of invitation.
- [ ] After a portal reset, a staff member still cannot enter the staff site without MFA.
- [ ] Signing out of, or being refused by, one site leaves the other signed in.

## Limits of this research

- I read code and public documentation only. I did not check the hosted projects, the current plan, where the application database runs, or whether any real portal users exist.
- Supabase Auth behavior marked "source" or linked to GitHub comes from the `master` branch on 2026-12-30. The hosted version may differ, so the staging tests are the final check.
- If this is approved, update `portal-auth.md`, `portal-access.md` and `.env.example`, which all require separate projects.

[admin-create]: https://github.com/supabase/auth/blob/95779f4f14e06405c0aeaf825f189ea64b1546cd/internal/api/admin.go#L426-L430
[admin-update]: https://github.com/supabase/auth/blob/95779f4f14e06405c0aeaf825f189ea64b1546cd/internal/api/admin.go#L236-L271
[invite]: https://github.com/supabase/auth/blob/95779f4f14e06405c0aeaf825f189ea64b1546cd/internal/api/invite.go#L67-L70
[mfa-enroll]: https://github.com/supabase/auth/blob/95779f4f14e06405c0aeaf825f189ea64b1546cd/internal/api/mfa.go#L130-L132
[recover]: https://github.com/supabase/auth/blob/95779f4f14e06405c0aeaf825f189ea64b1546cd/internal/api/recover.go#L32-L75
[signup]: https://github.com/supabase/auth/blob/95779f4f14e06405c0aeaf825f189ea64b1546cd/internal/api/signup.go#L120-L122
[user-update]: https://github.com/supabase/auth/blob/95779f4f14e06405c0aeaf825f189ea64b1546cd/internal/api/user.go#L106-L110
