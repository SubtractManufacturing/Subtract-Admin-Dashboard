import {
  json,
  redirect,
  redirectDocument,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import {
  Form,
  useActionData,
  useLoaderData,
  useLocation,
  useNavigation,
  useSubmit,
} from "@remix-run/react";
import { useEffect, useState } from "react";
import {
  ErrorText,
  Field,
  LinkUnread,
  PortalPage,
  Submit,
  TextLink,
} from "~/components/portal/PortalPage";
import { normalizeEmail } from "~/lib/email-normalize";
import { PASSWORD_MIN_LENGTH } from "~/lib/password-policy";
import { accountHome, portalSession } from "~/lib/portal/auth.server";
import {
  acceptInvite,
  createInvitedUser,
  INVITE_UNUSABLE,
  passwordProblem,
  STAFF_SETUP_FIRST,
} from "~/lib/portal/credentials.server";
import { getPortalInvite } from "~/lib/portal/memberships.server";
import { requirePortalPost } from "~/lib/portal/readiness.server";
import { findStaffSignIn } from "~/lib/portal/staff.server";
import {
  inviteFingerprint,
  readInviteToken,
  setInviteToken,
} from "~/lib/portal/supabase.server";

export const meta = () => [{ title: "Invitation · Subtract portal" }];

const STALE =
  "This page was out of date, so nothing was changed. Check the invitation shown now. To use a different one, open the link in its email again.";

// The emailed link holds the token in its fragment. The page posts it once and
// the server keeps it in an HttpOnly cookie, so it never appears in a URL that
// reaches a log. Opening the link changes nothing: mail scanners open links too.
export async function loader({ request }: LoaderFunctionArgs) {
  const { user, headers } = await portalSession(request);
  const token = readInviteToken(request);
  const invite = token ? await getPortalInvite(token) : null;
  const staff = invite && (await findStaffSignIn({ email: invite.email }));
  return json(
    {
      blocked: staff?.state === "unfinished" ? STAFF_SETUP_FIRST : null,
      invite: invite && {
        name: invite.name,
        type: invite.type,
        email: invite.email,
        fingerprint: inviteFingerprint(token),
      },
      unusable: token && !invite ? INVITE_UNUSABLE : null,
      signedInAs: user?.email ?? null,
      matches:
        !!user && !!invite && normalizeEmail(user.email) === normalizeEmail(invite.email),
    },
    { headers },
  );
}

export async function action({ request }: ActionFunctionArgs) {
  await requirePortalPost(request);
  const form = await request.formData();
  const intent = form.get("intent");
  const token = readInviteToken(request);
  // Another tab may have opened a different invitation since this page loaded.
  // Only act on the one the person saw, and check before touching any account.
  if (
    intent !== "open" &&
    (!token || form.get("invitation") !== inviteFingerprint(token))
  )
    return json(
      { error: STALE, existing: false },
      { status: 409, headers: { "Cache-Control": "private, no-store" } },
    );

  const session = await portalSession(request);
  const { headers, user } = session;
  if (intent === "open") {
    setInviteToken(headers, String(form.get("token") ?? "").slice(0, 200) || null);
    return redirect("/portal/invite", { status: 303, headers });
  }

  const fail = (error: string, existing = false) =>
    json({ error, existing }, { status: 400, headers });
  if (intent === "accept") {
    if (!user) return redirect("/portal/login?next=/portal/invite", { headers });
    const result = await acceptInvite(token, { userId: user.id, email: user.email });
    if ("error" in result) return fail(result.error);
    setInviteToken(headers, null);
    return redirectDocument(accountHome(result.membership), { headers });
  }

  if (user) return fail("Sign out before setting up a new sign-in.");
  const name = String(form.get("name") ?? "").trim().slice(0, 100);
  if (!name) return fail("Enter your name.");
  const password = String(form.get("password") ?? "");
  const problem = await passwordProblem(password, String(form.get("confirmation") ?? ""));
  if (problem) return fail(problem);

  const result = await createInvitedUser(request, session, token, { name, password });
  if ("error" in result) return fail(result.error, result.existing);
  setInviteToken(headers, null);
  return redirectDocument(accountHome(result.membership), { headers });
}

export default function PortalInvite() {
  const { invite, signedInAs, matches, unusable, blocked } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const submit = useSubmit();
  // The server cannot see the fragment, so the loaded invitation may be an older
  // one. Show nothing about it until this page has checked for a new link and,
  // if there is one, the server has replaced the cookie and cleared the address.
  const token = new URLSearchParams(useLocation().hash.slice(1)).get("token");
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    setChecked(true);
    // Replacing the entry also takes the token out of the browser history.
    if (token) submit({ intent: "open", token }, { method: "post", replace: true });
  }, [token, submit]);

  if (!checked || token)
    return (
      <PortalPage title="Your invitation">
        <LinkUnread token={null} />
      </PortalPage>
    );
  if (!invite)
    return (
      <PortalPage title={unusable ? "Invitation unavailable" : "Your invitation"}>
        <ErrorText>{result?.error}</ErrorText>
        {unusable ? <p>{unusable}</p> : <LinkUnread token="" />}
        <TextLink to="/portal/login">Go to sign in</TextLink>
      </PortalPage>
    );

  const signIn = "/portal/login?next=/portal/invite";
  return (
    <PortalPage title={`Join ${invite.name}`}>
      <p>
        Subtract invited <strong className="break-all">{invite.email}</strong> to use the
        portal for {invite.name} as a {invite.type}.
      </p>
      {blocked ? (
        <ErrorText>{blocked}</ErrorText>
      ) : signedInAs && !matches ? (
        <>
          <ErrorText>
            You are signed in as {signedInAs}. Sign out to use this invitation.
          </ErrorText>
          <form method="post" action="/portal/logout">
            <input type="hidden" name="next" value="/portal/invite" />
            <Submit>Sign out</Submit>
          </form>
        </>
      ) : signedInAs ? (
        <Form method="post" className="grid gap-4">
          <input type="hidden" name="invitation" value={invite.fingerprint} />
          <ErrorText>{result?.error}</ErrorText>
          <Submit name="intent" value="accept" disabled={busy}>
            Accept invitation
          </Submit>
        </Form>
      ) : (
        <>
          <p>
            Already use this email with Subtract, here or on the staff site? Keep the same
            password. <TextLink to={signIn}>Sign in to accept</TextLink>
          </p>
          {/* A different invitation starts with empty fields. */}
          <Form method="post" className="grid gap-4" key={invite.fingerprint}>
            <input type="hidden" name="invitation" value={invite.fingerprint} />
            <Field
              label="Email"
              type="email"
              autoComplete="username"
              value={invite.email}
              readOnly
            />
            <Field
              label="Your name"
              name="name"
              autoComplete="name"
              placeholder="John Doe"
              maxLength={100}
              required
            />
            <Field
              label="Password"
              name="password"
              type="password"
              autoComplete="new-password"
              minLength={PASSWORD_MIN_LENGTH}
              hint={`At least ${PASSWORD_MIN_LENGTH} characters.`}
              required
            />
            <Field
              label="Confirm password"
              name="confirmation"
              type="password"
              autoComplete="new-password"
              required
            />
            <ErrorText>{result?.error}</ErrorText>
            {result?.existing && <TextLink to={signIn}>Sign in to accept</TextLink>}
            <Submit name="intent" value="create" disabled={busy}>
              {busy ? "Setting up…" : "Create sign-in and accept"}
            </Submit>
          </Form>
        </>
      )}
    </PortalPage>
  );
}
