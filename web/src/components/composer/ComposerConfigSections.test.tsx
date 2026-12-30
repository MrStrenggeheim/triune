// Modified for Triune.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerConfigSections, type ComposerConfigSection } from "./ComposerConfigSections";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import { HarnessPicker, HarnessPickerConfigPage } from "./HarnessPicker";
import { ComposerPermissionPicker } from "./ComposerControls";
import { useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// The checkbox rows need a menu context; render the sections inside an open
// menu, the same way both harness pickers mount them.
function renderSections(props: {
  sdk?: ComposerConfigSection;
  account?: ComposerConfigSection;
  models?: ComposerConfigSection;
  efforts?: ComposerConfigSection;
  extra?: ComposerConfigSection[];
}) {
  const sections = <ComposerConfigSections {...props} />;
  return render(
    <DropdownMenu open>
      <DropdownMenuContent>{sections}</DropdownMenuContent>
    </DropdownMenu>,
  );
}

const modelsSection = (testId: string): ComposerConfigSection => ({
  testId,
  header: "Models",
  choices: [
    {
      key: "default",
      label: "Default",
      checked: true,
      onSelect: vi.fn(),
      testId: `${testId}-default`,
    },
    {
      key: "opus",
      label: "Opus 4.8 (1M context)",
      checked: false,
      onSelect: vi.fn(),
      testId: `${testId}-opus`,
      data: { "data-model-id": "opus" },
    },
  ],
});

const accountSection = (onSelect = vi.fn()): ComposerConfigSection => ({
  testId: "accounts",
  header: "Account",
  choices: [
    { key: "default", label: "Claude Personal", checked: false, testId: "account-default" },
    {
      key: "work",
      label: "Work profile",
      checked: true,
      onSelect,
      testId: "account-work",
    },
  ],
});

describe("ComposerConfigSections", () => {
  it("opens Harnesses for the account menu’s machine and provider", () => {
    const router = createMemoryRouter([
      {
        path: "/",
        element: (
          <DropdownMenu open>
            <DropdownMenuContent>
              <ComposerConfigSections
                columns
                models={modelsSection("models")}
                account={{
                  ...accountSection(),
                  manageAccounts: { hostId: "one/two", harness: "claude-native" },
                }}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        ),
      },
      { path: "/settings/harnesses", element: null },
    ]);
    render(<RouterProvider router={router} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "Manage accounts" }));
    expect(router.state.location).toMatchObject({
      pathname: "/settings/harnesses",
      search: "?host=one%2Ftwo&harness=claude-native",
    });
  });

  it("restores keyboard focus styling when Escape follows a mouse pick that replaced the focused row", async () => {
    function Picker() {
      const [open, setOpen] = useState(false);
      const [model, setModel] = useState("Default");
      return (
        <HarnessPicker
          columns
          open={open}
          onOpenChange={setOpen}
          trigger={{ label: "Configure", model }}
        >
          <ComposerConfigSections
            columns
            models={{
              testId: "models",
              header: "Model",
              choices: [
                {
                  key: model,
                  label: "Sonnet",
                  checked: model === "Sonnet",
                  onSelect: () => setModel("Sonnet"),
                },
              ],
            }}
          />
        </HarnessPicker>
      );
    }
    render(<Picker />);
    const trigger = screen.getByRole("button", { name: "Configure" });
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    const row = screen.getByRole("menuitemcheckbox", { name: "Sonnet" });
    const menu = screen.getByRole("menu");
    expect(menu).toHaveAttribute("data-input-method", "pointer");
    expect(menu).not.toHaveAttribute("data-initial-selection");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(menu).toHaveAttribute("data-input-method", "keyboard");
    fireEvent.pointerMove(row, { pointerType: "mouse" });
    expect(menu).toHaveAttribute("data-input-method", "pointer");
    expect(row).toHaveFocus();
    fireEvent.pointerDown(row, { button: 0, pointerType: "mouse" });
    fireEvent.click(row);
    expect(row).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("data-pointer-interaction", "true");
    expect(document.body).toHaveFocus();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).not.toHaveAttribute("data-pointer-interaction");
  });

  it("keeps search outside the scrolling model choices and navigates independent columns", () => {
    render(
      <HarnessPicker
        columns
        open
        onOpenChange={vi.fn()}
        trigger={{ label: "Configure", model: "Default" }}
      >
        <ComposerConfigSections
          columns
          account={accountSection()}
          models={{ ...modelsSection("models"), leading: <input aria-label="Search models" /> }}
          efforts={{
            testId: "efforts",
            header: "Effort",
            choices: [{ key: "low", label: "Low", checked: true }],
          }}
        />
      </HarnessPicker>,
    );
    const search = screen.getByLabelText("Search models");
    const model = screen.getByTestId("models-default");
    const list = model.closest("[data-model-list]");
    expect(list).toContainElement(model);
    expect(list).not.toContainElement(search);
    expect(screen.queryByRole("group", { name: "Speed" })).toBeNull();
    search.focus();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(model).toHaveFocus();
    fireEvent.keyDown(model, { key: "ArrowLeft" });
    expect(screen.getByTestId("account-work")).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId("account-work"), { key: "Tab" });
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(screen.getByTestId("models-opus")).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId("models-opus"), { key: "ArrowRight" });
    expect(screen.getByText("Low")).toHaveFocus();
  });

  it.each([true, false])(
    "uses a single speed toggle and preserves approval callbacks (Fusion %s)",
    async (fusion) => {
      const approve = vi.fn();
      const close = vi.fn();
      const toggle = vi.fn();
      function Picker() {
        const [checked, setChecked] = useState(false);
        const speed = {
          key: "__fast__",
          label: "Fast",
          checked,
          onSelect: () => {
            toggle();
            setChecked(!checked);
          },
        };
        return (
          <HarnessPicker
            columns
            open
            onOpenChange={close}
            trigger={{ label: "Configure", model: "Default" }}
          >
            <ComposerConfigSections
              columns
              models={modelsSection("models")}
              extra={
                fusion ? [{ testId: "fusion", header: "Effort", choices: [speed] }] : undefined
              }
              speed={fusion ? undefined : speed}
              approval={
                <ComposerPermissionPicker
                  label="Approval"
                  value="Ask"
                  options={[
                    { value: "ask", label: "Ask" },
                    { value: "read", label: "Read only" },
                  ]}
                  onSelect={approve}
                />
              }
            />
          </HarnessPicker>
        );
      }
      render(<Picker />);
      const fast = screen.getByRole("button", { name: "Fast" });
      expect(fast).toHaveAccessibleDescription("Fast increases usage");
      expect(screen.queryByRole("menuitemcheckbox", { name: "Fast" })).toBeNull();
      fireEvent.click(fast);
      fireEvent.click(fast);
      expect(fast).toHaveAttribute("aria-pressed", "true");
      expect(toggle).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Standard" }));
      expect(fast).toHaveAttribute("aria-pressed", "false");
      expect(toggle).toHaveBeenCalledTimes(2);
      const approval = screen.getByRole("button", { name: "Approval: Ask" });
      fireEvent.pointerDown(approval, { button: 0 });
      fireEvent.click(await screen.findByText("Read only"));
      expect(approve).toHaveBeenCalledWith("read");
      expect(close).not.toHaveBeenCalled();
    },
  );

  it("opens a keyboard submenu outside HarnessPicker and restores focus after selection", async () => {
    const selectCurrent = vi.fn();
    renderSections({
      account: accountSection(selectCurrent),
      models: modelsSection("models"),
    });

    const trigger = screen.getByRole("menuitem", { name: "Account: Work profile" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("account-default")).toBeNull();
    expect(screen.getByTestId("models-opus")).toBeVisible();

    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const flyout = screen.getByTestId("accounts-menu");
    expect(flyout).not.toHaveAttribute("data-input-method");
    const model = screen.getByTestId("models-opus");
    expect(flyout).not.toContainElement(model);
    expect(trigger.closest('[role="menu"]')).not.toContainElement(flyout);
    expect(model).toBeVisible();
    const defaultChoice = within(flyout).getByTestId("account-default");
    fireEvent.keyDown(flyout, { key: "ArrowDown" });
    await waitFor(() => expect(defaultChoice).toHaveFocus());
    fireEvent.keyDown(defaultChoice, { key: "ArrowDown" });
    const current = screen.getByTestId("account-work");
    await waitFor(() => expect(current).toHaveFocus());
    fireEvent.keyDown(current, { key: " " });

    expect(selectCurrent).toHaveBeenCalledOnce();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("account-work")).toBeNull();
    expect(screen.getByTestId("models-opus")).toBeVisible();
  });

  it("replaces the phone config page and restores it through Back or selection", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(max-width: 767.98px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    function PhonePicker() {
      const [reviewer, setReviewer] = useState(false);
      return (
        <HarnessPicker
          columns
          open
          onOpenChange={vi.fn()}
          trigger={{ label: "Configure", model: "Default", menuFeedback: "composer" }}
        >
          <HarnessPickerConfigPage backTestId="config-back" onBack={vi.fn()}>
            <ComposerConfigSections
              columns
              account={{
                ...accountSection(),
                agents: [
                  {
                    key: "reviewer",
                    label: "Reviewer",
                    checked: reviewer,
                    onSelect: () => setReviewer(true),
                  },
                ],
              }}
              models={modelsSection("models")}
              efforts={{
                testId: "efforts",
                header: "Effort",
                choices: [{ key: "high", label: "High", checked: true }],
              }}
            />
          </HarnessPickerConfigPage>
        </HarnessPicker>
      );
    }
    render(<PhonePicker />);
    const list = () => screen.getByTestId("models-opus").parentElement!;
    const reasoning = () => screen.getByTestId("efforts").parentElement!;
    fireEvent.scroll(list(), { target: { scrollTop: 88 } });
    fireEvent.scroll(reasoning(), { target: { scrollTop: 44 } });
    fireEvent.click(screen.getByRole("menuitem", { name: "Account or agent: Work profile" }));
    const back = screen.getByTestId("accounts-back");
    expect(back).toHaveFocus();
    expect(screen.queryByTestId("config-back")).toBeNull();
    expect(screen.queryByTestId("models-opus")).toBeNull();
    fireEvent.click(back);

    expect(screen.getByTestId("config-back")).toBeVisible();
    expect(screen.getByTestId("models-opus")).toBeVisible();
    const trigger = screen.getByTestId("accounts-trigger");
    expect(trigger).toHaveFocus();
    expect(list().scrollTop).toBe(88);
    expect(reasoning().scrollTop).toBe(44);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Reviewer" }));
    expect(screen.getByRole("menuitem", { name: "Account or agent: Reviewer" })).toHaveFocus();
    expect(list().scrollTop).toBe(0);
    expect(reasoning().scrollTop).toBe(0);
    expect(screen.getByTestId("models-opus")).toBeVisible();
  });

  it("shows a single selected account without an expandable control", () => {
    renderSections({
      account: {
        testId: "accounts",
        header: "Account",
        choices: [
          { key: "default", label: "Claude Personal", checked: true, testId: "account-default" },
        ],
      },
      models: modelsSection("models"),
    });

    expect(screen.getByText("Account: Claude Personal")).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Account: Claude Personal" })).toBeNull();
    expect(screen.queryByTestId("account-default")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ccc6b4fbadbc86
  it.skip("renders Agent SDK before Models with separators between sections", () => {
    renderSections({
      sdk: {
        testId: "sdks",
        header: "Agent SDK",
        choices: [
          { key: "claude", label: "Claude SDK", checked: true, onSelect: vi.fn() },
          { key: "codex", label: "Codex", checked: false, onSelect: vi.fn() },
        ],
      },
      models: modelsSection("models"),
    });

    const sdk = screen.getByTestId("sdks");
    const models = screen.getByTestId("models");
    expect(within(sdk).getByText("Agent SDK")).toBeInTheDocument();
    expect(sdk.compareDocumentPosition(models) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("separator")).toHaveLength(1);
  });

  // TRIUNE-FULL-AUDIT-5a5a329f32bb42
  it.skip("renders Models and Effort sections with headers, testids, and one row per choice", () => {
    renderSections({
      models: modelsSection("models"),
      efforts: {
        testId: "efforts",
        header: "Effort",
        choices: [
          {
            key: "default",
            label: "Default",
            checked: true,
            onSelect: vi.fn(),
            testId: "efforts-default",
          },
          { key: "high", label: "High", checked: false, onSelect: vi.fn(), testId: "efforts-high" },
        ],
      },
    });
    expect(within(screen.getByTestId("models")).getByText("Models")).toBeInTheDocument();
    expect(screen.getByTestId("models-opus")).toHaveAttribute("data-model-id", "opus");
    expect(within(screen.getByTestId("efforts")).getByText("Effort")).toBeInTheDocument();
    expect(screen.getByTestId("efforts-high")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-ec8324cb3a19fd
  it.skip("omits the leading separator for a standalone effort submenu", () => {
    renderSections({
      efforts: {
        testId: "efforts",
        header: "Effort",
        choices: [{ key: "high", label: "High", checked: true }],
      },
    });
    expect(screen.getByRole("menuitemcheckbox", { name: "High" })).toBeVisible();
    expect(screen.queryByRole("separator")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ec0f7f6c9c4f00
  it.skip("dispatches a choice's onSelect through the checkbox change handler", () => {
    const onSelect = vi.fn();
    renderSections({
      models: {
        testId: "models",
        header: "Models",
        choices: [{ key: "opus", label: "Opus", checked: false, onSelect, testId: "models-opus" }],
      },
    });
    fireEvent.click(screen.getByTestId("models-opus"));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-0d13102580696a
  it.skip("renders extra sections after Models/Effort, each with its own header and separator-led row", () => {
    renderSections({
      models: modelsSection("models"),
      extra: [
        {
          testId: "fusion-leads",
          header: "Lead",
          choices: [{ key: "fable", label: "Claude Fable 5.1", checked: true, onSelect: vi.fn() }],
        },
        {
          testId: "fusion-sidekicks",
          header: "Sidekick",
          choices: [{ key: "swe", label: "SWE-2 Medium", checked: true, onSelect: vi.fn() }],
        },
      ],
    });
    expect(within(screen.getByTestId("fusion-leads")).getByText("Lead")).toBeInTheDocument();
    expect(
      within(screen.getByTestId("fusion-sidekicks")).getByText("SWE-2 Medium"),
    ).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-c19e5c2e2f6e25
  it.skip("omits a section whose prop is undefined and renders a static (no-onSelect) row disabled", () => {
    renderSections({
      models: {
        testId: "models",
        header: "Models",
        choices: [{ key: "current", label: "Opus (current)", checked: true, disabled: true }],
      },
    });
    expect(screen.queryByTestId("efforts")).not.toBeInTheDocument();
    expect(screen.getByText("Opus (current)")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-c853bffcaed59b
  it.skip("renders the same section framework for the genuinely-different chat and landing inputs (parity)", () => {
    // Feed the DIFFERENT data each real adapter supplies — chat: a "Default" +
    // a disabled "(current)" row; landing: a search leading slot + "Harness
    // default" + a wrapping model row — and assert both still produce the SAME
    // shared framework: a Models section (header + checkbox rows) and a
    // separator-led Effort section. This is the guard against the two composers
    // drifting back into separate page-local config menus (not a same-fixture
    // tautology).
    const assertFramework = (modelsTestId: string, effortTestId: string) => {
      const models = screen.getByTestId(modelsTestId);
      expect(within(models).getByText("Models")).toBeInTheDocument();
      expect(within(models).getAllByRole("menuitemcheckbox").length).toBeGreaterThan(0);
      const efforts = screen.getByTestId(effortTestId);
      expect(within(efforts).getByText("Effort")).toBeInTheDocument();
      expect(within(efforts).getAllByRole("menuitemcheckbox").length).toBeGreaterThan(0);
    };

    // Chat adapter shape (ChatPage.configContent).
    const { unmount } = renderSections({
      models: {
        testId: "composer-agent-models",
        header: "Models",
        choices: [
          { key: "__default__", label: "Default", checked: true, onSelect: vi.fn() },
          { key: "opus", label: "Opus 4.8", checked: false, onSelect: vi.fn() },
          { key: "__current__", label: "Opus 4.8 (current)", checked: false, disabled: true },
        ],
      },
      efforts: {
        testId: "composer-agent-efforts",
        header: "Effort",
        choices: [
          { key: "default", label: "Default", checked: true, onSelect: vi.fn() },
          { key: "high", label: "High", checked: false, onSelect: vi.fn() },
        ],
      },
    });
    assertFramework("composer-agent-models", "composer-agent-efforts");
    unmount();

    // Landing adapter shape (NewChatDialog.selectedConfigContent): a search
    // leading slot + "Harness default" + a wrapping model row.
    renderSections({
      models: {
        testId: "new-chat-landing-agent-models",
        header: "Models",
        leading: <input aria-label="Search models" />,
        choices: [
          { key: "__default__", label: "Harness default", checked: true, onSelect: vi.fn() },
          {
            key: "opus",
            label: "Opus 4.8 (1M context)",
            checked: false,
            onSelect: vi.fn(),
            title: "Opus 4.8 (1M context)",
            className: "whitespace-normal break-words",
          },
        ],
      },
      efforts: {
        testId: "new-chat-landing-agent-efforts",
        header: "Effort",
        choices: [
          { key: "default", label: "Default", checked: true, onSelect: vi.fn() },
          { key: "high", label: "High", checked: false, onSelect: vi.fn() },
        ],
      },
    });
    assertFramework("new-chat-landing-agent-models", "new-chat-landing-agent-efforts");
    // The landing's page-local search slot renders inside the shared section.
    expect(
      within(screen.getByTestId("new-chat-landing-agent-models")).getByLabelText("Search models"),
    ).toBeInTheDocument();
  });
});
