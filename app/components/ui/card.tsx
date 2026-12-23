import * as React from "react";
import { cn } from "~/lib/utils";
export const Card = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      "rounded-xl border border-[var(--edge)] bg-[var(--paper)] text-[color:var(--ink)] shadow-sm",
      className,
    )}
    {...props}
  />
));
Card.displayName = "Card";
