import { Link } from "@remix-run/react";
import { ChevronRight, Plus, Search } from "lucide-react";
import type { ReactNode } from "react";
import ViewToggle, { type ViewMode } from "./ViewToggle";

interface ListPageProps {
  title: string;
  count: number;
  addLabel: string;
  onAdd: () => void;
  query: string;
  onSearch: (query: string) => void;
  view: ViewMode;
  onViewChange: (view: ViewMode) => void;
  breadcrumbAction?: ReactNode;
  controls?: ReactNode;
  children: ReactNode;
  className?: string;
}

export default function ListPage({
  title, count, addLabel, onAdd, query, onSearch, view, onViewChange,
  breadcrumbAction, controls, children, className = "",
}: ListPageProps) {
  const attached = view === "list" && count > 0;
  const searchLabel = `Search ${title.toLowerCase()}`;

  return (
    <div className={`mx-auto max-w-[1920px] px-4 py-4 sm:px-6 lg:px-10 [&_table]:rounded-t-none ${className}`}>
      <header className="[container-type:inline-size]">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 text-[13px] leading-5 text-gray-600 dark:text-gray-300">
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5">
            <Link to="/" className="font-medium text-gray-500 hover:underline dark:text-gray-400">Dashboard</Link>
            <ChevronRight aria-hidden="true" size={13} className="text-gray-400" />
            <span aria-current="page">{title}</span>
          </nav>
          {breadcrumbAction}
        </div>
        <div className={`list-toolbar flex flex-wrap items-center gap-2.5 bg-white p-3 dark:bg-gray-800 ${
          attached ? "rounded-t-lg border-b border-gray-200 dark:border-gray-600" : "mb-3 rounded-lg"
        }`}>
          <div className="list-heading flex w-full flex-wrap items-center justify-between gap-2">
            <h1 className="flex items-baseline gap-2 text-lg font-semibold tracking-tight">
              {title}
              <span className="text-base font-medium tabular-nums text-gray-500 dark:text-gray-400">({count})</span>
            </h1>
            <button
              type="button"
              onClick={onAdd}
              className="flex items-center gap-1.5 whitespace-nowrap rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-sm font-semibold text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-300 dark:hover:bg-blue-900"
            >
              <Plus aria-hidden="true" size={16} />
              {addLabel}
            </button>
          </div>
          <div className="relative min-w-0 flex-[1_1_9rem]">
            <Search aria-hidden="true" size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 dark:text-gray-400" />
            <input
              type="search"
              aria-label={searchLabel}
              placeholder={searchLabel}
              value={query}
              onChange={(event) => onSearch(event.target.value)}
              className="w-full rounded-md border border-gray-300 bg-white py-2 pl-9 pr-2 text-sm placeholder:text-gray-500 focus:outline-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:placeholder:text-gray-400"
            />
          </div>
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2 text-[13px] font-medium text-gray-600 empty:hidden sm:gap-3 sm:text-sm dark:text-gray-300">
            {controls}
            <ViewToggle view={view} onChange={onViewChange} />
          </div>
        </div>
      </header>
      {children}
    </div>
  );
}
