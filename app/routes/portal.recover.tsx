import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, useActionData } from "@remix-run/react";
import {
  Field,
  Notice,
  PortalPage,
  Submit,
  TextLink,
} from "~/components/portal/PortalPage";
import { sendRecoveryLink } from "~/lib/portal/credentials.server";
import { requirePortalHost, requirePortalPost } from "~/lib/portal/readiness.server";

export const meta = () => [{ title: "Reset password · Subtract portal" }];

export async function loader({ request }: LoaderFunctionArgs) {
  await requirePortalHost(request);
  return null;
}

export async function action({ request }: ActionFunctionArgs) {
  await requirePortalPost(request);
  const form = await request.formData();
  // Not awaited: the answer and its timing are the same for every address.
  void sendRecoveryLink(request, String(form.get("email") ?? ""));
  return json({ sent: true });
}

export default function PortalRecover() {
  const sent = useActionData<typeof action>()?.sent;
  return (
    <PortalPage title="Reset your password">
      {sent ? (
        <Notice>
          If that email has a portal sign-in, a reset link is on its way. Check your
          spam folder if it does not arrive in a few minutes.
        </Notice>
      ) : (
        <Form method="post" className="grid gap-4">
          <Field label="Email" name="email" type="email" autoComplete="username" required />
          <Submit>Email me a reset link</Submit>
        </Form>
      )}
      <TextLink to="/portal/login">Back to sign in</TextLink>
    </PortalPage>
  );
}
