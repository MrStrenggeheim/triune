// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CaseSensitiveIcon } from "lucide-react";
import { createRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "./input-group";

afterEach(cleanup);

// TRIUNE-FULL-AUDIT-22bbca1982b62e
it.skip("keeps an inline toggle independent of text input and form submission", () => {
  const submit = vi.fn((event) => event.preventDefault());
  const input = createRef<HTMLInputElement>();

  function Fixture() {
    const [pressed, setPressed] = useState(false);
    return (
      <form onSubmit={submit}>
        <InputGroup>
          <InputGroupInput ref={input} aria-label="Search text" defaultValue="work" />
          <InputGroupAddon align="inline-end" actions aria-label="Search options">
            <InputGroupButton
              aria-label="Match case"
              aria-pressed={pressed}
              onClick={() => setPressed(!pressed)}
            >
              <CaseSensitiveIcon aria-hidden />
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      </form>
    );
  }

  render(<Fixture />);
  const field = screen.getByRole("textbox", { name: "Search text" });
  const action = screen.getByRole("button", { name: "Match case", pressed: false });
  expect(input.current).toBe(field);
  expect(action).toHaveAttribute("data-size", "icon-xs");
  expect(action).toHaveAttribute("data-variant", "ghost");

  fireEvent.click(action);
  expect(action).toHaveAttribute("aria-pressed", "true");
  expect(action).toHaveAttribute("data-variant", "ghost");
  expect(action).toHaveClass("aria-pressed:bg-[var(--workspace-control-active)]");
  expect(field).toHaveValue("work");
  expect(submit).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("group", { name: "Search options" }));
  expect(field).toHaveFocus();
});
