import { ActionFunctionArgs, LoaderFunctionArgs, json, redirect } from "@remix-run/node";
import {
  Form,
  Link,
  useActionData,
  useFetcher,
  useLoaderData,
  useLocation,
  useNavigation,
} from "@remix-run/react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { endStaffSession } from "~/lib/auth.server";
import { createServerClient } from "~/lib/supabase.server";
import {
  openPasswordStep,
  redeemStaffLink,
  saveStaffPassword,
  setPasswordStep,
  type StaffLinkType,
} from "~/lib/staff-password.server";
import { styles, formStyles } from "~/utils/tw-styles";
import {
  getPasswordPolicyChecks,
  normalizePassword,
  PASSWORD_MIN_LENGTH,
  validatePasswordPolicy,
} from "~/lib/password-policy";
import { checkPasswordAgainstHibp } from "~/lib/password-security.server";
import { passwordCheckRateLimiter } from "~/lib/rate-limiter";
import { refusePortalHost } from "~/lib/portal/origin.server";
import { isSameOriginPost } from "~/lib/route-actions/origin.server";

export const meta = () => [{ title: "Set your password · Subtract" }];

interface PasswordCheckActionData {
  type: "password-check";
  checks: ReturnType<typeof getPasswordPolicyChecks>;
  policyError: string | null;
  hibpChecked: boolean;
  isPwned: boolean;
  pwnedCount: number;
  warning: string | null;
}

function isPasswordCheckActionData(data: unknown): data is PasswordCheckActionData {
  if (!data || typeof data !== "object") {
    return false;
  }

  return "type" in data && data.type === "password-check";
}

function privateHeaders() {
  return new Headers({ "Cache-Control": "private, no-store" });
}

// The emailed token stays in the URL fragment, which browsers never send, until
// the person continues. Mail scanners that open the link do not use it up.
export async function loader({ request }: LoaderFunctionArgs) {
  refusePortalHost(request);
  const headers = privateHeaders();
  const done = new URL(request.url).searchParams.has("done");
  const step = done ? null : await openPasswordStep(request);
  return json(
    {
      done,
      step: step && {
        type: step.type,
        email: step.user.email ?? "",
        needsCode: step.needsCode,
      },
    },
    { headers },
  );
}

export async function action({ request }: ActionFunctionArgs) {
  refusePortalHost(request);
  if (!isSameOriginPost(request)) throw new Response("Invalid origin", { status: 403 });
  const formData = await request.formData();
  const intent = (formData.get("intent") as string) || "submit";
  const name = ((formData.get("name") as string) || "").trim();
  const rawPassword = (formData.get("password") as string) || "";
  const rawConfirmPassword = (formData.get("confirm_password") as string) || "";
  const normalizedPassword = normalizePassword(rawPassword);
  const normalizedConfirmPassword = normalizePassword(rawConfirmPassword);
  const passwordPolicyError = validatePasswordPolicy(normalizedPassword);

  if (intent === "checkPassword") {
    const clientIp =
      request.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
      request.headers.get("x-real-ip") ||
      "unknown";
    const rateLimitKey = `setup-password-check:${clientIp}`;
    const { blocked } = passwordCheckRateLimiter.isBlocked(rateLimitKey);

    if (blocked) {
      return json<PasswordCheckActionData>(
        {
          type: "password-check",
          checks: getPasswordPolicyChecks(normalizedPassword),
          policyError: passwordPolicyError,
          hibpChecked: false,
          isPwned: false,
          pwnedCount: 0,
          warning: "Too many checks right now. Please continue and validate on submit.",
        },
        { status: 429 }
      );
    }

    passwordCheckRateLimiter.recordAttempt(rateLimitKey);

    if (passwordPolicyError) {
      return json<PasswordCheckActionData>({
        type: "password-check",
        checks: getPasswordPolicyChecks(normalizedPassword),
        policyError: passwordPolicyError,
        hibpChecked: false,
        isPwned: false,
        pwnedCount: 0,
        warning: null,
      });
    }

    const hibpResult = await checkPasswordAgainstHibp(normalizedPassword);
    return json<PasswordCheckActionData>({
      type: "password-check",
      checks: getPasswordPolicyChecks(normalizedPassword),
      policyError: null,
      hibpChecked: hibpResult.checked,
      isPwned: hibpResult.isPwned,
      pwnedCount: hibpResult.pwnedCount,
      warning:
        hibpResult.warning ??
        (hibpResult.isPwned
          ? "This password appears in known data breaches. You can continue, but we strongly recommend choosing a different password."
          : null),
    });
  }

  const headers = privateHeaders();
  if (intent === "redeem") {
    const type: StaffLinkType = formData.get("type") === "invite" ? "invite" : "recovery";
    const result = await redeemStaffLink(type, String(formData.get("token") ?? ""));
    if ("error" in result) {
      setPasswordStep(headers, null);
      return json({ error: result.error }, { status: 400, headers });
    }
    setPasswordStep(headers, { type, session: result.session });
    return redirect("/setup-password", { headers });
  }

  const step = await openPasswordStep(request);
  if (!step) {
    setPasswordStep(headers, null);
    return json(
      { error: "This page has expired. Request a new link." },
      { status: 400, headers }
    );
  }

  if (step.type === "invite" && !name) {
    return json({ error: "Name is required." }, { status: 400, headers });
  }

  if (passwordPolicyError) {
    return json({ error: passwordPolicyError }, { status: 400, headers });
  }

  if (normalizedPassword !== normalizedConfirmPassword) {
    return json({ error: "Passwords do not match." }, { status: 400, headers });
  }

  const failure = await saveStaffPassword(request, step, {
    password: normalizedPassword,
    code: String(formData.get("code") ?? ""),
    name: name || undefined,
  });
  setPasswordStep(
    headers,
    failure?.session ? { type: step.type, session: failure.session } : null
  );
  if (failure) {
    return json({ error: failure.error }, { status: 400, headers });
  }

  // This browser may hold a session for the same or another person.
  const staff = createServerClient(request);
  await endStaffSession(staff);
  // remix-serve's Headers has no getSetCookie.
  for (const [header, value] of staff.headers) {
    if (header.toLowerCase() === "set-cookie") headers.append(header, value);
  }
  return redirect("/setup-password?done=1", { headers });
}

/**
 * The link in the address bar: undefined until the page has read it, null when
 * there is none.
 */
function useEmailedLink() {
  const { hash } = useLocation();
  const [link, setLink] = useState<{ type: StaffLinkType; token: string } | null>();
  useEffect(() => {
    const params = new URLSearchParams(hash.slice(1));
    const type = params.get("type");
    const token = params.get("token");
    setLink(token && (type === "invite" || type === "recovery") ? { type, token } : null);
    // Supabase's default links put a whole session here. Do not leave it around.
    if (params.has("access_token")) {
      window.history.replaceState(window.history.state, "", window.location.pathname);
    }
  }, [hash]);
  return link;
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900 flex items-center justify-center">
      <div className="bg-white dark:bg-gray-800 p-8 rounded-lg shadow-lg w-full max-w-md text-center">
        <h1 className="text-2xl font-bold mb-4 text-gray-900 dark:text-gray-100">{title}</h1>
        {children}
      </div>
    </div>
  );
}

export default function SetupPassword() {
  const { done, step } = useLoaderData<typeof loader>();
  const link = useEmailedLink();
  const actionData = useActionData<typeof action>();
  const passwordFetcher = useFetcher<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const passwordDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const passwordFetcherRef = useRef(passwordFetcher);
  const lastCheckedPasswordRef = useRef("");

  // Keep fetcher ref current without adding it to effect deps.
  passwordFetcherRef.current = passwordFetcher;

  const normalizedPassword = useMemo(() => normalizePassword(password), [password]);
  const checks = useMemo(() => getPasswordPolicyChecks(normalizedPassword), [normalizedPassword]);
  const passwordCheckData = isPasswordCheckActionData(passwordFetcher.data)
    ? passwordFetcher.data
    : null;
  const submitError =
    actionData && typeof actionData === "object" && "error" in actionData
      ? String(actionData.error)
      : null;
  const isCheckingPassword =
    passwordFetcher.state !== "idle" && normalizedPassword.length >= PASSWORD_MIN_LENGTH;
  const overLengthWarning = normalizedPassword.length > 100;

  useEffect(() => {
    if (passwordDebounceRef.current) {
      clearTimeout(passwordDebounceRef.current);
      passwordDebounceRef.current = null;
    }

    if (!normalizedPassword || !checks.hasMinimumLength || !checks.withinMaximumLength) {
      return;
    }

    // Skip if this exact password was already checked to prevent re-triggering
    // when the fetcher's own state changes (idle → submitting → idle).
    if (normalizedPassword === lastCheckedPasswordRef.current) {
      return;
    }

    const timeoutId = setTimeout(() => {
      lastCheckedPasswordRef.current = normalizedPassword;
      const checkFormData = new FormData();
      checkFormData.append("intent", "checkPassword");
      checkFormData.append("password", password);
      passwordFetcherRef.current.submit(checkFormData, { method: "POST" });
    }, 500);

    passwordDebounceRef.current = timeoutId;

    return () => clearTimeout(timeoutId);
    // passwordFetcher intentionally omitted from deps — including it would cause
    // an infinite loop because every submit changes passwordFetcher.state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checks.hasMinimumLength, checks.withinMaximumLength, normalizedPassword, password]);

  if (link === undefined) {
    return (
      <div className="min-h-screen bg-gray-100 dark:bg-gray-900 flex items-center justify-center">
        <div className="text-gray-500 dark:text-gray-400">Loading...</div>
      </div>
    );
  }

  // A newly opened link replaces a step this browser left unfinished.
  if (link) {
    return (
      <Card title={link.type === "invite" ? "Welcome to Subtract" : "Reset your password"}>
        <p className="text-gray-600 dark:text-gray-400 mb-6">
          {link.type === "invite"
            ? "Accept your invitation, then choose a password."
            : "Continue to choose a new password. This link works once."}
        </p>
        <Form method="post">
          <input type="hidden" name="intent" value="redeem" />
          <input type="hidden" name="type" value={link.type} />
          <input type="hidden" name="token" value={link.token} />
          <button
            type="submit"
            disabled={navigation.state !== "idle"}
            className={`${styles.button.primary} w-full`}
          >
            {link.type === "invite" ? "Accept invitation" : "Continue"}
          </button>
        </Form>
      </Card>
    );
  }

  if (done) {
    return (
      <Card title="Password saved">
        <p role="status" className="text-gray-600 dark:text-gray-400 mb-6">
          You have been signed out everywhere. Sign in with your new password.
        </p>
        <Link to="/login" className={`${styles.button.primary} inline-block`}>
          Sign in
        </Link>
      </Card>
    );
  }

  if (!step) {
    return (
      <Card title="This link cannot be used">
        <p role="alert" className="text-gray-600 dark:text-gray-400 mb-6">
          {submitError ?? "This link is invalid or has expired."}
        </p>
        <p className="text-gray-600 dark:text-gray-400 mb-6">
          To reset a password, request a new link. For an invitation, ask your administrator.
        </p>
        <Link to="/forgot-password" className={`${styles.button.primary} inline-block`}>
          Request a reset link
        </Link>
      </Card>
    );
  }

  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900 flex items-center justify-center">
      <div className="bg-white dark:bg-gray-800 p-8 rounded-lg shadow-lg w-full max-w-md">
        <h2 className="text-2xl font-bold mb-2 text-center text-gray-900 dark:text-gray-100">
          {step.type === "invite" ? "Welcome to Subtract" : "Choose a new password"}
        </h2>
        <p className="text-sm text-gray-500 dark:text-gray-400 text-center mb-6">
          For {step.email}
        </p>
        <Form method="post" className="space-y-4">
          {/* Password managers save the new password under this email. */}
          <input type="hidden" name="email" autoComplete="username" value={step.email} readOnly />

          {step.type === "invite" && (
            <div>
              <label htmlFor="name" className={formStyles.label}>
                Full Name
              </label>
              <input
                type="text"
                id="name"
                name="name"
                required
                autoComplete="name"
                className={formStyles.input}
                placeholder="Jane Doe"
              />
            </div>
          )}

          <div>
            <label htmlFor="password" className={formStyles.label}>
              Password
            </label>
            <input
              type="password"
              id="password"
              name="password"
              required
              minLength={PASSWORD_MIN_LENGTH}
              autoComplete="new-password"
              className={formStyles.input}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <div className="mt-1 flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
              <span>Must be at least {PASSWORD_MIN_LENGTH} characters.</span>
              <span
                className={
                  normalizedPassword.length === 0
                    ? "text-gray-400 dark:text-gray-500"
                    : checks.hasMinimumLength
                    ? "text-green-700 dark:text-green-400"
                    : "text-gray-500 dark:text-gray-400"
                }
              >
                {normalizedPassword.length} / {PASSWORD_MIN_LENGTH}
              </span>
            </div>
            <div className="mt-2 space-y-1 text-xs" aria-live="polite">
              <p
                className={
                  checks.hasMinimumLength
                    ? "text-green-700 dark:text-green-400"
                    : "text-gray-600 dark:text-gray-400"
                }
              >
                {checks.hasMinimumLength ? "✓" : "•"} At least {PASSWORD_MIN_LENGTH} characters
              </p>
              {overLengthWarning && (
                <p className="text-red-600 dark:text-red-400">
                  Password must be 128 characters or fewer ({normalizedPassword.length} / 128)
                </p>
              )}
              {isCheckingPassword && (
                <p className="text-gray-600 dark:text-gray-400">
                  Checking breached-password database...
                </p>
              )}
              {passwordCheckData?.warning && (
                <p className="text-amber-700 dark:text-amber-400">{passwordCheckData.warning}</p>
              )}
              {passwordCheckData &&
                passwordCheckData.hibpChecked &&
                !passwordCheckData.isPwned &&
                !passwordCheckData.warning && (
                  <p className="text-green-700 dark:text-green-400">
                    Password was not found in known breach data.
                  </p>
                )}
              {passwordCheckData?.isPwned && passwordCheckData.pwnedCount > 0 && (
                <p className="text-amber-700 dark:text-amber-400">
                  Found in breach data {passwordCheckData.pwnedCount.toLocaleString()} times.
                </p>
              )}
            </div>
          </div>

          <div>
            <label htmlFor="confirm_password" className={formStyles.label}>
              Confirm Password
            </label>
            <input
              type="password"
              id="confirm_password"
              name="confirm_password"
              required
              minLength={PASSWORD_MIN_LENGTH}
              autoComplete="new-password"
              className={formStyles.input}
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
            />
          </div>

          {step.needsCode && (
            <div>
              <label htmlFor="code" className={formStyles.label}>
                Authenticator code
              </label>
              <input
                type="text"
                id="code"
                name="code"
                required
                inputMode="numeric"
                autoComplete="one-time-code"
                className={formStyles.input}
              />
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Lost your authenticator? Contact your administrator.
              </p>
            </div>
          )}

          {submitError && (
            <div role="alert" className="text-red-600 dark:text-red-400 text-sm">
              {submitError}
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting}
            className={`${styles.button.primary} w-full`}
          >
            {isSubmitting ? "Saving..." : "Save password"}
          </button>
        </Form>
      </div>
    </div>
  );
}
