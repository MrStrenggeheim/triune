// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { forwardRef, type ComponentProps } from "react";
import { XIcon } from "lucide-react";
import { HeaderActionButton } from "./HeaderActionButton";
import { cn } from "@/lib/utils";
import { InputGroupButton } from "@/components/ui/input-group";

export type CloseButtonProps = ComponentProps<typeof HeaderActionButton> & {
  placement?: "header" | "input";
};

export const CloseButton = forwardRef<HTMLButtonElement, CloseButtonProps>(function CloseButton(
  {
    children,
    className,
    size = "icon-xs",
    variant = "ghost",
    placement = "header",
    type = "button",
    tooltip = false,
    "aria-label": label = "Close",
    ...props
  },
  ref,
) {
  const Control = placement === "input" ? InputGroupButton : HeaderActionButton;
  return (
    <Control
      {...props}
      ref={ref}
      type={type}
      size={size}
      variant={variant}
      tooltip={tooltip}
      aria-label={label}
      data-close-button=""
      className={cn(placement === "header" && "close-control-button", className)}
    >
      {children ?? <XIcon aria-hidden="true" />}
    </Control>
  );
});
