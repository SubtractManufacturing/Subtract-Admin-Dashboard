import * as React from "react";
import * as Primitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "~/lib/utils";
import { Button } from "./button";
export const Dialog = Primitive.Root;
export const DialogTitle = Primitive.Title;
export const DialogDescription = Primitive.Description;
export const DialogContent = React.forwardRef<
  React.ElementRef<typeof Primitive.Content>,
  React.ComponentPropsWithoutRef<typeof Primitive.Content> & {
    closeLabel?: string;
  }
>(({ className, children, closeLabel = "Close viewer", ...props }, ref) => (
  <Primitive.Portal>
    <Primitive.Overlay className="fixed inset-0 z-40 bg-black/60" />
    <Primitive.Content
      ref={ref}
      className={cn(
        "fixed z-50 left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 shadow-xl",
        className,
      )}
      {...props}
    >
      {children}
      <Primitive.Close asChild>
        <Button
          className="absolute top-2 right-2"
          variant="ghost"
          size="icon"
          aria-label={closeLabel}
        >
          <X size={22} />
        </Button>
      </Primitive.Close>
    </Primitive.Content>
  </Primitive.Portal>
));
DialogContent.displayName = "DialogContent";
