import {
  json,
  redirectDocument,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import { Form, useActionData, useNavigation } from "@remix-run/react";
import {
  ErrorText,
  Field,
  LinkUnread,
  PortalPage,
  Submit,
  TextLink,
  useLinkToken,
} from "~/components/portal/PortalPage";
import { PASSWORD_MIN_LENGTH } from "~/lib/password-policy";
import { endPortalSession } from "~/lib/portal/auth.server";
import { passwordProblem, resetPassword } from "~/lib/portal/credentials.server";
import { requirePortalHost, requirePortalPost } from "~/lib/portal/readiness.server";
import { createPortalClient, createPortalRecoveryClient } from "~/lib/portal/supabase.server";

export const meta = () => [{ title: "Choose a new password · Subtract portal" }];

// The token stays in the browser until the form is posted. Opening the link does
// not use it up, because mail scanners open links too.
export async function loader({ request }: LoaderFunctionArgs) {
  await requirePortalHost(request);
  return null;
}

export async function action({ request }: ActionFunctionArgs) {
  await requirePortalPost(request);
  const form = await request.formData();
  const password = String(form.get("password") ?? "");
  const problem = await passwordProblem(password, String(form.get("confirmation") ?? ""));
  // The page adds this field after the server asks for it.
  const code = form.has("code") ? String(form.get("code")) : null;
  if (problem)
    return json(
      { error: problem, step: code === null ? ("password" as const) : ("code" as const) },
      { status: 400 },
    );

  const recovery = createPortalRecoveryClient(request);
  const result = await resetPassword(request, recovery, {
    token: String(form.get("token") ?? ""),
    password,
    code,
  });
  if (result !== "changed")
    return json(result, { status: result.error ? 400 : 200, headers: recovery.headers });

  // This browser may hold a session for the same or another person.
  const session = createPortalClient(request);
  await endPortalSession(session);
  // remix-serve's Headers has no getSetCookie.
  for (const [name, value] of recovery.headers)
    if (name.toLowerCase() === "set-cookie") session.headers.append(name, value);
  return redirectDocument("/portal/login?reset=1", { headers: session.headers });
}

export default function PortalReset() {
  const token = useLinkToken();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <PortalPage title="Choose a new password">
      {!token && !result && <LinkUnread token={token} />}
      {token && result?.step !== "link" && (
        <Form method="post" className="grid gap-4">
          <input type="hidden" name="token" value={token} />
          <p>
            This changes your password everywhere you use this email with Subtract, and signs
            you out there.
          </p>
          <Field
            label="New password"
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={PASSWORD_MIN_LENGTH}
            hint={`At least ${PASSWORD_MIN_LENGTH} characters.`}
            required
          />
          <Field
            label="Confirm new password"
            name="confirmation"
            type="password"
            autoComplete="new-password"
            required
          />
          {result?.step === "code" && (
            <Field
              label="Authenticator code"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              hint="Enter the 6-digit code from your authenticator app. If you lost the device, contact Subtract."
              required
            />
          )}
          <ErrorText>{result?.error}</ErrorText>
          <Submit disabled={busy}>{busy ? "Saving…" : "Change password"}</Submit>
        </Form>
      )}
      {result?.step === "link" && <ErrorText>{result.error}</ErrorText>}
      <TextLink to="/portal/recover">Request a new link</TextLink>
    </PortalPage>
  );
}
