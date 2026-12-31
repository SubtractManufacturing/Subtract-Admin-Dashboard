# Portal and staff sign-in setup

Vendors and customers sign in at `/portal/login` on their own hostname. Staff sign in at `/login` on the staff hostname. Both use the same Supabase project. This guide covers configuration, rollout, staff MFA and local review. [Shared portal access](portal-access.md) covers who gets access and why.

## Two sites, one sign-in

Each environment has **one Supabase project** for staff, vendors and customers. Never share a project between staging and production. The [research note](portal-shared-auth-research.md) explains the choice.

| | Staff site | Portal |
| --- | --- | --- |
| Hostname | `PUBLIC_APP_URL` | `PORTAL_ORIGIN` |
| Supabase project | `SUPABASE_*` | The same |
| Access requires | An active `users` row and MFA, checked on every request | An active membership, read on every request |
| Session cookie | Its own | Its own |
| `/v/:accountId` | Dev preview only | Signed-in members of that Account |
| `/portal/*` | 404 | Available |
| Everything else | Available to staff | 404 |

One email is one person with one password. Supabase only proves who they are, and each site decides separately whether they may enter. Someone who wants separate sign-ins needs separate email addresses.

- **Signing out** of one site leaves the other signed in.
- **Resetting the password** on either site changes it for both and ends every session. It restores no access.
- **Passing the staff MFA check** makes Supabase end that person's sessions without MFA, including their portal session. Someone who uses both should sign in to the staff site first.

## Settings

| Variable | Value |
| --- | --- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | The environment's Supabase project, for both sites. The service role key is server only. |
| `PORTAL_ORIGIN` | Portal origin without a path, such as `https://portal.example.com`. Leave it unset to disable the portal. HTTPS is required except on `localhost` and `*.localhost`. |
| `PUBLIC_APP_URL` | Staff origin. Required while the portal is enabled. Its hostname must differ from the portal's, because cookies ignore ports. |
| `PORTAL_DEV_MAILBOX_URL` | Local use only. A Mailpit inbox that receives portal email instead of Postmark. The inbox and both sites must be on this computer. So must `SUPABASE_URL`, unless the next setting allows one hosted project. |
| `PORTAL_DEV_SUPABASE_PROJECT_REF` | Local development only. The 20-character ref of the shared development project. Allows the local inbox with that project only when `NODE_ENV` is `development` and `SUPABASE_URL` is exactly `https://<ref>.supabase.co`. Never set it to a staging or production ref. |

Each one also accepts a `_FILE` path for file-based secrets. The file wins. Restart the app after a change.

Remove the old `PORTAL_SUPABASE_*` settings from every deployment and from the checkout's `.env` and `.env.local`. The portal closes if one of them differs from its `SUPABASE_*` counterpart, so a leftover key cannot send people to the wrong project.

### Supabase project

- Turn off new user signups and anonymous sign-ins. Keep the Email provider on, or nobody can sign in. The server creates invited people through the admin API, which works with signups off.
- Keep the Data API disabled. Vendors and customers get the same `authenticated` database role as staff, so it would be a way around the app.
- Set the minimum password length to 12 to match the app.
- Allow authenticator app (TOTP) enrollment and verification.
- Turn off "Require current password when updating". Otherwise invited staff cannot choose a password.
- Set the Site URL to the staff origin without a trailing slash.
- Set the email templates and an email provider as described below.

### Email templates

The app sends portal invitations and portal recovery through Postmark, using the default sender identity under **Admin → Email**. Supabase sends the staff emails from its own templates. Set these under **Authentication → Emails** in each project:

| Template | Link |
| --- | --- |
| Invite user | `<a href="{{ .SiteURL }}/setup-password#type=invite&token={{ .TokenHash }}">Accept invitation</a>` |
| Confirm signup | The same link as **Invite user**. Supabase's public resend endpoint can send this email to someone with an open invitation, and it replaces their invitation token. |
| Reset password | `<a href="{{ .SiteURL }}/setup-password#type=recovery&token={{ .TokenHash }}">Choose a new password</a>` |

- Do not use `{{ .ConfirmationURL }}` in these templates. A mail scanner can use up that link by opening it, and the app cannot tell what kind of email the resulting session came from.
- **Set up custom SMTP.** Supabase's [built-in email service](https://supabase.com/docs/guides/auth/auth-smtp) delivers only to members of the Supabase project's team, and sends 2 emails an hour. Turn off link tracking in the provider you choose.
- Supabase's public recovery endpoint can send **Reset password** to a vendor or customer. Add a line telling portal users to choose **Forgot your password?** on the portal instead.
- After any change, send yourself a test invitation and reset, and check that each link opens `/setup-password` on the right hostname.

**Changing a staff email is not supported.** Settings shows the address as read-only. No template is needed for it. Someone who needs a different address has to be invited at that address as a new person, and their old staff access removed.

## Staff accounts

### MFA

Staff need an authenticator app. After the password, `/mfa` asks for a code, or walks through setup the first time. Every staff page, download and action requires it. The portal does not ask for a code at sign-in. [Staff two-step verification](staff-mfa.md) describes the check itself.

**Until someone sets up an authenticator, their password alone is enough to add one.** Whoever does it first controls the staff login. So have each person set it up as soon as they get access, and confirm with them in person or by phone that they were the one who did. If they were not, or cannot say, follow [the lost authenticator steps](#lost-or-replaced-authenticator).

### Invitations, removal and roles

Admin and Dev staff manage these under **Admin Console → Users → Staff**.

| Situation | What happens |
| --- | --- |
| Invite someone new | They open the emailed link, choose **Accept invitation** and set a password. Then they sign in and set up MFA. Only a verified invitation activates them. Signing in or resetting a password does not. |
| Invite someone who already has a portal sign-in | The app asks the Admin to confirm. Access starts right away with their current password, and no invitation is sent. Speak to the person first, then have them set up MFA. |
| Delete staff | Staff access ends and the staff record is archived. Their sign-in and any portal memberships stay. |
| Invite removed staff again | The app asks the Admin to confirm. They return with the User role, whatever they had before. |
| Forgotten staff password | `/forgot-password` emails a link. Anyone with an authenticator also needs a code. Then they sign in normally. |
| Forgotten portal password | **Forgot your password?** on the portal. Active staff get a link to the staff page instead. Former staff who still have an authenticator need a code from it. |

Never delete someone in the Supabase dashboard to remove their access. That also breaks their portal memberships and separates them from their history.

**First Admin on a new install.** Create one confirmed user in Supabase Auth, then name that person. This is refused once an active Admin or Dev exists.

```
npm run sync:users -- --bootstrap-staff person@example.com --role Admin
```

`npm run sync:users` without options only refreshes the name and email of existing staff. The old `--create-missing` option is gone because it would have made every vendor and customer staff.

### Lost or replaced authenticator

This needs an operator with access to the environment's Supabase project and app server. The app has no reset for it, and there are no backup codes. Keep at least two people with that access.

**Keep to this order.** Once the authenticator is gone, whoever signs in first can add their own. The old password, open sessions and unused links must all stop working before that.

1. **Confirm who is asking.** Call a number you already have, or meet in person. An email or chat message is not enough. Also confirm that they alone control their mailbox, because the new password is set from an emailed link. If they may not, fix the mailbox first.
2. **Close staff access.** Another Admin or Dev chooses **Disable User** on their staff page. Note the user ID at the end of that page's address.
3. **Replace the old password with a random one that nobody sees.** The [admin API](https://supabase.com/docs/reference/javascript/auth-admin-updateuserbyid) does this. It should also end all of the person's sessions, portal included, and cancel unused emailed links. On the app server:

   ```sh
   docker compose exec -e TARGET_USER_ID=<user ID> serp-ui node --input-type=module -e '
   import { randomBytes } from "node:crypto";
   import { createClient } from "@supabase/supabase-js";
   const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TARGET_USER_ID } = process.env;
   const { auth } = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
   const password = randomBytes(32).toString("base64url") + "aA1!";
   const { data, error } = await auth.admin.updateUserById(TARGET_USER_ID, { password });
   if (error) { console.error("Not changed:", error.code ?? error.message); process.exit(1); }
   console.log("Old password replaced for", data.user.email);'
   ```

   Check that it names the right person. Never choose, print or send a temporary password. A recovery email from the Supabase dashboard is not a substitute, because the old password keeps working until someone uses the link.
4. **Check that every session is gone, while they are still disabled.** In the project's SQL editor, this read-only query must return no rows:

   ```sql
   select id, created_at, aal from auth.sessions where user_id = '<user ID>';
   ```

   If it returns any, stop. Leave the person disabled and the authenticator in place until you know why.
5. **Remove only their authenticator factor** in Supabase. Do not delete the user. Do not rely on this step to end sessions: Supabase's references [disagree](https://supabase.com/docs/reference/javascript/auth-admin-deletefactor) on [whether it does](https://supabase.com/docs/reference/swift/v3/auth-admin-mfa-deletefactor).
6. **Run the query from step 4 again.** If it still returns no rows, choose **Re-enable User**.
7. **Finish while you are still in contact.** They choose a new password at `/forgot-password`, sign in and set up the new authenticator. Confirm that they did it themselves and can open a staff page. If they cannot finish now, disable them again.
8. Look for sign-ins they do not recognize under **Access History → Sign-ins**. Record who asked, who checked and when.

An access token can outlive its session until it expires. Both sites ask Supabase about the session on every request, so they refuse it. The Data API would not, which is another reason to keep it disabled.

**If no other Admin or Dev can disable them,** leave out step 2 and the re-enabling in step 6. The old password already fails after step 3. Do not skip or reorder anything else.

**Former staff** keep their authenticator, and portal recovery asks for its code. Confirm that they are not listed under **Users → Staff**, then follow the same steps without disabling or re-enabling anyone. Do not invite them back as staff to fix this. In step 7 they use **Forgot your password?** on the portal, which needs an active membership or an open invitation. They do not need a new authenticator for the portal.

## Move an environment to shared sign-in

Finish staging before production. Do this before inviting any real vendor or customer.

1. **Prepare.** Disable or remove staff who no longer need access. Apply the project settings above, except the Site URL and templates. Set up custom SMTP.
2. **Pick a quiet time outside working hours.** From the moment the release starts, everyone who is signed in is sent to `/mfa` on their next click or save. **Whatever they were saving is lost.** Tell staff the time in advance, ask them to save and close the app before it, and to have an authenticator app ready.
3. **Check HTTPS.** Plain HTTP must redirect to HTTPS on both hostnames. The production build marks staff session cookies `Secure`, so sign-in does not work over plain HTTP, such as an old bookmark or a direct server address.
4. **Deploy with the portal off.** Leave `PORTAL_ORIGIN` unset and remove `PORTAL_SUPABASE_*`. Back up the database first, because starting the release applies its reviewed migration. Then `npm run db:verify-permissions` must [report no problems](portal-database.md#check-the-permissions).
5. **Set the Site URL and email templates** as soon as the release is running. Do not send staff invitations between the two. Links from earlier staff invitations stop working and lead to a page that explains how to get a new one, so invite those people again. If the app says they already have a sign-in, confirm it with them. They can set a password at `/forgot-password`.

   **Staging only:** the templates in [`supabase-auth/staging.json`](supabase-auth/staging.json) are being activated before the release. Until it is deployed, SMTP stays paused on the Postmark server **Subtract Staging** (18019915), so Supabase cannot send links that the old app does not handle. The HTTP API that the app uses for its own email is a separate setting. Never apply this file to production.

   Once the new app is healthy and `/setup-password` handles links with the token after the `#`:
   1. Check the Site URL, the 1 hour email link expiry, and all three subjects and templates in the staging Supabase project.
   2. **Re-enable SMTP** on that Postmark server.
   3. Send a staff invitation and a password reset to an authorized staging test address, and complete both. Do not continue the rollout until they work.
6. **Enroll everyone.** Have every active staff member sign in and set up MFA, a few at a time because they [share Supabase's limits](#client-addresses-and-rate-limits). Confirm each one with them directly. Compare the staff list with this read-only query. **Do not turn the portal on until all of them are done.**

   ```sql
   select user_id, created_at from auth.mfa_factors where status = 'verified' order by created_at;
   ```

7. **Clear out old portal access.** See [IDs from the old project](#ids-from-the-old-project).
8. **Turn the portal on.** Set up the [reverse proxy](#reverse-proxy) and `PORTAL_ORIGIN`, then restart the app. [Check the client address](#client-addresses-and-rate-limits). Check that staff sign-in still works, `/portal/login` loads on the portal hostname and `/login` there returns 404.
9. Finish the [manual review](portal-manual-review.md) and [acceptance tests](portal-access.md#acceptance-tests-before-a-pilot) before the first real invitation.

To turn the portal off again, unset `PORTAL_ORIGIN` and restart. Keep the current release. Older ones do not require staff MFA, and in a shared project that leaves staff access protected by a password alone.

### IDs from the old project

A membership stores the person's Supabase user ID. An ID from the old portal project, or from local testing, does not exist in the shared project. The same email address gets a different ID there, so an old membership gives no access. It still counts as active, though, and blocks a new invitation to that Account.

For each one, **revoke the old membership, then send a new invitation**. The person creates a sign-in, or uses the one they already have in the shared project. Never edit the stored IDs or copy users between projects. Old history keeps the old ID, which is correct.

Staff records use the same kind of ID. A database paired with a different Supabase project locks out its staff.

## Reverse proxy

Route both hostnames to the same app. The app enforces the split itself, including on file downloads, actions and data requests. Repeat it at the proxy so a mistake in one place is not enough.

On the portal hostname, allow only these paths and return 404 for the rest:

- `/`
- `/portal` and `/portal/*`
- `/v/*`
- `/assets/*` and the icon files in `public/`

On the staff hostname, return 404 for `/portal` and `/portal/*`.

The proxy must also:

- Preserve the original `Host` header. Form posts are refused without it.
- **Discard any `X-Forwarded-For` the client sent** and set the real client address. See [below](#client-addresses-and-rate-limits).
- Be the only way to reach the app.
- Terminate HTTPS and redirect plain HTTP.
- Never log request bodies or cookies.

### Client addresses and rate limits

**Forwarded headers are only as trustworthy as the proxy that sets them.** The app does not check them. Portal sign-in and password recovery use the last entry in `X-Forwarded-For`. Staff sign-in, MFA and staff admin pages use the first. If the proxy only adds to what the client sent, a client can choose that first entry, avoid the staff sign-in limit and put a false address in the sign-in records.

Traefik drops these headers from untrusted clients [by default](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/). Keep `forwardedHeaders.insecure` off, and leave `trustedIPs` empty while Traefik faces the internet directly. Do not put another proxy or CDN in front, including Cloudflare's proxied mode, until the app's address handling has been updated and tested for it.

Check each environment before rollout and after any proxy change. From an outside network, send a false address with a made-up email. The second command works only while the portal is on:

```sh
curl -s -o /dev/null -H "X-Forwarded-For: 203.0.113.9" --data "email=ip-check@example.test&password=wrong" https://<staff host>/login
curl -s -o /dev/null -H "X-Forwarded-For: 203.0.113.9" -H "Origin: https://<portal host>" --data "email=ip-check@example.test&password=wrong" https://<portal host>/portal/login
```

Then read the recorded addresses from the app database. Access History lists the attempts but does not show them.

```sql
select source, ip_address, created_at from login_audit_logs
where email = 'ip-check@example.test' order by created_at desc limit 5;
```

Each attempt must show your own public address. If you see `203.0.113.9` or the proxy's address, turn the portal off or keep it off until the proxy is fixed.

**Supabase's own limits are shared by everyone.** It counts [most requests per IP address](https://supabase.com/docs/guides/auth/rate-limits), and the app calls it from the server. Staff, vendors and customers therefore use up one allowance. The documented defaults are:

| Requests | Default per address |
| --- | --- |
| Password sign-ins and session refreshes, together | 150 in 5 minutes |
| Checking emailed links | 30 in 5 minutes |
| MFA challenges and codes | 15 a minute. Cannot be changed. |

Failed sign-ins count, so many bad portal sign-ins could also block staff. The app's [own limits](../app/lib/rate-limiter.ts) make that harder, but they are kept in memory and reset on restart. The portal allows 100 sign-in attempts from one address in 15 minutes, **counting successful ones**, then blocks that address for 15 minutes. Everyone at a shop who shares an internet connection shares that allowance. Access History shows these attempts only as **Failed**. The reason is in `login_audit_logs.failure_reason`: `rate_limited` means the app's own limit, and `auth_unavailable` means Supabase refused or could not be reached. If normal use reaches Supabase's limits, raise the adjustable ones under **Authentication → Rate Limits**.

**The app does not forward client addresses to Supabase.** Supabase [supports it](https://supabase.com/docs/guides/auth/rate-limits/ip-forwarding) through `Sb-Forwarded-For`, but only with a secret API key and the project setting turned on. Publishable keys and the older `anon` and `service_role` keys do not work for this. Turning the setting on by itself changes nothing here. Adding it later needs a code change, and must send only the address that the trusted proxy set. Never copy a client's header into it.

## Emailed links

Invitation and recovery links carry their token after a `#`, for example `/portal/invite#token=…`. Browsers do not send that part, so tokens stay out of the app's request log, proxy logs and referrers. The page posts the token in the request body. An opened invitation is then kept in an HttpOnly cookie for one hour, which lets the person sign in or out before accepting. The page needs JavaScript.

Tabs in one browser share that cookie, so the most recently opened invitation wins. Each form names the invitation it displays. If another tab has since opened a different one, the server refuses the form before reading the session or changing anything, and the page shows the current invitation.

Do not turn on link tracking for these emails. A tracking service would record the whole link. The app already disables Postmark's.

## Local review without real email

There are two setups. Never mix them: sign-ins and the database must come from the same one, or user IDs will not match.

| | Everyday development | All-local testing |
| --- | --- | --- |
| Use it for | Working on the app with `npm run dev` | Browser tests, and any review that creates or deletes test data |
| Supabase and database | The shared hosted **Testing1** project | A local Auth service and a dedicated database on `localhost` |
| Settings come from | `.env` and `.env.local` in the checkout | The PowerShell window only, set by [the block below](#existing-windows-setup) |
| Portal email | Mailpit on this computer | Mailpit on this computer |

### Everyday development on Testing1

1. In the ignored `.env`, set `SUPABASE_*`, `DATABASE_URL` and `DATABASE_DIRECT_URL` to Testing1. Leave `NODE_ENV=development`.
2. In the ignored `.env.local`, set only these, with the Testing1 project ref:

   ```
   PUBLIC_APP_URL=http://localhost:5173
   PORTAL_ORIGIN=http://portal.localhost:5173
   PORTAL_DEV_MAILBOX_URL=http://127.0.0.1:55324
   PORTAL_DEV_SUPABASE_PROJECT_REF=<20-character dev project ref>
   ```

3. Delete any `PORTAL_SUPABASE_*` lines from both files. They close the portal.
4. Start Mailpit. On Windows it is part of the [Docker stack below](#existing-windows-setup). The stack's Auth service is not used here.
5. Check that `.env` names Testing1, because `npm run dev` pushes the schema to that database. Then start the app. If the portal stays closed, see [development databases](portal-database.md#development-databases).

**Testing1 is shared, and its changes are real.** Invitations, password resets and MFA changes affect the same people and records for everyone who uses it. Use made-up addresses for portal tests.

**Only portal email goes to Mailpit.** Supabase still sends staff invitations and staff password resets to the real address, and other app email still uses the Postmark token in `.env`. Anyone who can open the inbox can use its links, so keep it restricted to this computer.

Memberships created with the old local sign-ins do not work on Testing1. See [IDs from the old project](#ids-from-the-old-project).

### All-local testing

Use one local Supabase Auth service for **both** sites, with a dedicated database on `localhost`. Never point the browser tests at Testing1 or any other hosted project. They create and delete sign-ins and rows, and refuse addresses that are not on this computer.

#### Existing Windows setup

If `%LOCALAPPDATA%\Subtract\portal-auth\compose.yaml` is present, use the Docker Compose stack described in the README beside it. Start Docker Desktop. The stack normally starts with it. The Auth gateway listens on `127.0.0.1:55321` and Mailpit listens on `127.0.0.1:55324`. Both ports are restricted to this computer. Sign-ins persist across restarts. Restarting Mailpit clears test messages.

The stack was built for the portal alone. Its Site URL is the portal and it uses Supabase's default email templates, so staff invitations and `/forgot-password` need the [settings above](#supabase-project) added to it first. Portal email works without them.

The stack keeps its address and keys in `%LOCALAPPDATA%\Subtract\portal-auth\app-env\.env.local`, outside the checkout. Do not copy that file into the checkout or load it with `--env-file`, because it still uses the old `PORTAL_SUPABASE_*` names. The block below reads it and sets the current names in this PowerShell window only. It stops if any address is not on this computer.

```powershell
& {
  $ErrorActionPreference = "Stop"
  Remove-Item env:*SUPABASE_*, env:*DATABASE_*
  $saved = @{}
  foreach ($line in Get-Content "$env:LOCALAPPDATA\Subtract\portal-auth\app-env\.env.local") {
    if ($line -match '^\s*(?:PORTAL_(?=SUPABASE_))?(SUPABASE_\w+|PORTAL_ORIGIN|PORTAL_DEV_MAILBOX_URL)\s*=\s*(.+?)\s*$') { $saved[$Matches[1]] = $Matches[2].Trim("'", '"') }
  }
  $names = "SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "PORTAL_ORIGIN", "PORTAL_DEV_MAILBOX_URL"
  foreach ($name in $names) { if (-not $saved[$name]) { throw "Stop: $name is missing from the saved local settings." } }
  $database = Read-Host "Dedicated localhost test database URL"
  foreach ($url in $saved.SUPABASE_URL, $saved.PORTAL_ORIGIN, $saved.PORTAL_DEV_MAILBOX_URL, $database) {
    if (([uri]$url).Host -notmatch '^(([\w-]+\.)*localhost|127\.0\.0\.1)$') { throw "Stop: every address must be on this computer." }
  }
  foreach ($name in $names) { Set-Item "env:$name" $saved[$name] }
  foreach ($name in "DATABASE_URL", "DATABASE_DIRECT_URL", "PORTAL_E2E_DATABASE_URL") { Set-Item "env:$name" $database }
  $env:PUBLIC_APP_URL = "http://localhost:5173"
  "Ready: local sign-in service and local database."
}
```

Continue only if it prints **Ready**. In the same window, start the app as shown in [the manual review](portal-manual-review.md#run-it). That command reads neither `.env` nor `.env.local`, so no Testing1 settings or real email and storage credentials are loaded. Repeat the block in every new window, and do not use that window for `npm run dev`. Skip the CLI setup below.

#### Separate CLI setup on a new computer

Use Docker and the Supabase CLI only if you can restrict the published ports to loopback. Confirm the actual port bindings before using test links. Anyone with access to the inbox can open them.

1. In a new folder outside this repository, run `supabase init`. In its `supabase/config.toml`:
   - Set a distinct `project_id`, such as `subtract-local-auth`.
   - Change every port that this repository's local stack or another project uses. For this example use `55321` for the API and change the email testing web interface port from `54324` to `55324`.
   - Set `enable_signup = false` and `site_url = "http://localhost:5173"` under `[auth]`. Leave the email provider enabled under `[auth.email]`. Supabase CLI 3.2 uses `enabled = true` for this setting.
   - Set `enroll_enabled = true` and `verify_enabled = true` under `[auth.mfa.totp]`.
   - Add the three [email templates](#email-templates).
2. In that separate folder, run `supabase start`, then `supabase status -o env` for the local URL and keys.
3. Save these outside the checkout, in `%LOCALAPPDATA%\Subtract\portal-auth\app-env\.env.local`, where the PowerShell block above looks for them:

   ```
   PORTAL_ORIGIN=http://portal.localhost:5173
   PORTAL_DEV_MAILBOX_URL=http://127.0.0.1:55324
   SUPABASE_URL=http://127.0.0.1:55321
   SUPABASE_ANON_KEY=<local anon key>
   SUPABASE_SERVICE_ROLE_KEY=<local service role key>
   ```

4. Have a developer prepare the test database. Vendor pages need the restricted role, its grants and its policy rules, and a schema push adds neither the grants nor the rules. See [development databases](portal-database.md#development-databases).
5. Run the PowerShell block above, then start the app as shown in [the manual review](portal-manual-review.md#run-it).

### Try it

Open the staff site at `http://localhost:5173`, the portal at `http://portal.localhost:5173/portal/login` and the inbox at `http://127.0.0.1:55324`. Chrome, Edge and Firefox resolve `*.localhost` without a hosts file entry.

**First staff member, all-local testing only:** create a confirmed user with a password in the local Auth service. In the window where you ran the block, make them the first Admin with the [bootstrap command](#invitations-removal-and-roles). Then sign in and set up MFA.

With `PORTAL_DEV_MAILBOX_URL` set, portal email goes only to the local inbox. Other app email is unaffected and still uses the configured Postmark token, if there is one.

**Invitation:** in **Admin Console → Users → Portal users**, open an Account and invite any address, such as `lee@example.test`. Open `http://127.0.0.1:55324` and follow the link. A new person chooses a name and password. Someone who already has a sign-in, including staff, uses it to accept, and their password stays the same. Someone with an unfinished staff invitation must finish that first.

**Recovery:** choose **Forgot your password?** on the portal and follow the link from the same inbox. The link works once. A reset ends every existing session for that person, on both sites, and does not sign them in. The page gives the same answer for every address. An empty inbox means the address has no active membership or open invitation, or has hit the limit of 5 requests in 15 minutes.

Then follow the [manual walkthrough](portal-manual-review.md).

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| Users shows "Portal invitations are unavailable" | Open **Technical details** in the warning. Correct the settings or database permissions it names, then restart the app. The warning does not check email delivery or contact Supabase. |
| The warning says portal email is not configured | `PORTAL_DEV_MAILBOX_URL` is set, but its [conditions](#settings) are not met. In everyday development, check that `PORTAL_DEV_SUPABASE_PROJECT_REF` matches `SUPABASE_URL`. In a deployment, remove both `PORTAL_DEV_*` settings. |
| Every portal page is 404 | `PORTAL_ORIGIN` is unset, invalid or shares the staff hostname, `PUBLIC_APP_URL` is missing or invalid, or the proxy changes `Host` |
| The portal is closed and invitations are blocked | A `SUPABASE_*` value is missing, or an old `PORTAL_SUPABASE_*` value differs from it. Remove the old settings, including from `.env.local`. |
| Portal pages say temporarily unavailable | The maintenance gate is closed or Supabase Auth cannot be reached |
| Submitting a form returns 403 or 500 | The proxy changes `Host`, or the page was opened on a different origin than `PORTAL_ORIGIN` |
| Correct password, no portal access | The person has no active membership. After a new invitation, they must open the link in that email again and accept, including after a password reset. |
| "Already has access" when inviting someone who cannot get in | Their membership holds an [ID from the old project](#ids-from-the-old-project). Revoke it and invite them again. |
| An invited staff member stays pending | The staff [email templates](#email-templates) or Site URL are wrong, or the link came from before the change |
| Staff invitations or resets never arrive | The project still uses Supabase's built-in email service, or has reached its hourly email limit. See [email templates](#email-templates). |
| Staff and portal sign-in both say temporarily unavailable at busy times | The [shared Supabase limit](#client-addresses-and-rate-limits) was reached |
| Staff are signed out of the portal after entering a code | Expected. Sign in to the staff site first. |

Sign-in attempts appear under **Admin Console → Access History → Sign-ins**. Filter by **Portal** to separate them from staff.
