import type { KeyboardEvent } from "react";

const controls =
  ':is([role^="menuitem"], input:not([type="hidden"]), button):not([disabled], [data-disabled], [aria-disabled="true"])';

/** Radix treats the entire menu as one list and consumes Tab, including inside search. */
export function navigateConfigColumns(event: KeyboardEvent<HTMLElement>) {
  const { currentTarget: menu, key, target } = event;
  if (
    !(target instanceof HTMLElement) ||
    event.nativeEvent.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey
  )
    return;
  const column = target.closest<HTMLElement>("[data-config-column]");
  const editing = target instanceof HTMLInputElement;
  let next: HTMLElement | undefined;
  if (key === "Tab") {
    const items = Array.from(menu.querySelectorAll<HTMLElement>(controls));
    const step = event.shiftKey ? -1 : 1;
    next = items[(items.indexOf(target) + step + items.length) % items.length];
  } else if (column && !editing && (key === "ArrowLeft" || key === "ArrowRight")) {
    const columns = Array.from(menu.querySelectorAll<HTMLElement>("[data-config-column]")).filter(
      (item) => item.querySelector(controls),
    );
    const sibling = columns[columns.indexOf(column) + (key === "ArrowRight" ? 1 : -1)];
    next =
      sibling?.querySelector<HTMLElement>('[aria-checked="true"]:not([data-disabled])') ??
      sibling?.querySelector<HTMLElement>(controls) ??
      undefined;
  } else if (
    column &&
    (key === "ArrowDown" || key === "ArrowUp" || (!editing && (key === "Home" || key === "End")))
  ) {
    const items = Array.from(column.querySelectorAll<HTMLElement>(controls));
    const step = key === "ArrowDown" ? 1 : -1;
    next =
      key === "Home"
        ? items[0]
        : key === "End"
          ? items.at(-1)
          : items[(items.indexOf(target) + step + items.length) % items.length];
  } else if (editing) {
    // Keep text entry and caret movement out of menu typeahead.
    event.stopPropagation();
  }
  if (next) {
    event.preventDefault();
    event.stopPropagation();
    next.focus();
  }
}
