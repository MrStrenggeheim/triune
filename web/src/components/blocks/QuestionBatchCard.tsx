// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import "./questionBatchCard.css";
import { useState, type ReactNode } from "react";
import {
  ClockIcon,
  InfoIcon,
  MessageCircleCheckIcon,
  MessageCircleQuestionMark,
  XIcon,
} from "lucide-react";
import { ActivityRow } from "@/components/ActivityRow";
import { Badge } from "@/components/ui/badge";
import type { ClaudeQuestion } from "@/lib/askUserQuestion";
import type { ElicitationBlock } from "@/lib/blocks";
import { questionAnswer } from "@/lib/questionBatches";
import { QuestionMarkdown } from "./QuestionMarkdown";
import { QuestionPaginator } from "./QuestionPaginator";

export function QuestionBatchCard({
  questions,
  index,
  onIndexChange,
  status,
  response,
  children,
}: {
  questions: ClaudeQuestion[];
  index: number;
  onIndexChange: (index: number) => void;
  status: "pending" | "responded";
  response: ElicitationBlock["response"];
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(status === "pending");
  const current = questions[index] ?? questions[0];
  const pending = status === "pending";
  const action = response?.action;
  const declined = !pending && action === "decline";
  const unavailable = !pending && action === "auto_resolved" && response?.reason === "unavailable";
  // A decline notice can outlive its questions; every other state needs one.
  if (!current && !declined) return null;
  const label = pending
    ? "Needs input"
    : action === "accept"
      ? "Answered"
      : action === "decline"
        ? "Question declined"
        : action === "cancel"
          ? "Cancelled"
          : response?.reason === "unanswered"
            ? "Prompt expired"
            : unavailable
              ? "No longer available"
              : "Resolved elsewhere";
  const Icon = pending
    ? MessageCircleQuestionMark
    : action === "accept"
      ? MessageCircleCheckIcon
      : action === "decline"
        ? XIcon
        : response?.reason === "unanswered"
          ? ClockIcon
          : InfoIcon;
  const value = current && questionAnswer(current, response?.content);
  const redacted =
    current &&
    ((current.isSecret && value !== undefined) ||
      (Array.isArray(response?.["_meta"]?.redacted_questions) &&
        response["_meta"].redacted_questions.includes(current.id || current.question)));
  // An action-only resolution says nothing about which questions were skipped.
  const showQuestionInBody =
    declined || unavailable || (!pending && action === "accept" && !response?.content && !redacted);
  const answer =
    action === "accept"
      ? redacted
        ? "Answer hidden"
        : value === undefined
          ? "Unanswered"
          : Array.isArray(value)
            ? value.join(", ") || "Empty answer"
            : String(value) || "Empty answer"
      : label;
  return (
    <ActivityRow
      presentation="message"
      icon={<Icon aria-hidden="true" />}
      expanded={expanded}
      onExpandedChange={setExpanded}
      keepMounted={pending}
      title={
        <>
          <strong className="shrink-0 font-semibold">{label}</strong>
          {(current?.header || (current && !showQuestionInBody)) && (
            <span className="shrink-0 text-muted-foreground">·</span>
          )}
          {current?.header && (
            <Badge
              variant="secondary"
              className="max-w-[25%] shrink overflow-hidden font-normal text-muted-foreground"
            >
              {current.header}
            </Badge>
          )}
          {current && !showQuestionInBody && (
            <span className="question-preview min-w-0 truncate text-muted-foreground">
              <QuestionMarkdown>{current.question}</QuestionMarkdown>
            </span>
          )}
        </>
      }
      summary={
        showQuestionInBody && current ? (
          // With no answer to show, the answer line carries the question as context.
          <span className="question-answer-preview question-preview text-muted-foreground">
            <QuestionMarkdown>{current.question}</QuestionMarkdown>
          </span>
        ) : pending || !current ? (
          ""
        ) : (
          <span className="question-answer-preview text-foreground">{answer}</span>
        )
      }
      descriptionText={
        current && `${current.question}${pending || showQuestionInBody ? "" : ` ${answer}`}`
      }
      actions={
        <QuestionPaginator
          compactWhenNarrow={!pending}
          index={index}
          count={questions.length}
          onChange={onIndexChange}
        />
      }
    >
      {pending ? (
        children
      ) : showQuestionInBody ? (
        current && (
          <div className="min-w-0 break-words text-muted-foreground">
            <QuestionMarkdown>{current.question}</QuestionMarkdown>
          </div>
        )
      ) : (
        <div className="min-w-0 whitespace-pre-wrap break-words">
          <p className="text-foreground">{answer}</p>
        </div>
      )}
    </ActivityRow>
  );
}
