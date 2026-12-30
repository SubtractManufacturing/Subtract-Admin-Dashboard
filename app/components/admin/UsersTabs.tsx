import { Link } from "@remix-run/react";

const tabs = [
  { key: "staff", title: "Staff", to: "/admin/users" },
  { key: "portal", title: "Portal users", to: "/admin/users/portal" },
  { key: "invitations", title: "Invitations", to: "/admin/users/invitations" },
] as const;

export default function UsersTabs({
  current,
}: {
  current: (typeof tabs)[number]["key"];
}) {
  return (
    <nav
      aria-label="Users"
      className="mb-6 flex gap-6 overflow-x-auto border-b border-gray-200 text-sm dark:border-slate-700"
    >
      {tabs.map(({ key, title, to }) => (
        <Link
          key={key}
          to={to}
          aria-current={current === key ? "page" : undefined}
          className={`whitespace-nowrap border-b-2 pb-3 font-medium no-underline ${
            current === key
              ? "border-[#840606] text-[#840606] dark:border-red-400 dark:text-red-400"
              : "border-transparent text-gray-500 hover:border-gray-300 dark:text-gray-400"
          }`}
        >
          {title}
        </Link>
      ))}
    </nav>
  );
}
