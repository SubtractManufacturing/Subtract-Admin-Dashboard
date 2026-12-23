import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "~/lib/utils";
const buttonVariants = cva(
  "inline-flex items-center justify-center whitespace-nowrap gap-2 rounded-md font-semibold text-[15px] disabled:opacity-50 disabled:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-[var(--action)] text-white hover:brightness-110",
        outline:
          "border border-[var(--edge)] bg-[var(--paper)] hover:bg-[var(--soft)]",
        ghost: "hover:bg-[var(--soft)]",
        link: "text-[color:var(--link)] hover:underline",
      },
      size: { default: "h-10 px-4", icon: "h-11 w-11", sm: "h-10 px-2.5" },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);
interface ButtonProps
  extends
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        ref={ref}
        className={cn(buttonVariants({ variant, size, className }))}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";
