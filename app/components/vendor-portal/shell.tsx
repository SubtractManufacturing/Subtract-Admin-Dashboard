import { Link } from "@remix-run/react";
import { Moon, Sun } from "lucide-react";
import type { ReactNode } from "react";
import { useTheme } from "~/contexts/ThemeContext";
import type { View } from "~/lib/vendor-portal/types";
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
  view,
  children,
}: {
  vendor: { id: string; name: string };
  view: View;
  children: ReactNode;
}) {
  const { theme, toggleTheme } = useTheme();
  return (
    <div className="vp">
      <div className="preview-bar">
        <div className="wrap flex items-center justify-between gap-3">
          <span>
            Viewing as <strong>{vendor.name}</strong> · Dev preview
          </span>
          <Link
            className="underline font-semibold"
            to={"/vendors/" + vendor.id}
          >
            Exit
          </Link>
        </div>
      </div>
      <header>
        <div className="wrap mast">
          <img src="/subtract-logo.png" width="62" alt="Subtract" />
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
          <button
            className="theme"
            aria-label={
              "Switch to " + (theme === "light" ? "dark" : "light") + " mode"
            }
            onClick={toggleTheme}
          >
            {theme === "light" ? <Moon size={18} /> : <Sun size={18} />}
          </button>
        </div>
      </header>
      <main className="wrap">{children}</main>
    </div>
  );
}
