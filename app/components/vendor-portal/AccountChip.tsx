import { Link } from "@remix-run/react";
import {
  ArrowLeftRight,
  Building2,
  ChevronDown,
  LogOut,
  Moon,
  Sun,
  Undo2,
  UserRound,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTheme } from "~/contexts/ThemeContext";

export type PortalAccount = {
  vendor: { id: string; name: string };
  /** `staff` is the Dev preview. `portal` is a signed-in shop member. */
  source: "staff" | "portal";
  /** `canSwitchAccount` is set for shop members, never in the Dev preview. */
  profile: { name: string; email: string; canSwitchAccount?: boolean };
};

export function AccountChip({ vendor, source, profile }: PortalAccount) {
  const portal = source === "portal";
  const { theme, toggleTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const identity = profile.name || profile.email || "My account";
  const initials = identity
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0])
    .join("");

  useEffect(() => {
    if (!open) return;
    function outside(event: Event) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    }
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  return (
    <div className="account" ref={root}>
      <button
        ref={trigger}
        className="account-chip"
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`Account for ${identity}, ${portal ? "" : "viewing as "}${vendor.name}`}
        onClick={() => setOpen(!open)}
      >
        <span className="account-initials">{initials.toUpperCase()}</span>
        <span className="min-w-0 text-left">
          <strong className="block truncate">{identity}</strong>
          <span className="block truncate text-slate-300">{vendor.name}</span>
        </span>
        <ChevronDown size={16} className="shrink-0" />
      </button>
      {open && (
        <div className="account-panel" id={panelId}>
          {/* Plain links load a new page, which drops this account's data. */}
          {portal ? (
            <>
              <a href="/portal/profile">
                <UserRound /> My profile
              </a>
              {profile.canSwitchAccount && (
                <a href="/portal/accounts">
                  <ArrowLeftRight /> Switch account
                </a>
              )}
            </>
          ) : (
            <>
              <div className="account-preview">
                <span>Dev preview</span>
                <p>
                  Viewing as <strong>{vendor.name}</strong>
                </p>
              </div>
              <details>
                <summary>
                  <UserRound /> My profile <ChevronDown />
                </summary>
                <div>
                  {profile.name && <strong>{profile.name}</strong>}
                  <p>{profile.email || "No email on file"}</p>
                </div>
              </details>
              <details>
                <summary>
                  <Building2 /> Vendor record <ChevronDown />
                </summary>
                <div>
                  <strong>{vendor.name}</strong>
                  <p>Active vendor account</p>
                  <p>Account ID</p>
                  <code>{vendor.id}</code>
                </div>
              </details>
            </>
          )}
          <button type="button" onClick={toggleTheme}>
            {theme === "light" ? <Moon /> : <Sun />}
            Switch to {theme === "light" ? "dark" : "light"} mode
          </button>
          {!portal && (
            <Link to={"/vendors/" + vendor.id}>
              <Undo2 /> Exit preview
            </Link>
          )}
          <form method="post" action={portal ? "/portal/logout" : "/logout"}>
            <button type="submit">
              <LogOut /> Log out
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
