"use client";

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import "./input-group.css";

function InputGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="input-group"
      role="group"
      className={cn(
        "group/input-group relative flex h-8 w-full min-w-0 items-center rounded-(--input-group-radius) border-(length:--input-group-border-width) border-input transition-colors outline-none in-data-[slot=combobox-content]:focus-within:border-inherit in-data-[slot=combobox-content]:focus-within:ring-0 has-[input:disabled,textarea:disabled]:bg-input/50 has-[input:disabled,textarea:disabled]:opacity-50 has-[[data-slot=input-group-control]:focus-visible]:border-ring has-[[data-slot=input-group-control]:focus-visible]:ring-control-focus has-[[data-slot=input-group-control]:focus-visible]:ring-ring/12 has-[[data-slot][aria-invalid=true]]:border-destructive has-[[data-slot][aria-invalid=true]]:ring-3 has-[[data-slot][aria-invalid=true]]:ring-destructive/20 has-[>[data-align=block-end]]:h-auto has-[>[data-align=block-end]]:flex-col has-[>[data-align=block-start]]:h-auto has-[>[data-align=block-start]]:flex-col has-[>textarea]:h-auto dark:bg-input/30 dark:has-[input:disabled,textarea:disabled]:bg-input/80 dark:has-[[data-slot][aria-invalid=true]]:ring-destructive/40 has-[>[data-align=block-end]]:[&>input]:pt-3 has-[>[data-align=block-start]]:[&>input]:pb-3 has-[>[data-align=inline-end]]:[&>input]:pr-1.5 has-[>[data-align=inline-start]]:[&>input]:pl-1.5",
        "has-[>[data-input-group-actions]]:h-auto has-[>[data-input-group-actions]]:[&>[data-slot=input-group-control]]:h-auto has-[>[data-input-group-actions]]:[&>[data-slot=input-group-control]]:self-stretch",
        className,
      )}
      {...props}
    />
  );
}

const inputGroupAddonVariants = cva(
  "flex h-auto cursor-text items-center justify-center gap-2 py-1.5 text-ui font-medium text-muted-foreground select-none group-data-[disabled=true]/input-group:opacity-50 [&>kbd]:rounded-[calc(var(--radius)-5px)] [&>svg:not([class*='size-'])]:size-4",
  {
    variants: {
      align: {
        "inline-start": "order-first pl-2 has-[>button]:ml-[-0.3rem] has-[>kbd]:ml-[-0.15rem]",
        "inline-end": "order-last pr-2 has-[>button]:mr-[-0.3rem] has-[>kbd]:mr-[-0.15rem]",
        "block-start":
          "order-first w-full justify-start px-2.5 pt-2 [.border-b]:pb-2 [:where([data-slot=input-group]):has(>input)_&]:pt-2",
        "block-end":
          "order-last w-full justify-start px-2.5 pb-2 [.border-t]:pt-2 [:where([data-slot=input-group]):has(>input)_&]:pb-2",
      },
    },
    defaultVariants: {
      align: "inline-start",
    },
  },
);

function InputGroupAddon({
  className,
  align = "inline-start",
  actions = false,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof inputGroupAddonVariants> & { actions?: boolean }) {
  return (
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align}
      data-input-group-actions={actions || undefined}
      className={cn(
        actions
          ? cn(
              "flex shrink-0 items-center gap-0.5 p-(--input-group-action-inset) text-muted-foreground",
              align === "inline-end" ? "order-last" : "order-first",
            )
          : inputGroupAddonVariants({ align }),
        className,
      )}
      onClick={(e) => {
        if (e.target instanceof Element && e.target.closest("button, a, input, select, textarea")) {
          return;
        }
        e.currentTarget.parentElement?.querySelector<HTMLElement>("input, textarea")?.focus();
      }}
      {...props}
    />
  );
}

const InputGroupButton = React.forwardRef<HTMLButtonElement, React.ComponentProps<typeof Button>>(
  function InputGroupButton(
    { className, type = "button", variant = "ghost", size = "icon-xs", ...props },
    ref,
  ) {
    return (
      <Button
        ref={ref}
        type={type}
        size={size}
        variant={variant}
        className={cn(
          "rounded-[max(0px,calc(var(--input-group-radius)_-_var(--input-group-border-width)_-_var(--input-group-action-inset)))] pointer-coarse:min-h-11 pointer-coarse:min-w-11",
          props.iconFeedback === "accent-stroke"
            ? "text-muted-foreground"
            : "aria-pressed:bg-[var(--workspace-control-active)] aria-pressed:text-foreground",
          className,
        )}
        {...props}
      />
    );
  },
);

function InputGroupText({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "flex items-center gap-2 text-ui text-muted-foreground [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    />
  );
}

const InputGroupInput = React.forwardRef<HTMLInputElement, React.ComponentProps<typeof Input>>(
  function InputGroupInput({ className, ...props }, ref) {
    return (
      <Input
        ref={ref}
        data-slot="input-group-control"
        className={cn(
          "flex-1 rounded-none border-0 bg-transparent shadow-none ring-0 focus-visible:ring-0 disabled:bg-transparent aria-invalid:ring-0 dark:bg-transparent dark:disabled:bg-transparent",
          className,
        )}
        {...props}
      />
    );
  },
);

function InputGroupTextarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <Textarea
      data-slot="input-group-control"
      className={cn(
        "flex-1 resize-none rounded-none border-0 bg-transparent py-2 shadow-none ring-0 focus-visible:ring-0 disabled:bg-transparent aria-invalid:ring-0 dark:bg-transparent dark:disabled:bg-transparent",
        className,
      )}
      {...props}
    />
  );
}

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupInput,
  InputGroupTextarea,
};
