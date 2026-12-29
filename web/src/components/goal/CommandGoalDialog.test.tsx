// Modified for Triune.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandGoalDialog } from "./CommandGoalDialog";

afterEach(cleanup);

describe("CommandGoalDialog", () => {
  // TRIUNE-FULL-AUDIT-623119c3211238
  it.skip("submits a trimmed completion condition", () => {
    const onStartGoal = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <CommandGoalDialog
        open
        onOpenChange={onOpenChange}
        readOnly={false}
        onStartGoal={onStartGoal}
      />,
    );

    fireEvent.change(screen.getByTestId("goal-condition"), {
      target: { value: "  All tests pass  " },
    });
    fireEvent.click(screen.getByTestId("goal-start"));

    expect(onStartGoal).toHaveBeenCalledWith("All tests pass");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // TRIUNE-FULL-AUDIT-e6b639cf97e309
  it.skip("describes the selected goal backend", () => {
    render(
      <CommandGoalDialog
        open
        onOpenChange={vi.fn()}
        readOnly={false}
        onStartGoal={vi.fn()}
        backendLabel="Codex"
      />,
    );

    expect(screen.getByText(/Codex keeps working until this condition is met/)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-144066ffe8055a
  it.skip("rejects an empty condition", () => {
    const onStartGoal = vi.fn();
    render(
      <CommandGoalDialog open onOpenChange={vi.fn()} readOnly={false} onStartGoal={onStartGoal} />,
    );

    fireEvent.click(screen.getByTestId("goal-start"));

    expect(screen.getByText("Goal condition cannot be empty.")).toBeInTheDocument();
    expect(onStartGoal).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-067378708ad35d
  it.skip("disables editing in read-only sessions", () => {
    render(<CommandGoalDialog open onOpenChange={vi.fn()} readOnly onStartGoal={vi.fn()} />);

    expect(screen.getByTestId("goal-condition")).toBeDisabled();
    expect(screen.getByTestId("goal-start")).toBeDisabled();
  });
});
