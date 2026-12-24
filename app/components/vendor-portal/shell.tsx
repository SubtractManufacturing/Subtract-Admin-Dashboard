import { Link } from "@remix-run/react";
import type { ReactNode } from "react";
import type { View } from "~/lib/vendor-portal/types";
import wordmark from "~/assets/images/subtract-wordmark-white.svg";
import { AccountChip, type PortalAccount } from "./AccountChip";
import styles from "./portal.css?url";

export const links = () => [{ rel: "stylesheet", href: styles }];
export const headers = () => ({
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex",
});
export const titles = {
  board: "Job board",
  current: "Current jobs",
  past: "Past jobs",
};

export { useReservationRefresh } from "~/hooks/useReservationRefresh";

export function ErrorBoundary() {
  return (
    <main className="vp p-8">
      <h1>Page unavailable</h1>
      <Link to="/vendors" className="underline">
        Back to vendors
      </Link>
    </main>
  );
}
export function Shell({
  vendor,
  profile,
  view,
  children,
}: PortalAccount & {
  view: View;
  children: ReactNode;
}) {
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
          <AccountChip vendor={vendor} profile={profile} />
        </div>
      </header>
      <main className="wrap">{children}</main>
    </div>
  );
}
