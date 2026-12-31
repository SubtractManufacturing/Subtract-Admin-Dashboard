import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import {
  ErrorText,
  Field,
  Notice,
  PortalPage,
  Submit,
} from "~/components/portal/PortalPage";
import { requirePortalIdentity } from "~/lib/portal/auth.server";
import { sendRecoveryLink } from "~/lib/portal/credentials.server";
import { requirePortalPost } from "~/lib/portal/readiness.server";
import { createPortalAdminClient } from "~/lib/portal/supabase.server";

export const meta = () => [{ title: "Profile · Subtract portal" }];

export async function loader({ request }: LoaderFunctionArgs) {
  const { name, email, headers } = await requirePortalIdentity(request);
  return json({ name, email }, { headers });
}

export async function action({ request }: ActionFunctionArgs) {
  await requirePortalPost(request);
  const { userId, email, headers } = await requirePortalIdentity(request);
  const form = await request.formData();
  if (form.get("intent") === "password") {
    void sendRecoveryLink(request, email);
    return json({ message: "Check your email for how to change your password." }, { headers });
  }
  const name = String(form.get("name") ?? "").trim().slice(0, 100);
  if (!name) return json({ error: "Enter your name." }, { status: 400, headers });
  const { error } = await createPortalAdminClient().auth.admin.updateUserById(userId, {
    user_metadata: { name },
  });
  if (error) {
    console.error("Could not update a portal profile", error.code);
    return json({ error: "Your name was not saved. Try again." }, { status: 502, headers });
  }
  return json({ message: "Your name was saved." }, { headers });
}

export default function PortalProfile() {
  const { name, email } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <PortalPage title="Your profile" signedIn>
      {result && "message" in result && <Notice>{result.message}</Notice>}
      <Form method="post" className="grid gap-4">
        <Field
          label="Email"
          type="email"
          value={email}
          hint="Contact Subtract to change your email."
          readOnly
        />
        <Field
          label="Name"
          name="name"
          autoComplete="name"
          defaultValue={name}
          maxLength={100}
          hint="Shown everywhere you use this email with Subtract."
          required
        />
        <ErrorText>{result && "error" in result ? result.error : null}</ErrorText>
        <Submit name="intent" value="name" disabled={busy}>
          Save name
        </Submit>
      </Form>
      <Form method="post" className="grid gap-2">
        <p className="text-sm text-[color:var(--muted)]">
          You have one password for everything you use this email for with Subtract.
        </p>
        <Submit name="intent" value="password" variant="outline" disabled={busy}>
          Email me a link to change my password
        </Submit>
      </Form>
    </PortalPage>
  );
}
