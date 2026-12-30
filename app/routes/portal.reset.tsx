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
import { createPortalClient } from "~/lib/portal/supabase.server";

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
  if (problem) return json({ error: problem, used: false }, { status: 400 });

  const error = await resetPassword(String(form.get("token") ?? ""), password);
  if (error) return json({ error, used: true }, { status: 400 });

  // This browser may hold a session for the same or another person.
  const session = createPortalClient(request);
  await endPortalSession(session, "local");
  return redirectDocument("/portal/login?reset=1", { headers: session.headers });
}

export default function PortalReset() {
  const token = useLinkToken();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <PortalPage title="Choose a new password">
      {!token && !result && <LinkUnread token={token} />}
      {token && !result?.used && (
        <Form method="post" className="grid gap-4">
          <input type="hidden" name="token" value={token} />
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
          <ErrorText>{result?.error}</ErrorText>
          <Submit disabled={busy}>{busy ? "Saving…" : "Change password"}</Submit>
        </Form>
      )}
      {result?.used && <ErrorText>{result.error}</ErrorText>}
      <TextLink to="/portal/recover">Request a new link</TextLink>
    </PortalPage>
  );
}
