// Modified for Triune.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALT_KEY, ARIA_MOD_KEY, MOD_KEY } from "@/components/KeyboardShortcut";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ViewModeMenuItems, ViewModeToggle } from "./ViewModeToggle";
import {
  TerminalFirstContextProvider,
  type TerminalFirstContextValue,
} from "./TerminalFirstContext";

const { isMobileMock } = vi.hoisted(() => ({ isMobileMock: vi.fn(() => false) }));
vi.mock("@/hooks/useIsMobileViewport", () => ({
  useIsMobileViewport: () => isMobileMock(),
}));

function makeCtx(overrides: Partial<TerminalFirstContextValue> = {}): TerminalFirstContextValue {
  return {
    isClaudeNative: true,
    isNativeWrapper: true,
    isTerminalFirst: true,
    isShellView: false,
    view: "chat",
    terminalViewKey: null,
    setView: vi.fn(),
    terminalsAvailable: true,
    terminalStartingUp: false,
    ...overrides,
  };
}

function renderToggle(ctx: TerminalFirstContextValue | null) {
  return render(
    <TooltipProvider>
      {ctx ? (
        <TerminalFirstContextProvider value={ctx}>
          <ViewModeToggle />
        </TerminalFirstContextProvider>
      ) : (
        <ViewModeToggle />
      )}
    </TooltipProvider>,
  );
}

/** The Chat segment — icon-only, so it's addressed by its accessible name. */
function chatSegment() {
  return screen.getByRole("button", { name: /^chat view$/i });
}

/** The Terminal segment. Its name doubles as the starting-up explanation. */
function terminalSegment() {
  return screen.getByRole("button", { name: /^terminal (view|is starting up…)$/i });
}

/** Renders the menu-items variant inside an open dropdown so the items mount. */
function renderMenuItems(ctx: TerminalFirstContextValue | null) {
  return render(
    <TooltipProvider>
      <DropdownMenu open>
        <DropdownMenuContent>
          {ctx ? (
            <TerminalFirstContextProvider value={ctx}>
              <ViewModeMenuItems />
            </TerminalFirstContextProvider>
          ) : (
            <ViewModeMenuItems />
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </TooltipProvider>,
  );
}

beforeEach(() => {
  isMobileMock.mockReturnValue(false);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ViewModeToggle", () => {
  // TRIUNE-FULL-AUDIT-c110f33a500f1d
  it.skip("renders both segments for terminal-first sessions", () => {
    renderToggle(makeCtx());
    expect(screen.getByRole("group", { name: /switch between chat and terminal/i })).toBeVisible();
    expect(chatSegment()).toBeVisible();
    expect(terminalSegment()).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-242da9028dce59
  it.skip("renders nothing for a non-terminal-first session", () => {
    const { container } = renderToggle(makeCtx({ isTerminalFirst: false }));
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-ed66243ea94d64
  it.skip("renders nothing on mobile — the switch folds into the header kebab", () => {
    isMobileMock.mockReturnValue(true);
    const { container } = renderToggle(makeCtx());
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-31a2fc82cb120d
  it.skip("renders nothing outside a provider", () => {
    const { container } = renderToggle(null);
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-df284fc8b5d8f3
  it.skip("renders nothing while a shell owns the main view (isShellView)", () => {
    const { container } = renderToggle(makeCtx({ isShellView: true, view: "terminal" }));
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-30969171ef3bc0
  it.skip("renders in the iOS shell — the header is the switcher's one placement", () => {
    // The native bottom pill below the composer is retired; iOS gets the same
    // header toggle as the web UI.
    (window as unknown as Record<string, unknown>).triuneNative = { kind: "ios" };
    try {
      renderToggle(makeCtx());
      expect(screen.getByTestId("view-mode-toggle")).toBeVisible();
    } finally {
      delete (window as unknown as Record<string, unknown>).triuneNative;
    }
  });

  // TRIUNE-FULL-AUDIT-2a689a8c3d9e18
  it.skip("presses only the active segment in the chat view", () => {
    renderToggle(makeCtx({ view: "chat" }));
    expect(chatSegment()).toHaveAttribute("aria-pressed", "true");
    expect(terminalSegment()).toHaveAttribute("aria-pressed", "false");
  });

  // TRIUNE-FULL-AUDIT-a0e6fdd62cc9a3
  it.skip("presses only the active segment in the terminal view", () => {
    renderToggle(makeCtx({ view: "terminal" }));
    expect(terminalSegment()).toHaveAttribute("aria-pressed", "true");
    expect(chatSegment()).toHaveAttribute("aria-pressed", "false");
  });

  // TRIUNE-FULL-AUDIT-c61a2d3a06457d
  it.skip("switches to the terminal view in one click — no menu to open", () => {
    const setView = vi.fn();
    renderToggle(makeCtx({ setView, view: "chat" }));
    fireEvent.click(terminalSegment());
    expect(setView).toHaveBeenCalledWith("terminal");
  });

  // TRIUNE-FULL-AUDIT-3778551c9dcd1b
  it.skip("switches back to the chat view in one click", () => {
    const setView = vi.fn();
    renderToggle(makeCtx({ setView, view: "terminal" }));
    fireEvent.click(chatSegment());
    expect(setView).toHaveBeenCalledWith("chat");
  });

  // TRIUNE-FULL-AUDIT-1cb0865c0d3307
  it.skip("names each segment on hover so the icon-only control is legible", async () => {
    renderToggle(makeCtx({ view: "chat" }));
    expect(chatSegment()).toHaveAttribute("aria-keyshortcuts", `${ARIA_MOD_KEY}+Alt+\\`);
    // Radix opens on a real pointer move over the trigger (the wrapper span),
    // so a bare pointerEnter on the button wouldn't surface the tooltip.
    fireEvent.pointerMove(chatSegment().parentElement!, { pointerType: "mouse" });
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Chat view");
    expect(
      Array.from(tooltip.querySelectorAll('[data-slot="kbd"]'), (key) => key.textContent),
    ).toEqual([MOD_KEY, ALT_KEY, "\\"]);
  });

  // TRIUNE-FULL-AUDIT-73638aaecc395f
  it.skip("keeps the Terminal segment usable and shows a spinner while the terminal is coming up", () => {
    const setView = vi.fn();
    renderToggle(makeCtx({ setView, terminalsAvailable: false, terminalStartingUp: true }));
    const terminal = terminalSegment();
    expect(terminal).toBeEnabled();
    expect(terminal).toHaveAccessibleName(/starting up/i);
    expect(terminal.querySelector(".animate-spin")).not.toBeNull();
    fireEvent.click(terminal);
    expect(setView).toHaveBeenCalledWith("terminal");
  });

  // TRIUNE-FULL-AUDIT-479ae62060cde7
  it.skip("keeps the Terminal segment usable when the runner is offline", () => {
    const setView = vi.fn();
    renderToggle(makeCtx({ setView, terminalsAvailable: false, terminalStartingUp: false }));
    const terminal = terminalSegment();
    expect(terminal).toBeEnabled();
    expect(terminal.querySelector(".animate-spin")).toBeNull();
    fireEvent.click(terminal);
    expect(setView).toHaveBeenCalledWith("terminal");
  });

  // TRIUNE-FULL-AUDIT-b29ba417aeccb2
  it.skip("leaves the Chat segment usable while the terminal is unavailable", () => {
    const setView = vi.fn();
    renderToggle(makeCtx({ setView, terminalsAvailable: false, view: "terminal" }));
    fireEvent.click(chatSegment());
    expect(setView).toHaveBeenCalledWith("chat");
  });
});

describe("ViewModeMenuItems", () => {
  // TRIUNE-FULL-AUDIT-a0c120e92be608
  it.skip("renders Chat and Terminal entries for terminal-first sessions", () => {
    renderMenuItems(makeCtx());
    expect(screen.getByTestId("view-mode-menu-chat")).toBeVisible();
    expect(screen.getByTestId("view-mode-menu-terminal")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-6794255c81ac52
  it.skip("renders nothing for a non-terminal-first session", () => {
    renderMenuItems(makeCtx({ isTerminalFirst: false }));
    expect(screen.queryByTestId("view-mode-menu-chat")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-978c9766e1bb40
  it.skip("renders nothing while a shell owns the main view", () => {
    renderMenuItems(makeCtx({ isShellView: true, view: "terminal" }));
    expect(screen.queryByTestId("view-mode-menu-chat")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-f95f214453ff72
  it.skip("switches to the terminal view when its entry is chosen", () => {
    const setView = vi.fn();
    renderMenuItems(makeCtx({ setView, view: "chat" }));
    fireEvent.click(screen.getByTestId("view-mode-menu-terminal"));
    expect(setView).toHaveBeenCalledWith("terminal");
  });

  // TRIUNE-FULL-AUDIT-42b2571898c082
  it.skip("switches back to the chat view when its entry is chosen", () => {
    const setView = vi.fn();
    renderMenuItems(makeCtx({ setView, view: "terminal" }));
    fireEvent.click(screen.getByTestId("view-mode-menu-chat"));
    expect(setView).toHaveBeenCalledWith("chat");
  });

  // TRIUNE-FULL-AUDIT-197d0229a38ca2
  it.skip("shows a spinner on the Terminal entry while the terminal is coming up", () => {
    renderMenuItems(makeCtx({ terminalsAvailable: false, terminalStartingUp: true }));
    const terminal = screen.getByTestId("view-mode-menu-terminal");
    expect(terminal).toHaveTextContent(/starting up/i);
    expect(terminal.querySelector(".animate-spin")).not.toBeNull();
  });
});
