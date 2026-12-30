import {
  json,
  redirect,
  redirectDocument,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "@remix-run/node";
import { Form, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import {
  ErrorText,
  Field,
  Notice,
  PortalPage,
  Submit,
  TextLink,
} from "~/components/portal/PortalPage";
import { portalSession } from "~/lib/portal/auth.server";
import { signInToPortal } from "~/lib/portal/credentials.server";
import { safePortalPath } from "~/lib/portal/origin.server";
import { requirePortalPost } from "~/lib/portal/readiness.server";
import { readInviteToken } from "~/lib/portal/supabase.server";

export const meta = () => [{ title: "Sign in · Subtract portal" }];

export async function loader({ request }: LoaderFunctionArgs) {
  const { user, headers } = await portalSession(request);
  const params = new URL(request.url).searchParams;
  const next = safePortalPath(params.get("next"));
  if (user) throw redirect(next ?? "/portal/accounts", { headers });
  const notice = params.has("reset")
    ? "Your password was changed. Sign in with the new one. If you were accepting an invitation, open the link in that email again."
    : params.has("ended")
      ? "Your portal access has changed, so you were signed out. If you have a new invitation, open the link in that email. Otherwise contact Subtract."
      : null;
  return json({ next, notice }, { headers });
}

export async function action({ request }: ActionFunctionArgs) {
  await requirePortalPost(request);
  const session = await portalSession(request);
  const form = await request.formData();
  const next = safePortalPath(form.get("next"));
  const email = String(form.get("email") ?? "");
  const result = await signInToPortal(request, session, {
    email,
    password: String(form.get("password") ?? ""),
    inviteToken: readInviteToken(request),
  });
  if ("error" in result)
    return json({ error: result.error }, { status: 400, headers: session.headers });
  return redirectDocument(
    result.inviteOnly ? "/portal/invite" : (next ?? "/portal/accounts"),
    { headers: session.headers },
  );
}

export default function PortalLogin() {
  const { next, notice } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <PortalPage title="Sign in">
      {notice && !result && <Notice>{notice}</Notice>}
      <Form method="post" className="grid gap-4">
        {next && <input type="hidden" name="next" value={next} />}
        <Field label="Email" name="email" type="email" autoComplete="username" required />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />
        <ErrorText>{result?.error}</ErrorText>
        <Submit disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Submit>
      </Form>
      <TextLink to="/portal/recover">Forgot your password?</TextLink>
      <p className="text-[15px] text-[color:var(--muted)]">
        Portal access is by invitation. Contact Subtract if you need an account.
      </p>
    </PortalPage>
  );
}
