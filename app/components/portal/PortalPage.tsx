import { Link, useLocation } from "@remix-run/react";
import { useEffect, useId, useState, type ComponentProps, type ReactNode } from "react";
import wordmark from "~/assets/images/subtract-wordmark-white.svg";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";

/** Page frame for the shared portal pages. `signedIn` adds the account links. */
export function PortalPage({
  title,
  signedIn = false,
  children,
}: {
  title: string;
  signedIn?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="vp">
      <header>
        <div className="wrap mast flex-wrap py-3">
          <img src={wordmark} width="166" alt="Subtract" />
          {signedIn && (
            // Full page loads drop anything the previous account left in memory.
            <div className="ml-auto flex items-center gap-5 text-[15px]">
              <a href="/portal/accounts" className="hover:underline">
                Accounts
              </a>
              <a href="/portal/profile" className="hover:underline">
                Profile
              </a>
              <form method="post" action="/portal/logout">
                <button type="submit" className="hover:underline">
                  Sign out
                </button>
              </form>
            </div>
          )}
        </div>
      </header>
      <main className="mx-auto mt-10 w-full max-w-[460px] px-4 sm:mt-16">
        <div className="grid gap-5 rounded-xl border border-[var(--edge)] bg-[var(--paper)] p-6 sm:p-8">
          <h1 className="!text-[26px]">{title}</h1>
          {children}
        </div>
      </main>
    </div>
  );
}

export function Field({
  label,
  hint,
  ...props
}: ComponentProps<"input"> & { label: string; hint?: string }) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-[15px] font-semibold">
        {label}
      </label>
      <Input
        id={id}
        aria-describedby={hint ? id + "-hint" : undefined}
        className="h-11 w-full read-only:bg-[var(--soft)] read-only:text-[color:var(--muted)]"
        {...props}
      />
      {hint && (
        <p id={id + "-hint"} className="text-sm text-[color:var(--muted)]">
          {hint}
        </p>
      )}
    </div>
  );
}

export function Submit(props: ComponentProps<typeof Button>) {
  return <Button type="submit" className="h-11 w-full" {...props} />;
}

export function TextLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="font-semibold text-[color:var(--link)] hover:underline">
      {children}
    </Link>
  );
}

export function ErrorText({ children }: { children?: ReactNode }) {
  return children ? (
    <p role="alert" className="font-semibold text-[color:var(--action)] dark:text-[#ff9999]">
      {children}
    </p>
  ) : null;
}

export function Notice({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="rounded-md bg-[var(--soft)] p-3 text-[15px]">
      {children}
    </p>
  );
}

/**
 * The token from an emailed link's fragment, which the server never sees.
 * Null until the page has read it, "" when there is none. Kept after the
 * fragment leaves the address bar so a rejected form can be corrected.
 */
export function useLinkToken(): string | null {
  const { hash } = useLocation();
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    const value = new URLSearchParams(hash.slice(1)).get("token");
    setToken((current) => value || current || "");
  }, [hash]);
  return token;
}

/** Shown while the link is read, without JavaScript, or when it has no token. */
export function LinkUnread({ token }: { token: string | null }) {
  return token === null ? (
    <>
      <p>Opening your link…</p>
      <noscript>Turn on JavaScript to use this link.</noscript>
    </>
  ) : (
    <p>Open the link in your email again. This page needs the whole link.</p>
  );
}
