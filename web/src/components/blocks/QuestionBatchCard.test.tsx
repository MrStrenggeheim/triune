// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QuestionBatchCard } from "./QuestionBatchCard";

afterEach(cleanup);
const questions = [
  { id: "q0", question: "Original question?", header: "Scope", options: [], multiSelect: false },
  { id: "q1", question: "Another original?", options: [], multiSelect: false },
];
it("retains the same card/disclosure/header pager when a pending batch becomes answered", () => {
  const change = vi.fn();
  const { container, rerender } = render(
    <QuestionBatchCard
      questions={questions}
      index={0}
      onIndexChange={change}
      status="pending"
      response={null}
    >
      <p>Answer form</p>
    </QuestionBatchCard>,
  );
  const card = container.querySelector(".activity-row");
  const header = container.querySelector(".activity-message-header");
  const toggle = screen.getByRole("button", { name: "Collapse activity" });
  expect(screen.getAllByText("Question 1 of 2")).toHaveLength(1);
  rerender(
    <QuestionBatchCard
      questions={questions}
      index={0}
      onIndexChange={change}
      status="responded"
      response={{ action: "accept", content: { q0: "Exact answer", q1: "Other answer" } }}
    />,
  );
  expect(container.querySelector(".activity-row")).toBe(card);
  expect(container.querySelector(".activity-message-header")).toBe(header);
  expect(screen.getByRole("button", { name: "Collapse activity" })).toBe(toggle);
  expect(screen.getByText("Answered")).toHaveClass("font-semibold");
  expect(screen.getByText("Scope").nextElementSibling).toHaveTextContent("Original question?");
  expect(screen.getByText("Exact answer")).toHaveClass("text-foreground");
  expect(screen.getAllByText("Original question?")).toHaveLength(1);
  expect(container.querySelector(".activity-message-body")).toHaveTextContent(/^Exact answer$/);
  fireEvent.click(screen.getByRole("button", { name: "Next question" }));
  expect(change).toHaveBeenCalledWith(1);
  rerender(
    <QuestionBatchCard
      questions={questions}
      index={1}
      onIndexChange={change}
      status="responded"
      response={{ action: "accept", content: { q0: "Exact answer", q1: "Other answer" } }}
    />,
  );
  expect(screen.getAllByText("Another original?")).toHaveLength(1);
  expect(container.querySelector(".activity-message-body")).toHaveTextContent(/^Other answer$/);
  expect(screen.queryByText("Original question?")).toBeNull();
  fireEvent.click(toggle);
  expect(container.querySelector(".activity-message-header")).toContainElement(
    screen.getByTestId("ask-user-question-progress"),
  );
});
it("omits single-question pagination and missing categories, and distinguishes empty from unanswered", () => {
  const { rerender } = render(
    <QuestionBatchCard
      questions={[questions[1]]}
      index={0}
      onIndexChange={vi.fn()}
      status="responded"
      response={{ action: "accept", content: { q1: "" } }}
    />,
  );
  expect(screen.queryByText(/Question 1 of/)).toBeNull();
  expect(screen.queryByText("Scope")).toBeNull();
  expect(screen.getByText("Empty answer")).toBeVisible();
  rerender(
    <QuestionBatchCard
      questions={[questions[1]]}
      index={0}
      onIndexChange={vi.fn()}
      status="responded"
      response={{ action: "accept", content: {} }}
    />,
  );
  expect(screen.getByText("Unanswered")).toBeVisible();
});
it("keeps an action-only answer neutral until the receipt supplies details", () => {
  const props = { questions, index: 0, onIndexChange: vi.fn(), status: "responded" as const };
  const { container, rerender } = render(
    <QuestionBatchCard {...props} response={{ action: "accept" }} />,
  );
  expect(screen.getByText("Answered")).toBeVisible();
  expect(screen.getByText("Original question?")).toBeVisible();
  expect(container.innerHTML).not.toContain("Unanswered");
  fireEvent.click(screen.getByRole("button", { name: "Expand activity" }));
  expect(screen.getByText("Original question?")).toBeVisible();
  expect(container.innerHTML).not.toContain("Unanswered");
  rerender(
    <QuestionBatchCard
      {...props}
      response={{ action: "accept", _meta: { redacted_questions: ["q0"] } }}
    />,
  );
  expect(screen.getByText("Answer hidden")).toBeVisible();
});
it("never displays a secret value in the answered card or its title attributes", () => {
  const { container } = render(
    <QuestionBatchCard
      questions={[{ ...questions[0], isSecret: true }]}
      index={0}
      onIndexChange={vi.fn()}
      status="responded"
      response={{ action: "accept", content: { q0: "DO-NOT-DISPLAY" } }}
    />,
  );
  expect(screen.getByText("Answer hidden")).toBeVisible();
  expect(container.innerHTML).not.toContain("DO-NOT-DISPLAY");
  fireEvent.click(screen.getByRole("button", { name: "Expand activity" }));
  expect(container.innerHTML).not.toContain("DO-NOT-DISPLAY");
});
it("shows a declined batch with its questions and no invented answer", () => {
  const { container, rerender } = render(
    <QuestionBatchCard
      questions={questions}
      index={0}
      onIndexChange={vi.fn()}
      status="responded"
      response={{ action: "decline", content: { q0: "DO-NOT-DISPLAY" } }}
    />,
  );
  expect(screen.getByText("Question declined")).toHaveClass("font-semibold");
  expect(screen.getByTestId("ask-user-question-progress")).toHaveTextContent("Question 1 of 2");
  expect(screen.getAllByText("Original question?")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Expand activity" }));
  expect(container.querySelector(".activity-message-body")).toHaveTextContent(
    /^Original question\?$/,
  );
  expect(container.innerHTML).not.toContain("DO-NOT-DISPLAY");
  rerender(
    <QuestionBatchCard
      questions={[]}
      index={0}
      onIndexChange={vi.fn()}
      status="responded"
      response={{ action: "decline" }}
    />,
  );
  expect(container).toHaveTextContent(/^Question declined$/);
  expect(screen.queryByRole("button")).toBeNull();
});
