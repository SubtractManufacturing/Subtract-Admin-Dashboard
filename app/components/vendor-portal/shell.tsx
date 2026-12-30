import type { HeadersFunction } from "@remix-run/node";
import { isRouteErrorResponse, Link, useRouteError } from "@remix-run/react";
import { Bell } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import type { View } from "~/lib/vendor-portal/types";
import wordmark from "~/assets/images/subtract-wordmark-white.svg";
import { AccountChip, type PortalAccount } from "./AccountChip";
import styles from "./portal.css?url";

export const links = () => [{ rel: "stylesheet", href: styles }];
// Remix keeps Set-Cookie itself but drops an error's other headers.
export const headers: HeadersFunction = ({ errorHeaders }) => {
  const clear = errorHeaders?.get("Clear-Site-Data");
  return {
    "Cache-Control": "private, no-store",
    "X-Robots-Tag": "noindex",
    ...(clear && { "Clear-Site-Data": clear }),
  };
};
export const titles = {
  board: "Job board",
  current: "Current jobs",
  past: "Past jobs",
};

export { useReservationRefresh } from "~/hooks/useReservationRefresh";

// Replaces the page, including when a refresh finds that access has ended. Full
// page loads drop whatever this tab still holds. Only the portal returns 403.
export function ErrorBoundary() {
  const error = useRouteError();
  const ended = isRouteErrorResponse(error) && error.status === 403;
  return (
    <main className="vp p-8">
      <h1>
        {ended ? "You don’t have access to this account" : "Page unavailable"}
      </h1>
      <a href={ended ? "/portal/accounts" : "/"} className="underline">
        {ended ? "Choose another account" : "Return home"}
      </a>
    </main>
  );
}

// Browsers can restore a page from memory after sign-out or an account switch.
function useFreshPage(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, [enabled]);
}
export function Shell({
  vendor,
  source,
  profile,
  view,
  unread = 0,
  children,
}: PortalAccount & {
  view: View | "notifications";
  unread?: number;
  children: ReactNode;
}) {
  useFreshPage(source === "portal");
  return (
    <div className="vp">
      <header>
        <div className="wrap mast">
          <img src={wordmark} width="166" alt="Subtract" />
          <nav aria-label="Jobs">
            {Object.entries(titles).map(([key, label]) => (
              <Link
                key={key}
                aria-current={key === view ? "page" : undefined}
                to={"/v/" + vendor.id + "/" + key}
              >
                {label}
              </Link>
            ))}
          </nav>
          <Link
            className="notification-bell"
            to={"/v/" + vendor.id + "/notifications"}
            aria-current={view === "notifications" ? "page" : undefined}
            aria-label={
              unread ? "Notifications, " + unread + " unread" : "Notifications"
            }
          >
            <Bell size={21} aria-hidden />
            {unread > 0 && <span>{unread > 99 ? "99+" : unread}</span>}
          </Link>
          <AccountChip vendor={vendor} source={source} profile={profile} />
        </div>
      </header>
      <main className="wrap">{children}</main>
    </div>
  );
}
