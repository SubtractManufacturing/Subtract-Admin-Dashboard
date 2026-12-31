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
  useFetcher,
  useLoaderData,
  useNavigation,
} from "@remix-run/react";
import { createLoginAuditLog } from "~/lib/audit-log";
import { requireStaffIdentity, withAuthHeaders } from "~/lib/auth.server";
import { staffMfaRateLimiter } from "~/lib/rate-limiter";
import {
  staffReturnPath,
  startTotpEnrollment,
  verifiedTotpFactor,
  verifyTotpCode,
  type TotpEnrollment,
} from "~/lib/staff-mfa.server";
import { styles } from "~/utils/tw-styles";

export const meta = () => [{ title: "Two-step verification · Subtract" }];

type ActionResult = {
  error?: string;
  /** The setup that `error` is about, so a restarted setup does not show it. */
  factorId?: string;
  enrollment?: TotpEnrollment;
};

/** Setup responses hold the authenticator secret, so nothing may store them. */
const NO_STORE = { "Cache-Control": "private, no-store" };

export async function loader({ request }: LoaderFunctionArgs) {
  const { user, mfa, headers } = await requireStaffIdentity(request);
  const next = staffReturnPath(new URL(request.url).searchParams.get("next"));
  if (mfa) throw redirect(next, { headers });
  return withAuthHeaders(
    json(
      { email: user.email ?? "", enrolled: Boolean(verifiedTotpFactor(user)), next },
      { headers: NO_STORE },
    ),
    headers,
  );
}

export async function action({ request }: ActionFunctionArgs) {
  // Confirms active staff before any factor is created or checked.
  const { supabase, user, mfa, headers } = await requireStaffIdentity(request);
  const form = await request.formData();
  const next = staffReturnPath(form.get("next"));
  if (mfa) return redirectDocument(next, { headers });

  const reply = (result: ActionResult, status = 200) =>
    withAuthHeaders(json(result, { status, headers: NO_STORE }), headers);

  const intent = form.get("intent");
  if (intent === "enroll") {
    if (verifiedTotpFactor(user))
      return reply({ error: "You already have an authenticator. Enter its code." }, 409);
    const enrollment = await startTotpEnrollment({ supabase, user });
    return "error" in enrollment ? reply(enrollment, 503) : reply({ enrollment });
  }
  if (intent !== "verify") return reply({ error: "Unknown request." }, 400);

  const factorId = String(form.get("factorId") ?? "");
  const code = String(form.get("code") ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(code))
    return reply({ error: "Enter the 6-digit code from your app.", factorId }, 400);

  const audit = (failureReason?: string) =>
    createLoginAuditLog({
      email: user.email ?? "",
      userId: user.id,
      ipAddress:
        request.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
        request.headers.get("x-real-ip") ||
        "unknown",
      userAgent: request.headers.get("user-agent") || "unknown",
      success: !failureReason,
      failureReason,
    });

  if (staffMfaRateLimiter.isBlocked(user.id).blocked) {
    await audit("mfa_rate_limited");
    return reply(
      { error: "Too many incorrect codes. Wait 15 minutes and try again.", factorId },
      429,
    );
  }
  // Count the attempt before the check so parallel guesses cannot slip past.
  staffMfaRateLimiter.recordAttempt(user.id);

  const failure = await verifyTotpCode({ supabase, user }, code, factorId);
  if (failure) {
    await audit(failure.reason);
    return reply({ error: failure.error, factorId }, 400);
  }
  staffMfaRateLimiter.reset(user.id);
  await audit();
  // A new document, because `next` can be a file that the client router cannot open.
  return redirectDocument(next, { headers });
}

export default function StaffMfa() {
  const { email, enrolled, next } = useLoaderData<typeof loader>();
  const setup = useFetcher<ActionResult>();
  const result = useActionData<ActionResult>();
  const busy = useNavigation().state !== "idle";
  const starting = setup.state !== "idle";

  const enrollment = enrolled ? undefined : setup.data?.enrollment;
  const factorId = enrollment?.factorId ?? "";
  const codeError = result?.factorId === factorId ? result.error : undefined;

  return (
    <main className="min-h-screen bg-gray-100 dark:bg-gray-900 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-gray-800 p-8 rounded-lg shadow-lg w-full max-w-md space-y-5">
        <div className="space-y-2">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
            {enrolled ? "Enter your code" : "Set up two-step verification"}
          </h1>
          <p className="text-sm text-gray-600 dark:text-gray-400">
            {enrolled
              ? "Open your authenticator app and enter the 6-digit code for Subtract staff."
              : enrollment
                ? "Connect your authenticator app to finish signing in."
                : "Have an authenticator app ready. Next, you'll scan a QR code and enter a 6-digit code to finish signing in."}
          </p>
          <p className="text-sm text-gray-600 dark:text-gray-400 break-words">
            Account: {email}
          </p>
        </div>

        {enrollment && (
          <div className="space-y-3">
            <p className="text-sm text-gray-700 dark:text-gray-300">
              1. Scan this QR code with your authenticator app.
            </p>
            <img
              src={enrollment.qrCode}
              alt="QR code for your authenticator app"
              className="mx-auto h-48 w-48 rounded bg-white p-2"
            />
            <p className="text-sm text-gray-700 dark:text-gray-300">
              Can&apos;t scan it? Enter this key in the app:
            </p>
            <code className="block select-all break-all rounded bg-gray-100 p-3 text-sm text-gray-900 dark:bg-gray-700 dark:text-gray-100">
              {enrollment.secret}
            </code>
            <p className="text-sm text-gray-700 dark:text-gray-300">
              2. Enter the 6-digit code the app shows.
            </p>
          </div>
        )}

        {(enrolled || enrollment) && (
          <Form method="post" className="space-y-4">
            <input type="hidden" name="intent" value="verify" />
            <input type="hidden" name="next" value={next} />
            <input type="hidden" name="factorId" value={factorId} />
            <div>
              <label htmlFor="code" className={styles.form.label}>
                6-digit code
              </label>
              <input
                id="code"
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                aria-invalid={codeError ? true : undefined}
                aria-describedby={codeError ? "code-error" : undefined}
                className={styles.form.input}
              />
              {codeError && (
                <p id="code-error" role="alert" className={styles.form.error}>
                  {codeError}
                </p>
              )}
            </div>
            <button
              type="submit"
              disabled={busy || starting}
              className={`${styles.button.primary} w-full`}
            >
              {busy ? "Checking..." : "Continue"}
            </button>
          </Form>
        )}

        {!enrolled && (
          <setup.Form method="post" className="space-y-2">
            <input type="hidden" name="intent" value="enroll" />
            <input type="hidden" name="next" value={next} />
            <button
              type="submit"
              disabled={busy || starting}
              className={
                enrollment
                  ? "text-sm text-blue-600 hover:underline disabled:opacity-50 dark:text-blue-400"
                  : `${styles.button.primary} w-full`
              }
            >
              {starting ? "Preparing..." : enrollment ? "Start again with a new key" : "Show QR code"}
            </button>
            {setup.data?.error && !starting && (
              <p role="alert" className={styles.form.error}>
                {setup.data.error}
              </p>
            )}
          </setup.Form>
        )}

        <div className="space-y-3 border-t border-gray-200 pt-4 text-sm text-gray-600 dark:border-gray-700 dark:text-gray-400">
          {enrolled && (
            <p>
              Lost your device? Ask your Subtract administrator to reset your authenticator.
              They will confirm it is you first. Then sign in and set up the new device.
            </p>
          )}
          <Form method="post" action="/logout">
            <button
              type="submit"
              className="text-blue-600 hover:underline dark:text-blue-400"
            >
              Sign out
            </button>
          </Form>
        </div>
      </div>
    </main>
  );
}
