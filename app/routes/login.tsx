import { ActionFunctionArgs, LoaderFunctionArgs, json, redirect } from "@remix-run/node";
import { Form, Link, useActionData, useNavigation, useLoaderData } from "@remix-run/react";
import { createServerClient } from "~/lib/supabase.server";
import { withAuthHeaders } from "~/lib/auth.server";
import { styles } from "~/utils/tw-styles";
import { loginRateLimiter } from "~/lib/rate-limiter";
import { createLoginAuditLog } from "~/lib/audit-log";
import { normalizePassword } from "~/lib/password-policy";
import { isAuthOutage, staffReturnPath } from "~/lib/staff-mfa.server";
import { refusePortalHost } from "~/lib/portal/origin.server";

export async function loader({ request }: LoaderFunctionArgs) {
  refusePortalHost(request);
  const url = new URL(request.url);
  const error = url.searchParams.get("error");
  const next = url.searchParams.get("next");
  return json({ error, next });
}

export async function action({ request }: ActionFunctionArgs) {
  refusePortalHost(request);
  const formData = await request.formData();
  const email = String(formData.get("email") ?? "").trim();
  const password = normalizePassword(String(formData.get("password") ?? ""));
  const next = staffReturnPath(formData.get("next"));

  // Get client IP for rate limiting
  const clientIp = request.headers.get("x-forwarded-for")?.split(",")[0].trim() || 
                   request.headers.get("x-real-ip") || 
                   "unknown";
  
  // Get supabase client and headers first
  const { supabase, headers } = createServerClient(request);
  
  // Check rate limiting
  const rateLimitKey = `login:${clientIp}:${email.toLowerCase()}`;
  const { blocked, remainingAttempts, retryAfter } = loginRateLimiter.isBlocked(rateLimitKey);
  
  if (blocked) {
    const retryAfterMinutes = Math.ceil((retryAfter!.getTime() - Date.now()) / 60000);
    await createLoginAuditLog({
      email,
      ipAddress: clientIp,
      userAgent: request.headers.get("user-agent") || "unknown",
      success: false,
      failureReason: "rate_limited"
    });
    
    return withAuthHeaders(
      json({ 
        error: `Too many login attempts. Please try again in ${retryAfterMinutes} minutes.`,
        rateLimited: true 
      }, { status: 429 }),
      headers
    );
  }

  const { error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error && isAuthOutage(error)) {
    // Says nothing about the password, so it does not count as a wrong attempt.
    await createLoginAuditLog({
      email,
      ipAddress: clientIp,
      userAgent: request.headers.get("user-agent") || "unknown",
      success: false,
      failureReason: "auth_unavailable"
    });
    return withAuthHeaders(
      json(
        { error: "Sign-in is temporarily unavailable. Try again in a few minutes." },
        { status: 503 }
      ),
      headers
    );
  }

  if (error) {
    // Record failed attempt
    loginRateLimiter.recordAttempt(rateLimitKey);
    
    await createLoginAuditLog({
      email,
      ipAddress: clientIp,
      userAgent: request.headers.get("user-agent") || "unknown",
      success: false,
      failureReason: error.message
    });
    
    const attemptsMessage = remainingAttempts && remainingAttempts > 1 
      ? ` (${remainingAttempts - 1} attempts remaining)`
      : "";
    
    return withAuthHeaders(
      json({ 
        error: error.message + attemptsMessage,
        remainingAttempts: remainingAttempts ? remainingAttempts - 1 : undefined
      }, { status: 400 }),
      headers
    );
  }

  // Reset rate limiter on successful login
  loginRateLimiter.reset(rateLimitKey);
  
  // The password alone opens nothing. /mfa checks that this person is active
  // staff, asks for their second factor and then records the sign-in.
  return withAuthHeaders(redirect(`/mfa?next=${encodeURIComponent(next)}`), headers);
}

export default function Login() {
  const loaderData = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900 flex items-center justify-center">
      <div className="bg-white dark:bg-gray-800 p-8 rounded-lg shadow-lg w-full max-w-md">
        <h2 className="text-2xl font-bold mb-6 text-center text-gray-900 dark:text-gray-100">
          Subtract Admin Login
        </h2>
        <Form method="post" className="space-y-4">
          {loaderData?.next && (
            <input type="hidden" name="next" value={loaderData.next} />
          )}
          <div>
            <label htmlFor="email" className={styles.form.label}>
              Email
            </label>
            <input
              type="email"
              id="email"
              name="email"
              required
              className={styles.form.input}
            />
          </div>
          <div>
            <label htmlFor="password" className={styles.form.label}>
              Password
            </label>
            <input
              type="password"
              id="password"
              name="password"
              required
              className={styles.form.input}
            />
          </div>
          {(loaderData?.error || actionData?.error) && (
            <div className="text-red-600 dark:text-red-400 text-sm">
              {actionData?.error || loaderData?.error}
            </div>
          )}
          <button
            type="submit"
            disabled={isSubmitting}
            className={`${styles.button.primary} w-full`}
          >
            {isSubmitting ? "Signing in..." : "Sign In"}
          </button>
        </Form>
        <p className="mt-4 text-center text-sm">
          <Link
            to="/forgot-password"
            className="text-blue-600 hover:underline dark:text-blue-400"
          >
            Forgot your password?
          </Link>
        </p>
      </div>
    </div>
  );
}