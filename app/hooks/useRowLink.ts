import { useCallback } from "react";
import type { MouseEvent } from "react";
import { useNavigate } from "@remix-run/react";

function openInNewTab(href: string) {
  window.open(href, "_blank", "noopener,noreferrer");
}

/**
 * True when the user has text selected, e.g. a click that ended a drag-select
 * inside a row. Row click handlers should bail so copying text doesn't navigate.
 */
export function hasTextSelection(): boolean {
  return !!window.getSelection()?.toString();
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
 * A plain click that ends a text selection does nothing, so users can still
 * select and copy row text.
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
        if (hasTextSelection()) return;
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
