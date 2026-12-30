# Portal sign-in setup

Vendors and customers sign in at `/portal/login` on their own hostname. This guide covers configuration and local review. [Shared portal access](portal-access.md) covers who gets access and why.

## Two sites, two identity providers

| | Staff site | Portal |
| --- | --- | --- |
| Hostname | `PUBLIC_APP_URL` | `PORTAL_ORIGIN` |
| Supabase project | `SUPABASE_*` | `PORTAL_SUPABASE_*` |
| Access requires | An active `users` row | An active membership, read on every request |
| `/v/:accountId` | Dev preview only | Signed-in members of that Account |
| `/portal/*` | 404 | Available |
| Everything else | Available to staff | 404 |

The portal uses a **separate Supabase project**, so portal recovery cannot change a staff password. Someone who needs both sites has two sign-ins, even with the same email. The app refuses to run the portal against the staff project.

## Settings

| Variable | Value |
| --- | --- |
| `PORTAL_ORIGIN` | Portal origin without a path, such as `https://portal.example.com`. Leave it unset to disable the portal. HTTPS is required except on `localhost` and `*.localhost`. |
| `PUBLIC_APP_URL` | Staff origin. Required while the portal is enabled. Its hostname must differ from the portal's, because cookies ignore ports. |
| `PORTAL_SUPABASE_URL` | URL of the portal's Supabase project |
| `PORTAL_SUPABASE_ANON_KEY` | Anon key of that project |
| `PORTAL_SUPABASE_SERVICE_ROLE_KEY` | Service role key of that project. Server only. |
| `PORTAL_DEV_MAILBOX_URL` | Local review only. A Mailpit inbox that receives portal email instead of Postmark. |

Each one also accepts a `_FILE` path for file-based secrets. Restart the app after a change.

In the portal's Supabase project:

- Turn off new user signups. Keep the Email provider on, or nobody can sign in. The server creates each invited user through the admin API, which works with signups off.
- Keep the Data API disabled. The project holds sign-ins only. All portal data stays in the app database.
- Set the minimum password length to 12 to match the app.
- No redirect URLs or email templates are needed. The app sends its own invitation and recovery email through Postmark, using the default sender identity under **Admin → Email**.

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
- Append the real client address to `X-Forwarded-For`, or replace the header. Sign-in limits and Access History use the **last** entry. Earlier entries come from the client and are ignored.
- Be the only way to reach the app.
- Terminate HTTPS and redirect plain HTTP.
- Never log request bodies or cookies.

## Emailed links

Invitation and recovery links carry their token after a `#`, for example `/portal/invite#token=…`. Browsers do not send that part, so tokens stay out of the app's request log, proxy logs and referrers. The page posts the token in the request body. An opened invitation is then kept in an HttpOnly cookie for one hour, which lets the person sign in or out before accepting. The page needs JavaScript.

Tabs in one browser share that cookie, so the most recently opened invitation wins. Each form names the invitation it displays. If another tab has since opened a different one, the server refuses the form before reading the session or changing anything, and the page shows the current invitation.

Do not turn on link tracking for these emails. A tracking service would record the whole link. The app already disables Postmark's.

## Local review without real email

### Existing Windows setup

If `%LOCALAPPDATA%\Subtract\portal-auth\compose.yaml` is present, use the Docker Compose stack described in the README beside it. Start Docker Desktop. The stack normally starts with it. The Auth gateway listens on `127.0.0.1:55321` and Mailpit listens on `127.0.0.1:55324`. Both ports are restricted to this computer. The portal sign-ins persist across restarts. Restarting Mailpit clears test messages.

The web app reads the five portal settings from the checkout's ignored `.env.local`. A private copy is under `app-env` beside the Compose file. Keep the staff settings in `.env` intact. Open [Portal users](http://localhost:5173/admin/users/portal), [the inbox](http://127.0.0.1:55324) and [portal sign-in](http://portal.localhost:5173/portal/login). Skip the CLI setup below.

Only authentication and portal email are local to this stack. The web app still reads and writes orders and memberships on its configured application database. Check the database target and the [required portal grants](portal-database.md#before-rollout) before testing.

### Separate CLI setup on a new computer

Use Docker and the Supabase CLI only if you can restrict the published ports to loopback. Confirm the actual port bindings before using test links. Anyone with access to the inbox can open them.

1. In a new folder outside this repository, run `supabase init`. In its `supabase/config.toml`:
   - Set a distinct `project_id`, such as `subtract-portal-auth`.
   - Change every port that this repository's local stack or another project uses. For this example use `55321` for the API and change the email testing web interface port from `54324` to `55324`.
   - Set `enable_signup = false` under `[auth]`. Leave the email provider enabled under `[auth.email]`. Supabase CLI 3.2 uses `enabled = true` for this setting.
2. In that separate folder, run `supabase start`, then `supabase status -o env` for the local URL and keys. Use the API URL and keys only for the portal authentication settings. Keep the application database and staff credentials separate.
3. Set these for the app, along with the three `PORTAL_SUPABASE_*` values:

   ```
   PUBLIC_APP_URL=http://localhost:5173
   PORTAL_ORIGIN=http://portal.localhost:5173
   PORTAL_DEV_MAILBOX_URL=http://127.0.0.1:55324
   ```

4. Check the database target, then start the app. `npm run dev` pushes the schema to whichever database is configured. Use a test database. Vendor pages also need the restricted role, its grants and its policy rules. The push does not add the grants or rules. See [development databases](portal-database.md#development-databases).
5. Open the staff site at `http://localhost:5173` and the portal at `http://portal.localhost:5173`. Chrome, Edge and Firefox resolve `*.localhost` without a hosts file entry.

With `PORTAL_DEV_MAILBOX_URL` set, portal email goes only to the local inbox. The app refuses the setting unless both the inbox and the portal are on this computer. Other app email is unaffected and still uses the configured Postmark token.

**Invitation:** in **Admin Console → Users → Portal users**, open an Account and invite any address, such as `lee@example.test`. Open `http://127.0.0.1:55324` and follow the link. A new person chooses a name and password. Someone who already has a portal sign-in uses it to accept, and their password stays the same.

**Recovery:** choose **Forgot your password?** on the portal and follow the link from the same inbox. The link works once. A reset ends every existing session for that person and does not sign them in. The page gives the same answer for unknown addresses, so an empty inbox means the address has no portal sign-in or has hit the limit of 5 requests in 15 minutes.

Then follow the [manual walkthrough](portal-manual-review.md).

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| Users shows "Finish portal setup before inviting anyone" | The named settings are missing or invalid. Correct them and restart the app. The warning does not check email delivery or contact Supabase. |
| Every portal page is 404 | `PORTAL_ORIGIN` is unset, invalid or shares the staff hostname, `PUBLIC_APP_URL` is missing or invalid, or the proxy changes `Host` |
| Portal pages return a server error | A `PORTAL_SUPABASE_*` value is missing or belongs to the staff project |
| Portal pages say temporarily unavailable | The maintenance gate is closed or Supabase Auth cannot be reached |
| Submitting a form returns 403 or 500 | The proxy changes `Host`, or the page was opened on a different origin than `PORTAL_ORIGIN` |
| Correct password, no access | The person has no active membership. After a new invitation, they must open the link in that email again and accept, including after a password reset. |

Sign-in attempts appear under **Admin Console → Access History → Sign-ins**. Filter by **Portal** to separate them from staff.
