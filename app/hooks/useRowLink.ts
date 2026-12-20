import { useCallback } from "react";
import type { MouseEvent } from "react";
import { useNavigate } from "@remix-run/react";

function openInNewTab(href: string) {
  window.open(href, "_blank", "noopener,noreferrer");
}

/**
 * Makes a whole table row (or card) act as a link to `href`:
 * - left click navigates
 * - ctrl/cmd + click or middle click opens the target in a new tab
 *
 * Spread the returned props onto the row element:
 *   const rowLink = useRowLink();
 *   <tr {...rowLink(`/orders/${order.orderNumber}`)} className="cursor-pointer ...">
 *
 * Interactive children (buttons, links) should call `e.stopPropagation()` or
 * `e.preventDefault()` so their own click doesn't also trigger the row.
 */
export function useRowLink() {
  const navigate = useNavigate();

  return useCallback(
    (href: string) => ({
      // Suppress the browser's middle-click autoscroll so onAuxClick can open a tab.
      onMouseDown: (e: MouseEvent<HTMLElement>) => {
        if (e.button === 1) e.preventDefault();
      },
      onClick: (e: MouseEvent<HTMLElement>) => {
        if (e.defaultPrevented || e.button !== 0) return;
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault();
          openInNewTab(href);
          return;
        }
        navigate(href);
      },
      onAuxClick: (e: MouseEvent<HTMLElement>) => {
        if (e.defaultPrevented || e.button !== 1) return;
        e.preventDefault();
        openInNewTab(href);
      },
    }),
    [navigate],
  );
}
