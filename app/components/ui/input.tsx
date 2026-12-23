import * as React from "react";
import { cn } from "~/lib/utils";

export const Input = React.forwardRef<
  HTMLInputElement,
  React.ComponentProps<"input">
>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    className={cn(
      "flex h-10 min-w-0 rounded-md border border-[var(--edge)] bg-[var(--paper)] px-3 text-base placeholder:text-[color:var(--muted)]",
      className,
    )}
    {...props}
  />
));
Input.displayName = "Input";
