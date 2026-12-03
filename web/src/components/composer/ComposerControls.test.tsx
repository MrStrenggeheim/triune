// Modified for Triune.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComposerHostTrigger,
  ComposerWorkspaceBar,
  ComposerWorkspaceTrigger,
  ComposerHarnessTrigger,
  ComposerPermissionPicker,
  COMPOSER_CONTROL_TEXT_CLASS,
} from "./ComposerControls";
import { WorkspaceSelector } from "@/shell/WorkspaceSelector";
import {
  COMPOSER_COLLAPSED_LABEL_CLASS,
  COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS,
} from "./ChatComposer";

describe("shared composer controls", () => {
  // TRIUNE-FULL-AUDIT-f07fc05b58aa33
  it.skip("shares primary typography across workspace, permission and model controls with lighter effort", () => {
    render(
      <>
        <WorkspaceSelector hostLabel="Host" path="/repo" />
        <ComposerWorkspaceTrigger kind="worktree" label="main" />
        <ComposerHostTrigger label="Host" />
        <ComposerPermissionPicker
          label="Permission mode"
          value="Plan"
          options={[]}
          onSelect={vi.fn()}
        />
        <ComposerHarnessTrigger label="Configure model" model="Default" effort="High" />
      </>,
    );
    for (const control of screen.getAllByRole("button")) {
      expect(control).toHaveAttribute("data-variant", "ghost");
      expect(control).toHaveClass(...COMPOSER_CONTROL_TEXT_CLASS.split(" "));
      expect(control).not.toHaveClass(
        "text-xs",
        "text-[13px]",
        "font-medium",
        "text-muted-foreground",
      );
    }
    for (const name of [
      "Select workspace: Host:/repo",
      "Permission mode: Plan",
      "Configure model",
    ]) {
      expect(screen.getByRole("button", { name })).toHaveClass("px-2");
    }
    expect(screen.getByTestId("composer-agent-model-value")).toHaveClass(
      ...COMPOSER_CONTROL_TEXT_CLASS.split(" "),
    );
    expect(screen.getByTestId("composer-agent-effort-value")).toHaveClass(
      "text-ui",
      "font-normal",
      "text-muted-foreground",
    );
  });

  // TRIUNE-FULL-AUDIT-ad409ebddc793d
  it.skip("uses the same workspace header and host geometry in either context", () => {
    render(
      <>
        <ComposerWorkspaceBar data-testid="workspace-bar">
          <ComposerWorkspaceTrigger kind="directory" label="repo" />
          <ComposerWorkspaceTrigger kind="worktree" label="main" />
        </ComposerWorkspaceBar>
        <ComposerHostTrigger label="This machine" status="online" />
      </>,
    );
    expect(screen.getByRole("button", { name: "repo" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "main" })).toBeInTheDocument();
    expect(screen.getByTestId("workspace-bar")).toHaveClass(
      "composer-shelf-surface",
      "items-center",
      "gap-1",
      "md:gap-2",
    );
    expect(screen.getByTestId("workspace-bar")).not.toHaveClass("items-start", "pt-1.5");
    expect(screen.getByRole("button", { name: "This machine" })).toHaveClass("w-11", "md:h-7");
  });

  // TRIUNE-FULL-AUDIT-27da2813b6bae5
  it.skip("keeps directory controls compact in the shared action row", () => {
    render(
      <ComposerWorkspaceBar>
        <ComposerWorkspaceTrigger kind="directory" label="new-composer-width" />
        <ComposerWorkspaceTrigger kind="worktree" label="feature/new-composer-width" />
      </ComposerWorkspaceBar>,
    );

    for (const trigger of screen.getAllByRole("button")) {
      expect(trigger).toHaveClass("h-8", "md:h-7", "min-w-7", "px-1", "max-w-40");
      expect(trigger).not.toHaveClass("max-w-[180px]");
      expect(trigger.querySelector("span")).toHaveClass("min-w-0", "truncate");
      for (const icon of trigger.querySelectorAll("svg")) {
        expect(icon).toHaveClass("shrink-0");
      }
    }
  });

  // TRIUNE-FULL-AUDIT-f2363860bd03ed
  it.skip("renders a product-icon model trigger instead of a separate settings gear", () => {
    render(
      <ComposerHarnessTrigger
        label="Codex configuration"
        model="GPT-5.6-Sol"
        effort="High"
        icon={<span data-testid="product-icon" />}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Codex configuration" });
    expect(trigger).toHaveTextContent("GPT-5.6-Sol");
    expect(trigger).toHaveClass("w-auto");
    expect(trigger).toHaveClass("px-2", "py-0", "border-0", "leading-5", "md:min-h-7");
    expect(trigger).not.toHaveClass("pr-0");
    expect(trigger).not.toHaveClass("max-w-[7.25rem]", "md:max-w-40");
    expect(trigger).toHaveTextContent("High");
    expect(screen.getByTestId("composer-agent-model-value")).toHaveClass("truncate");
    expect(screen.getByTestId("composer-agent-model-value")).not.toHaveAttribute("title");
    expect(screen.getByTestId("composer-agent-effort-value")).not.toHaveClass("hidden");
    expect(screen.getByTestId("product-icon")).toBeInTheDocument();
    expect(screen.getByTestId("composer-agent-config-value")).toHaveClass(
      COMPOSER_COLLAPSED_LABEL_CLASS,
    );
  });

  // TRIUNE-FULL-AUDIT-1d0400ebb857d7
  it.skip("keeps an icon-less model label visible when the action row collapses", () => {
    render(<ComposerHarnessTrigger label="Agent" model="No agents" />);
    expect(screen.getByTestId("composer-agent-config-value")).not.toHaveClass(
      COMPOSER_COLLAPSED_LABEL_CLASS,
    );
  });

  // TRIUNE-FULL-AUDIT-e9c9ec8ae9fab6
  it.skip("keeps the model trigger clickable with an accessible, mobile-visible loading spinner", () => {
    const onClick = vi.fn();
    render(
      <ComposerHarnessTrigger
        label="Configure session"
        model=""
        icon={<span>Harness</span>}
        loading
        pending
        onClick={onClick}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Configure session" });
    const spinner = screen.getByRole("status", { name: "Loading model" });
    expect(trigger).toBeEnabled();
    expect(trigger).toHaveAttribute("aria-busy", "true");
    expect(spinner.parentElement).toBe(trigger);
    expect(screen.getByTestId("composer-agent-config-value")).not.toContainElement(spinner);
    expect(screen.queryByLabelText("Model change pending")).toBeNull();
    fireEvent.click(trigger);
    expect(onClick).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-21e2c3d781934c
  it.skip("explains next-turn scope before a permission selection", () => {
    render(
      <ComposerPermissionPicker
        label="Permission mode"
        value="Read Only"
        description="Read files only"
        appliesNextTurn
        options={[{ value: "read-only", label: "Read Only" }]}
        onSelect={vi.fn()}
      />,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Permission mode: Read Only" }), {
      key: "ArrowDown",
    });
    expect(screen.getByText("Only applies next turn")).toBeVisible();
  });

  it("dispatches permission selections through the caller's handler", () => {
    const onSelect = vi.fn();
    render(
      <ComposerPermissionPicker
        label="Permission mode"
        value="Bypass permissions"
        options={[
          { value: "manual", label: "Manual" },
          { value: "plan", label: "Plan" },
        ]}
        onSelect={onSelect}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Permission mode: Bypass permissions" });
    for (const forbidden of ["hidden", "max-w-20"]) {
      expect(screen.getByText("Bypass permissions")).not.toHaveClass(forbidden);
    }
    expect(screen.getByText("Bypass permissions")).toHaveClass(COMPOSER_COLLAPSED_LABEL_CLASS);
    expect(trigger).toHaveClass("w-auto", "gap-1.5", "px-2");
    fireEvent.keyDown(trigger, {
      key: "ArrowDown",
    });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Plan" }));
    expect(onSelect).toHaveBeenCalledWith("plan");
  });

  // TRIUNE-FULL-AUDIT-e0bc5ccfd41140
  it.skip("marks the selected permission mode and leaves the rest unchecked", () => {
    render(
      <ComposerPermissionPicker
        label="Permission mode"
        value="Auto"
        selectedValue="auto"
        options={[
          { value: "default", label: "Manual" },
          { value: "auto", label: "Auto" },
          { value: "plan", label: "Plan" },
        ]}
        onSelect={vi.fn()}
      />,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Permission mode: Auto" }), {
      key: "ArrowDown",
    });
    const selectedRow = screen.getByTestId("composer-permission-option-auto");
    expect(selectedRow).toHaveAttribute("aria-checked", "true");
    expect(
      selectedRow.querySelector('[data-slot="dropdown-menu-radio-item-indicator"]'),
    ).toBeInTheDocument();
    for (const other of ["default", "plan"]) {
      expect(screen.getByTestId(`composer-permission-option-${other}`)).toHaveAttribute(
        "aria-checked",
        "false",
      );
    }
  });

  // TRIUNE-FULL-AUDIT-e73acd71765d3c
  it.skip("marks no permission mode when the selected value is unknown", () => {
    render(
      <ComposerPermissionPicker
        label="Permission mode"
        value="Permission mode"
        options={[
          { value: "default", label: "Manual" },
          { value: "auto", label: "Auto" },
        ]}
        onSelect={vi.fn()}
      />,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Permission mode" }), {
      key: "ArrowDown",
    });
    for (const mode of ["default", "auto"]) {
      expect(screen.getByTestId(`composer-permission-option-${mode}`)).toHaveAttribute(
        "aria-checked",
        "false",
      );
    }
  });

  // TRIUNE-FULL-AUDIT-37d68a04ac6a5b
  it.skip("exposes shared permission concepts without changing harness wire values", () => {
    const { rerender } = render(
      <ComposerPermissionPicker
        label="Permission mode"
        value="Plan"
        harness="claude-native"
        selectedValue="plan"
        options={[{ value: "plan", label: "Plan" }]}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Permission mode: Plan" })).toHaveAttribute(
      "data-permission-concept",
      "read-only",
    );

    rerender(
      <ComposerPermissionPicker
        label="Permission mode"
        value="Read only"
        harness="codex-native"
        selectedValue="read-only"
        options={[{ value: "default", label: "Automatic" }]}
        onSelect={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Permission mode: Read only" });
    expect(trigger).toHaveAttribute("data-permission-concept", "read-only");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("menuitemradio", { name: "Automatic" })).toHaveAttribute(
      "data-permission-concept",
      "automatic",
    );
  });

  // TRIUNE-FULL-AUDIT-b831e2af6318e4
  it.skip.each([false, true])(
    "restores permission focus unless another menu has opened (next menu=%s)",
    async (nextMenuOpen) => {
      vi.useFakeTimers();
      try {
        render(
          <>
            <ComposerPermissionPicker
              label="Permission mode"
              value="Manual"
              options={[{ value: "plan", label: "Plan" }]}
              onSelect={vi.fn()}
            />
            <div role="menu" data-state="open" tabIndex={-1} data-testid="next-menu" />
          </>,
        );
        const trigger = screen.getByRole("button", { name: "Permission mode: Manual" });
        fireEvent.keyDown(trigger, { key: "ArrowDown" });
        fireEvent.click(screen.getByRole("menuitemradio", { name: "Plan" }));
        const nextMenu = screen.getByTestId("next-menu");
        if (nextMenuOpen) nextMenu.focus();

        await act(() => vi.runOnlyPendingTimersAsync());

        expect(nextMenuOpen ? nextMenu : trigger).toHaveFocus();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // TRIUNE-FULL-AUDIT-8ba696857b9e74
  it.skip("keeps cached permissions readable but inert while their live configuration loads", () => {
    const onSelect = vi.fn();
    render(
      <ComposerPermissionPicker
        label="Permission mode"
        value="Plan"
        options={[{ value: "plan", label: "Plan" }]}
        loading
        onSelect={onSelect}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Permission mode: Plan" });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAttribute("aria-busy", "true");
    expect(trigger).toHaveClass("disabled:opacity-100");
    fireEvent.pointerDown(trigger, { button: 0 });
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-a56927ebf54e7e
  it.skip.each([false, true])(
    "allows cached permission choices while refreshing unless explicitly disabled (%s)",
    (disabled) => {
      const onSelect = vi.fn();
      render(
        <ComposerPermissionPicker
          label="Permission mode"
          value="Default"
          options={[{ value: "plan", label: "Plan" }]}
          loading
          interactiveWhileLoading
          disabled={disabled}
          onSelect={onSelect}
        />,
      );
      const trigger = screen.getByRole("button", { name: "Permission mode: Default" });
      expect(trigger).toHaveAttribute("aria-busy", "true");
      if (disabled) {
        expect(trigger).toBeDisabled();
        fireEvent.pointerDown(trigger, { button: 0 });
        expect(screen.queryByRole("menu")).toBeNull();
      } else {
        expect(trigger).toBeEnabled();
        fireEvent.keyDown(trigger, { key: "ArrowDown" });
        fireEvent.click(screen.getByRole("menuitemradio", { name: "Plan" }));
        expect(onSelect).toHaveBeenCalledWith("plan");
      }
    },
  );
});

describe("workspace bar label collapse", () => {
  class StubResizeObserver {
    static callbacks: ResizeObserverCallback[] = [];
    constructor(callback: ResizeObserverCallback) {
      StubResizeObserver.callbacks.push(callback);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  const fireResize = () => {
    for (const callback of StubResizeObserver.callbacks) callback([], {} as ResizeObserver);
  };

  afterEach(() => {
    StubResizeObserver.callbacks = [];
    vi.unstubAllGlobals();
  });

  // jsdom does no layout, so stand in for it with fixed scroll/client widths.
  const defineWidth = (element: HTMLElement, clientWidth: number, scrollWidth: number) => {
    Object.defineProperty(element, "clientWidth", { configurable: true, get: () => clientWidth });
    Object.defineProperty(element, "scrollWidth", { configurable: true, get: () => scrollWidth });
  };

  // TRIUNE-FULL-AUDIT-fa07ee9415f049
  it.skip("marks each chip label to collapse to its icon and keeps the label as the name", () => {
    render(
      <ComposerWorkspaceBar>
        <ComposerWorkspaceTrigger kind="directory" label="repo" />
        <ComposerWorkspaceTrigger kind="worktree" label="main" aria-label="Branch: main" />
      </ComposerWorkspaceBar>,
    );
    const label = screen.getByText("repo");
    expect(label).toHaveAttribute("data-workspace-collapse-label");
    expect(label).toHaveClass(COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS);
    // The name survives the text hiding; a caller's explicit name still wins.
    expect(screen.getByRole("button", { name: "repo" })).toHaveAttribute("aria-label", "repo");
    expect(screen.getByRole("button", { name: "Branch: main" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-64b0c756ebf3b6
  it.skip("collapses the labels to icons once a chip can no longer show its full text", () => {
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    render(
      <ComposerWorkspaceBar data-testid="bar">
        <ComposerWorkspaceTrigger kind="worktree" label="feature/really-long-branch-name" />
      </ComposerWorkspaceBar>,
    );
    const bar = screen.getByTestId("bar");
    const label = bar.querySelector<HTMLElement>("[data-workspace-collapse-label]")!;
    defineWidth(bar, 200, 200);
    // The label's text is wider than the box it was given: it is truncating.
    defineWidth(label, 40, 120);
    fireResize();
    expect(bar).toHaveAttribute("data-labels", "collapsed");
    // Given room for the full text again, the labels come back.
    defineWidth(label, 120, 120);
    fireResize();
    expect(bar).not.toHaveAttribute("data-labels");
  });

  // TRIUNE-FULL-AUDIT-ae9d1fabcf9856
  it.skip("collapses when the row overflows even if no single label is truncating", () => {
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    render(
      <ComposerWorkspaceBar data-testid="bar">
        <ComposerWorkspaceTrigger kind="directory" label="repo" />
      </ComposerWorkspaceBar>,
    );
    const bar = screen.getByTestId("bar");
    const label = bar.querySelector<HTMLElement>("[data-workspace-collapse-label]")!;
    defineWidth(label, 40, 40);
    defineWidth(bar, 150, 300);
    fireResize();
    expect(bar).toHaveAttribute("data-labels", "collapsed");
  });
});
