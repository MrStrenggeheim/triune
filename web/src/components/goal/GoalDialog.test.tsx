// Modified for Triune.
import type * as GoalApiModule from "@/lib/goalApi";

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoalDialog, parseGoalBudget } from "./GoalDialog";
import type { Goal } from "@/lib/goalApi";
import { clearGoal, getGoal, setGoal, updateGoalStatus } from "@/lib/goalApi";

vi.mock("@/lib/goalApi", async (importOriginal) => {
  const actual = await importOriginal<typeof GoalApiModule>();
  return {
    ...actual,
    clearGoal: vi.fn(),
    getGoal: vi.fn(),
    setGoal: vi.fn(),
    updateGoalStatus: vi.fn(),
  };
});

const mockGetGoal = vi.mocked(getGoal);
const mockSetGoal = vi.mocked(setGoal);
const mockClearGoal = vi.mocked(clearGoal);
const mockUpdateGoalStatus = vi.mocked(updateGoalStatus);

const ACTIVE_GOAL: Goal = {
  objective: "Ship goal mode",
  status: "active",
  tokenBudget: 40000,
  tokensUsed: 1200,
  timeUsedSeconds: 125,
  createdAt: 1,
  updatedAt: 2,
};

function renderDialog({
  goal = ACTIVE_GOAL,
  readOnly = false,
  conversationId = "conv_codex",
  onGoalChange = vi.fn(),
}: {
  goal?: Goal | null;
  readOnly?: boolean;
  conversationId?: string | null;
  onGoalChange?: (goal: Goal | null) => void;
} = {}) {
  const onOpenChange = vi.fn();
  render(
    <GoalDialog
      open
      onOpenChange={onOpenChange}
      conversationId={conversationId}
      readOnly={readOnly}
      goal={goal}
      onGoalChange={onGoalChange}
    />,
  );
  return { onGoalChange, onOpenChange };
}

describe("GoalDialog", () => {
  beforeEach(() => {
    mockGetGoal.mockResolvedValue({ goal: ACTIVE_GOAL });
    mockSetGoal.mockResolvedValue({ goal: ACTIVE_GOAL });
    mockClearGoal.mockResolvedValue({ cleared: true });
    mockUpdateGoalStatus.mockImplementation(async (_sessionId, status) => ({
      goal: { ...ACTIVE_GOAL, status },
    }));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // TRIUNE-FULL-AUDIT-035d379118f8cd
  it.skip("loads the current goal when opened", async () => {
    const { onGoalChange } = renderDialog({ goal: null });

    expect(screen.getByText("Loading goal")).toBeInTheDocument();
    await waitFor(() => expect(mockGetGoal).toHaveBeenCalledWith("conv_codex"));
    expect(onGoalChange).toHaveBeenCalledWith(ACTIVE_GOAL);
  });

  // TRIUNE-FULL-AUDIT-da48c7ea286752
  it.skip("displays the current goal summary", async () => {
    renderDialog();

    await waitFor(() => expect(mockGetGoal).toHaveBeenCalledWith("conv_codex"));
    expect(screen.getByTestId("goal-current")).toHaveTextContent("Ship goal mode");
    expect(screen.getByTestId("goal-current")).toHaveTextContent("1,200 / 40,000 tokens / 2 min");
  });

  // TRIUNE-FULL-AUDIT-345695016c9156
  it.skip("lets an unbreakable objective wrap inside the summary card", async () => {
    renderDialog();

    await waitFor(() => expect(mockGetGoal).toHaveBeenCalledWith("conv_codex"));
    const objective = within(screen.getByTestId("goal-current")).getByText("Ship goal mode");
    expect(objective).toHaveClass("wrap-anywhere");
  });

  // TRIUNE-FULL-AUDIT-b2e33315ac1308
  it.skip("saves a trimmed objective, token budget, and selected status", async () => {
    const updatedGoal = { ...ACTIVE_GOAL, objective: "Finish tests", status: "paused" };
    mockSetGoal.mockResolvedValueOnce({ goal: updatedGoal });
    const { onGoalChange } = renderDialog({ goal: null });
    await waitFor(() => expect(mockGetGoal).toHaveBeenCalled());

    fireEvent.change(screen.getByTestId("goal-objective"), {
      target: { value: "  Finish tests  " },
    });
    fireEvent.change(screen.getByTestId("goal-token-budget"), {
      target: { value: "123" },
    });
    fireEvent.click(screen.getByTestId("goal-mode-paused"));
    fireEvent.click(screen.getByTestId("goal-save"));

    await waitFor(() =>
      expect(mockSetGoal).toHaveBeenCalledWith("conv_codex", {
        objective: "Finish tests",
        tokenBudget: 123,
        status: "paused",
      }),
    );
    expect(onGoalChange).toHaveBeenLastCalledWith(updatedGoal);
  });

  // TRIUNE-FULL-AUDIT-7b1a7a7923857c
  it.skip("preserves Codex-owned statuses when keep-current mode is selected", async () => {
    const blockedGoal = { ...ACTIVE_GOAL, status: "blocked" };
    mockGetGoal.mockResolvedValueOnce({ goal: blockedGoal });
    renderDialog({ goal: blockedGoal });
    await waitFor(() => expect(screen.getByTestId("goal-mode-keep")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("goal-save"));

    await waitFor(() =>
      expect(mockSetGoal).toHaveBeenCalledWith(
        "conv_codex",
        expect.objectContaining({ status: undefined }),
      ),
    );
  });

  // TRIUNE-FULL-AUDIT-92403c06a6daae
  it.skip("shows validation errors without calling the API", async () => {
    renderDialog({ goal: null });
    await waitFor(() => expect(mockGetGoal).toHaveBeenCalled());

    fireEvent.change(screen.getByTestId("goal-objective"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("goal-save"));
    expect(await screen.findByText("Goal objective cannot be empty.")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("goal-objective"), {
      target: { value: "Do the work" },
    });
    fireEvent.change(screen.getByTestId("goal-token-budget"), { target: { value: "1.5" } });
    fireEvent.click(screen.getByTestId("goal-save"));
    expect(
      await screen.findByText("Token budget must be a positive whole number."),
    ).toBeInTheDocument();
    expect(mockSetGoal).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-5a086ec109b165
  it.skip("clears and pauses or resumes goals", async () => {
    const { onGoalChange } = renderDialog();
    await waitFor(() => expect(mockGetGoal).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId("goal-pause"));
    await waitFor(() => expect(mockUpdateGoalStatus).toHaveBeenCalledWith("conv_codex", "paused"));

    cleanup();
    renderDialog({ goal: { ...ACTIVE_GOAL, status: "blocked" }, onGoalChange });
    await waitFor(() => expect(mockGetGoal).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId("goal-resume"));
    await waitFor(() =>
      expect(mockUpdateGoalStatus).toHaveBeenLastCalledWith("conv_codex", "active"),
    );

    fireEvent.click(screen.getByTestId("goal-clear"));
    await waitFor(() => expect(mockClearGoal).toHaveBeenCalledWith("conv_codex"));
    expect(onGoalChange).toHaveBeenLastCalledWith(null);
  });

  // TRIUNE-FULL-AUDIT-b499f11841f7c7
  it.skip("disables write actions in read-only mode", async () => {
    renderDialog({ readOnly: true });
    await waitFor(() => expect(mockGetGoal).toHaveBeenCalled());

    expect(screen.getByTestId("goal-objective")).toBeDisabled();
    expect(screen.getByTestId("goal-token-budget")).toBeDisabled();
    expect(screen.getByTestId("goal-save")).toBeDisabled();
    expect(screen.getByTestId("goal-clear")).toBeDisabled();
    expect(screen.getByTestId("goal-pause")).toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-1f73ae85ebe1b5
  it.skip("surfaces API errors", async () => {
    mockGetGoal.mockRejectedValueOnce(new Error("runner is asleep"));
    renderDialog({ goal: null });

    expect(await screen.findByText("Could not read goal: runner is asleep")).toBeInTheDocument();
  });
});

describe("goal budget parsing", () => {
  // TRIUNE-FULL-AUDIT-cb990fc9ea5356
  it.skip("returns null for blank budgets and parses positive safe integers", () => {
    expect(parseGoalBudget(" ")).toBeNull();
    expect(parseGoalBudget("40000")).toBe(40000);
  });

  // TRIUNE-FULL-AUDIT-59e84582271979
  it.skip("rejects non-positive, fractional, and unsafe budgets", () => {
    expect(() => parseGoalBudget("0")).toThrow(/positive whole number/);
    expect(() => parseGoalBudget("1.5")).toThrow(/positive whole number/);
    expect(() => parseGoalBudget("9007199254740992")).toThrow(/positive whole number/);
  });
});
