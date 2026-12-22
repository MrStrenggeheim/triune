// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu";

it("tracks pointer and keyboard navigation without replacing picker capture handlers", () => {
  const onMove = vi.fn();
  render(
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent onPointerMoveCapture={onMove}>
        <DropdownMenuItem>First</DropdownMenuItem>
        <DropdownMenuCheckboxItem checked>Second</DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  fireEvent.pointerDown(screen.getByRole("button"), { button: 0, pointerType: "mouse" });
  const menu = screen.getByRole("menu");
  expect(menu).toHaveAttribute("data-dropdown-pointer");
  fireEvent.keyDown(menu, { key: "ArrowDown" });
  expect(menu).not.toHaveAttribute("data-dropdown-pointer");
  const checked = screen.getByRole("menuitemcheckbox");
  fireEvent.pointerMove(checked, { pointerType: "mouse" });
  expect(onMove).toHaveBeenCalledOnce();
  expect(menu).toHaveAttribute("data-dropdown-pointer");
  expect(checked).not.toHaveClass("bg-muted");
});
