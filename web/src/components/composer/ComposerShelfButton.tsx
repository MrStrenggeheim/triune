// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { forwardRef, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";

/** Keep the compact face centered inside the shelf's responsive input target. */
export const ComposerShelfButton = forwardRef<
  HTMLButtonElement,
  Omit<ComponentProps<typeof Button>, "asChild" | "loading">
>(function ComposerShelfButton({ children, ...props }, ref) {
  return (
    <Button ref={ref} type="button" variant="ghost" size="xs" {...props} menuFeedback="composer">
      <span data-composer-shelf-face="" aria-hidden="true" className="border border-transparent" />
      {children}
    </Button>
  );
});
