import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, Link, useActionData, useNavigation } from "@remix-run/react";
import { refusePortalHost } from "~/lib/portal/origin.server";
import { isSameOriginPost } from "~/lib/route-actions/origin.server";
import { sendStaffRecovery } from "~/lib/staff-password.server";
import { formStyles, styles } from "~/utils/tw-styles";

export const meta = () => [{ title: "Reset password · Subtract" }];

export function loader({ request }: LoaderFunctionArgs) {
  refusePortalHost(request);
  return null;
}

export async function action({ request }: ActionFunctionArgs) {
  refusePortalHost(request);
  if (!isSameOriginPost(request)) throw new Response("Invalid origin", { status: 403 });
  const form = await request.formData();
  // Not awaited: the answer and its timing are the same for every address.
  void sendStaffRecovery(request, String(form.get("email") ?? ""));
  return json({ sent: true });
}

export default function ForgotPassword() {
  const sent = useActionData<typeof action>()?.sent;
  const busy = useNavigation().state !== "idle";
  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900 flex items-center justify-center">
      <div className="bg-white dark:bg-gray-800 p-8 rounded-lg shadow-lg w-full max-w-md">
        <h1 className="text-2xl font-bold mb-6 text-center text-gray-900 dark:text-gray-100">
          Reset your password
        </h1>
        {sent ? (
          <p role="status" className="text-gray-700 dark:text-gray-300">
            If that email belongs to a staff account, a reset link is on its way. Check your spam
            folder if it does not arrive in a few minutes.
          </p>
        ) : (
          <Form method="post" className="space-y-4">
            <div>
              <label htmlFor="email" className={formStyles.label}>
                Email
              </label>
              <input
                type="email"
                id="email"
                name="email"
                required
                autoComplete="username"
                className={formStyles.input}
              />
            </div>
            <button type="submit" disabled={busy} className={`${styles.button.primary} w-full`}>
              {busy ? "Sending..." : "Email me a reset link"}
            </button>
          </Form>
        )}
        <p className="mt-6 text-center text-sm">
          <Link to="/login" className="text-blue-600 dark:text-blue-400 hover:underline">
            Back to sign in
          </Link>
        </p>
      </div>
    </div>
  );
}
