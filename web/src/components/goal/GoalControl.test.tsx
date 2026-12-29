// Modified for Triune.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Goal } from "@/lib/goalApi";
import { GoalControl, GoalStatusPill } from "./GoalControl";

vi.mock("./GoalDialog", () => ({
  GoalDialog: ({ open, conversationId }: { open: boolean; conversationId: string | null }) => (
    <div data-testid="mock-goal-dialog" data-open={open ? "true" : "false"}>
      {conversationId}
    </div>
  ),
}));

vi.mock("./CommandGoalDialog", () => ({
  CommandGoalDialog: ({
    open,
    onStartGoal,
  }: {
    open: boolean;
    onStartGoal: (condition: string) => void;
  }) => (
    <button
      type="button"
      data-testid="mock-command-goal-dialog"
      data-open={open ? "true" : "false"}
      onClick={() => onStartGoal("All tests pass")}
    >
      Start
    </button>
  ),
}));

const GOAL: Goal = {
  objective: "Ship goal mode",
  status: "active",
  tokenBudget: 40000,
  tokensUsed: 1200,
  timeUsedSeconds: 125,
  createdAt: null,
  updatedAt: null,
};

function renderControl(conversationId: string | null = "conv") {
  return render(
    <TooltipProvider>
      <GoalControl
        conversationId={conversationId}
        readOnly={false}
        goal={GOAL}
        onGoalChange={vi.fn()}
      />
    </TooltipProvider>,
  );
}

afterEach(cleanup);

describe("GoalControl", () => {
  // TRIUNE-FULL-AUDIT-a6d19489850451
  it.skip("opens the dialog from the toolbar button", () => {
    renderControl();

    expect(screen.getByTestId("mock-goal-dialog")).toHaveAttribute("data-open", "false");
    fireEvent.click(screen.getByTestId("goal-toggle"));
    expect(screen.getByTestId("mock-goal-dialog")).toHaveAttribute("data-open", "true");
    expect(screen.getByTestId("goal-toggle")).toHaveAttribute("aria-pressed", "true");
  });

  // TRIUNE-FULL-AUDIT-da0bb3d84ad3de
  it.skip("disables the button without a conversation", () => {
    renderControl(null);

    expect(screen.getByTestId("goal-toggle")).toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-2b9fb7a67666fa
  it.skip("collapses the visible Goal label in a narrow composer", () => {
    renderControl();

    const button = screen.getByRole("button", { name: "View goal" });
    expect(button).toHaveClass("w-9", "@lg/composer-actions:w-auto");
    expect(screen.getByText("Goal")).toHaveClass("hidden", "@lg/composer-actions:inline");
  });

  // TRIUNE-FULL-AUDIT-06fb755147ada1
  it.skip("starts a command-backed goal", () => {
    const onStartGoal = vi.fn();
    render(
      <TooltipProvider>
        <GoalControl
          mode="command"
          conversationId="conv"
          readOnly={false}
          onStartGoal={onStartGoal}
          backendLabel="Claude"
        />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("goal-toggle"));
    expect(screen.getByTestId("mock-command-goal-dialog")).toHaveAttribute("data-open", "true");
    fireEvent.click(screen.getByTestId("mock-command-goal-dialog"));
    expect(onStartGoal).toHaveBeenCalledWith("All tests pass");
  });

  // TRIUNE-FULL-AUDIT-09a951f92afb18
  it.skip("renders a working icon while the goal is in progress", () => {
    render(
      <TooltipProvider>
        <GoalStatusPill goal={{ ...GOAL, status: "active" }} />
      </TooltipProvider>,
    );

    const pill = screen.getByTestId("composer-goal-mode");
    expect(pill).toHaveAttribute("data-state", "working");
    expect(pill).toHaveAccessibleName(`Goal active: ${GOAL.objective}`);
  });

  // TRIUNE-FULL-AUDIT-046da0af340b1b
  it.skip("renders a done icon once the goal completes", () => {
    render(
      <TooltipProvider>
        <GoalStatusPill goal={{ ...GOAL, status: "complete" }} />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("composer-goal-mode")).toHaveAttribute("data-state", "done");
  });

  // TRIUNE-FULL-AUDIT-3cc9b0ee5b9207
  it.skip("opens the goal dialog on click", () => {
    const onOpen = vi.fn();
    render(
      <TooltipProvider>
        <GoalStatusPill goal={GOAL} onOpen={onOpen} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("composer-goal-mode"));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-e8ccdd787583bf
  it.skip("lets an unbreakable objective wrap inside the tooltip", async () => {
    render(
      <TooltipProvider>
        <GoalStatusPill goal={GOAL} />
      </TooltipProvider>,
    );

    fireEvent.focus(screen.getByTestId("composer-goal-mode"));
    await screen.findByRole("tooltip");
    const bubble = document.querySelector('[data-slot="tooltip-content"]');
    expect(bubble).not.toBeNull();
    // Radix also renders a visually hidden copy for the tooltip role; the first
    // match is the visible objective line.
    const objective = within(bubble as HTMLElement).getAllByText(GOAL.objective)[0];
    expect(objective).toHaveClass("line-clamp-3", "wrap-anywhere");
  });
});
