// Modified for Triune; inherited notices remain applicable.
import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import { DropdownMenuSubContent } from "@/components/ui/dropdown-menu";

export const CONFIG_SUBMENU_WIDTH_REM = 13.75;
export const CONFIG_SUBMENU_SIDE_OFFSET = -4;
const CONFIG_SUBMENU_CLASS_NAME =
  "composer-agent-menu composer-agent-config-menu max-h-[min(clamp(20rem,40vh,36rem),var(--radix-dropdown-menu-content-available-height))] max-w-[calc(100vw-2rem)] overflow-y-auto p-2";

export const PickerInteractionContext = createContext<{
  pointerInteraction: boolean;
  showInitialSelection: boolean;
  onPointerInteraction: () => void;
  onKeyboardInteraction: () => void;
  closeMenu: () => void;
} | null>(null);

export function useMenuInteractionProps(configOpen = false) {
  const interaction = useContext(PickerInteractionContext);
  if (!interaction) return {};
  return {
    "data-input-method": interaction.pointerInteraction ? "pointer" : "keyboard",
    "data-initial-selection": interaction.showInitialSelection || undefined,
    onPointerEnter: interaction.onPointerInteraction,
    onPointerLeave: interaction.onPointerInteraction,
    onPointerDownCapture: interaction.onPointerInteraction,
    onPointerMoveCapture: (event: SyntheticEvent<HTMLElement>) => {
      interaction.onPointerInteraction();
      if (configOpen && event.currentTarget.contains(event.target as Node)) event.preventDefault();
    },
    onKeyDownCapture: (event: KeyboardEvent<HTMLElement>) => {
      interaction.onKeyboardInteraction();
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        interaction.closeMenu();
      }
    },
  };
}

function focusSelectedMenuItem(content: HTMLElement): void {
  const items = Array.from(
    content.querySelectorAll<HTMLElement>(
      '[role="menuitemcheckbox"]:not([data-disabled]), [role="menuitem"]:not([data-disabled]):not([aria-disabled="true"])',
    ),
  ).filter((item) => item.closest('[role="menu"]') === content);
  const selected =
    items.find(
      (item) => item.getAttribute("aria-checked") === "true" || item.dataset.active === "true",
    ) ?? items[0];
  selected?.focus();
}

export function HarnessPickerSubContent({
  className,
  style,
  focusSelected = false,
  onSelectedFocus,
  ...props
}: ComponentProps<typeof DropdownMenuSubContent> & {
  focusSelected?: boolean;
  onSelectedFocus?: () => void;
}) {
  const interactionProps = useMenuInteractionProps();
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!focusSelected || !content) return;
    focusSelectedMenuItem(content);
    if (content.contains(content.ownerDocument.activeElement)) onSelectedFocus?.();
  }, [content, focusSelected, onSelectedFocus]);
  return (
    <DropdownMenuSubContent
      className={className ?? CONFIG_SUBMENU_CLASS_NAME}
      style={
        className === undefined ? { width: `${CONFIG_SUBMENU_WIDTH_REM}rem`, ...style } : style
      }
      sideOffset={CONFIG_SUBMENU_SIDE_OFFSET}
      {...props}
      {...interactionProps}
      ref={setContent}
    />
  );
}
