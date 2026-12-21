import { Ellipsis } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Action = { label: string; run: () => void; danger?: boolean };

export function RecordMenu({ name, actions, disabled }: {
  name: string;
  actions: (Action | false)[];
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <div ref={root} className="relative -mr-2">
      <button
        ref={trigger}
        type="button"
        aria-label={`Actions for ${name}`}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        className="record-menu-trigger flex size-10 items-center justify-center rounded-md text-gray-600 hover:bg-gray-100 aria-expanded:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700 dark:aria-expanded:bg-gray-700"
      >
        <Ellipsis size={20} aria-hidden="true" />
      </button>
      {open && <div
        ref={menu => {
          if (!menu || !trigger.current) return;
          const rect = trigger.current.getBoundingClientRect();
          const above = window.innerHeight - rect.bottom < menu.offsetHeight + 8 && rect.top > menu.offsetHeight + 70;
          menu.style.bottom = above ? "100%" : "";
          menu.style.top = above ? "" : "100%";
          if (!menu.contains(document.activeElement)) menu.querySelector("button")?.focus({ preventScroll: true });
        }}
        className="absolute right-0 z-30 w-52 rounded-lg border border-gray-200 bg-white p-1 shadow-lg dark:border-gray-600 dark:bg-gray-800"
      >
        {actions.map(action => action && (
          <button
            key={action.label}
            onKeyDown={event => {
              if (event.key === "Escape") {
                event.stopPropagation();
                close();
              }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const items = Array.from(event.currentTarget.parentElement!.querySelectorAll("button"));
                const next = items.indexOf(event.target as HTMLButtonElement) + (event.key === "ArrowDown" ? 1 : -1);
                items[(next + items.length) % items.length].focus();
              }
            }}
            type="button"
            onClick={() => { close(); action.run(); }}
            className={`block w-full rounded-md px-3 py-2.5 text-left text-sm hover:bg-gray-100 focus-visible:bg-gray-100 dark:hover:bg-gray-700 dark:focus-visible:bg-gray-700 ${action.danger ? "mt-1 border-t border-gray-200 text-red-700 dark:border-gray-600 dark:text-red-300" : "text-gray-900 dark:text-gray-100"}`}
          >
            {action.label}
          </button>
        ))}
      </div>}
    </div>
  );
}
