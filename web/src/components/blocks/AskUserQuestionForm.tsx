// Modified for Triune.
// Question carousel for structured elicitation, with optional answers.

import { CheckIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { type ChangeEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { ClaudeQuestion } from "@/lib/askUserQuestion";
import { cn } from "@/lib/utils";
import { CONTROL_WITHIN_FOCUS_CLASS } from "@/lib/designContract";
import { selectionCardClass } from "@/components/ui/selection-card";
import { QuestionMarkdown } from "./QuestionMarkdown";
import { readResourceViewState, writeResourceViewState } from "@/lib/resourceViewStorage";

/**
 * Map from question id/text → either a single selected label
 * (single-select) or a list of labels (multi-select).
 */
export type AskUserQuestionAnswers = Record<string, string | string[]>;

interface AskUserQuestionFormProps {
  questions: ClaudeQuestion[];
  onSubmit: (answers: AskUserQuestionAnswers) => void;
  onReject: () => void;
  currentIndex?: number;
  onCurrentIndexChange?: (index: number) => void;
  showProgress?: boolean;
  showHeader?: boolean;
  draftKey?: string;
  presentation?: "message" | "popup" | "inbox";
}

/**
 * Derive the final answer for a question given the current state.
 * Returns ``null`` when the question is unanswered.
 *
 * Single-select: when the custom row is selected, the custom text
 * is the answer (and must be non-empty). Otherwise the selected
 * option label is the answer. Text editors preserve whitespace and allow empty text.
 *
 * Multi-select: the answer is the union of selected option labels
 * and (the custom text, when the custom row is selected and the
 * text is non-empty). Deduped so a typed value matching an already-
 * checked option doesn't appear twice.
 */
function answerForQuestion(
  question: ClaudeQuestion,
  selection: string | string[],
  customSelected: boolean,
  customText: string,
): string | string[] | null {
  const customValue = customText.trim();
  if (question.multiSelect) {
    const selected = Array.isArray(selection) ? selection : [];
    const all =
      customSelected && customValue ? Array.from(new Set([...selected, customValue])) : selected;
    return all.length > 0 ? all : null;
  }
  if (customSelected) {
    if (question.textInput) return customText;
    return customValue || null;
  }
  return typeof selection === "string" && selection ? selection : null;
}

function questionKey(question: ClaudeQuestion): string {
  return question.id && question.id.length > 0 ? question.id : question.question;
}

export function AskUserQuestionForm({
  questions,
  onSubmit,
  onReject,
  currentIndex: controlledIndex,
  onCurrentIndexChange,
  showProgress = true,
  showHeader = true,
  draftKey,
  presentation = "message",
}: AskUserQuestionFormProps) {
  const compact = presentation !== "message";
  const inInbox = presentation === "inbox";
  const storageKey = questions.some((question) => question.isSecret) ? undefined : draftKey;
  const [saved] = useState(() =>
    storageKey
      ? readResourceViewState<{
          index: number;
          selections: Record<string, string | string[]>;
          customSelected: Record<string, boolean>;
          customInputs: Record<string, string>;
          customTouched?: Record<string, boolean>;
        }>(storageKey)
      : undefined,
  );
  const [localIndex, setLocalIndex] = useState(saved?.index ?? 0);
  const currentIndex = Math.min(controlledIndex ?? localIndex, questions.length - 1);
  const setCurrentIndex = (index: number) => {
    setLocalIndex(index);
    onCurrentIndexChange?.(index);
  };

  // Per-question option selection. Single-select stores a string;
  // multi-select stores a deduped array.
  const [selections, setSelections] = useState<Record<string, string | string[]>>(() => {
    const initial: Record<string, string | string[]> = {};
    for (const q of questions) {
      initial[questionKey(q)] = q.multiSelect ? [] : "";
    }
    return { ...initial, ...saved?.selections };
  });

  // Per-question custom-input state. ``text`` is what the user
  // typed; ``selected`` is whether the custom row's radio/checkbox
  // is checked (which determines whether the typed text is part of
  // the answer).
  const [customSelected, setCustomSelected] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const q of questions) initial[questionKey(q)] = q.textInput !== undefined;
    return { ...initial, ...saved?.customSelected };
  });
  const [customInputs, setCustomInputs] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const q of questions) initial[questionKey(q)] = q.textInput?.default ?? "";
    return { ...initial, ...saved?.customInputs };
  });
  const [customTouched, setCustomTouched] = useState<Record<string, boolean>>(
    saved?.customTouched ?? {},
  );

  useEffect(() => {
    if (storageKey)
      writeResourceViewState(storageKey, {
        index: currentIndex,
        selections,
        customSelected,
        customInputs,
        customTouched,
      });
  }, [storageKey, currentIndex, selections, customSelected, customInputs, customTouched]);

  const handleSingleSelect = (key: string, label: string) => {
    // Single-select mutex: clicking a real option clears the
    // custom row selection so the radio group exposes exactly one
    // chosen value.
    setSelections((prev) => ({ ...prev, [key]: label }));
    setCustomSelected((prev) => ({ ...prev, [key]: false }));
  };

  const handleCustomToggleSingle = (key: string) => {
    // Selecting the custom row clears the real-option selection
    // for the same single-select mutex reason.
    setCustomSelected((prev) => ({ ...prev, [key]: true }));
    setSelections((prev) => ({ ...prev, [key]: "" }));
  };

  const handleMultiToggle = (key: string, label: string) => {
    setSelections((prev) => {
      const current = prev[key];
      const set = new Set(Array.isArray(current) ? current : []);
      if (set.has(label)) {
        set.delete(label);
      } else {
        set.add(label);
      }
      return { ...prev, [key]: Array.from(set) };
    });
  };

  const handleCustomToggleMulti = (key: string) => {
    setCustomSelected((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleCustomInput = (key: string, e: ChangeEvent<HTMLTextAreaElement>) => {
    const text = e.target.value;
    setCustomInputs((prev) => ({ ...prev, [key]: text }));
    setCustomTouched((prev) => ({ ...prev, [key]: true }));
    // Typing implies intent to use the custom answer — auto-check
    // the custom radio/checkbox so the user doesn't have to click
    // twice. Clearing the text doesn't auto-uncheck (the user may
    // want to retype).
    if (text && !customSelected[key]) {
      const question = questions.find((q) => questionKey(q) === key);
      if (question && !question.multiSelect) {
        handleCustomToggleSingle(key);
      } else {
        setCustomSelected((prev) => ({ ...prev, [key]: true }));
      }
    }
  };

  const handleSubmit = () => {
    const finalAnswers: AskUserQuestionAnswers = {};
    for (const q of questions) {
      const key = questionKey(q);
      const answer = answerForQuestion(
        q,
        selections[key] ?? "",
        customSelected[key] ?? false,
        customInputs[key] ?? "",
      );
      if (answer !== null) finalAnswers[key] = answer;
    }
    onSubmit(finalAnswers);
  };

  const answeredForNavigation = (question: ClaudeQuestion) => {
    const key = questionKey(question);
    const answer = answerForQuestion(
      question,
      selections[key] ?? "",
      customSelected[key] ?? false,
      customInputs[key] ?? "",
    );
    if (question.textInput && typeof answer === "string" && !answer.trim())
      return customTouched[key] === true;
    return answer !== null;
  };
  const answeredCount = questions.filter(answeredForNavigation).length;
  const current = questions[currentIndex];
  if (!current) return null;
  const currentKey = questionKey(current);
  const isFirst = currentIndex === 0;
  const isLast = currentIndex === questions.length - 1;
  const currentAnswered = answeredForNavigation(current);

  // Selected labels drive the preview render. Only PREDEFINED
  // options contribute previews — the custom row has no preview
  // to show. Single-select: 0 or 1 selected option (custom doesn't
  // contribute). Multi-select: 0 to N selected options.
  const selectedLabels: string[] = current.multiSelect
    ? Array.isArray(selections[currentKey])
      ? (selections[currentKey] as string[])
      : []
    : !customSelected[currentKey] &&
        typeof selections[currentKey] === "string" &&
        selections[currentKey]
      ? [selections[currentKey] as string]
      : [];
  const previewsToShow = current.options.filter(
    (opt) => selectedLabels.includes(opt.label) && opt.preview,
  );

  const allowCustomInput = current.isOther !== false;
  const customRowId = `${currentKey}__custom`;
  const customRowChecked = customSelected[currentKey] ?? false;
  const customRowValue = customInputs[currentKey] ?? "";

  return (
    <div className="flex flex-col gap-2 text-foreground" data-testid="ask-user-question-form">
      {!compact && (showProgress || (showHeader && current.header)) && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {showProgress && (
            <span data-testid="ask-user-question-progress">
              Question {currentIndex + 1} of {questions.length}
            </span>
          )}
          {showHeader && current.header && (
            <span className="text-muted-foreground text-sm rounded bg-muted px-1.5 py-0.5">
              {current.header}
            </span>
          )}
        </div>
      )}

      <fieldset
        key={currentKey}
        className={cn("flex flex-col gap-2", compact ? "min-w-0" : "mb-2")}
        data-testid="ask-user-question-section"
      >
        <legend
          className={cn(
            "text-foreground text-ui flex items-center gap-2 mb-2",
            compact ? "font-semibold" : "font-medium",
          )}
        >
          <QuestionMarkdown>{current.question}</QuestionMarkdown>
        </legend>
        <div className="flex flex-col gap-2">
          {current.options.map((opt) => {
            const inputId = `${currentKey}-${opt.label}`;
            if (current.multiSelect) {
              const sel = selections[currentKey];
              const checked = Array.isArray(sel) && sel.includes(opt.label);
              return (
                <label key={opt.label} htmlFor={inputId} className={choiceRowClass(checked)}>
                  <input
                    type="checkbox"
                    id={inputId}
                    checked={checked}
                    onChange={() => handleMultiToggle(currentKey, opt.label)}
                    className={choiceInputClass}
                  />
                  <span className="flex min-w-0 flex-col break-words">
                    <span>{opt.label}</span>
                    {opt.description && (
                      <span className="text-muted-foreground text-sm">
                        <QuestionMarkdown>{opt.description}</QuestionMarkdown>
                      </span>
                    )}
                  </span>
                </label>
              );
            }
            const sel = selections[currentKey];
            const checked = sel === opt.label && !customSelected[currentKey];
            return (
              <label key={opt.label} htmlFor={inputId} className={choiceRowClass(checked)}>
                <input
                  type="radio"
                  id={inputId}
                  name={currentKey}
                  checked={checked}
                  onChange={() => handleSingleSelect(currentKey, opt.label)}
                  className={choiceInputClass}
                />
                <span className="flex min-w-0 flex-col break-words">
                  <span>{opt.label}</span>
                  {opt.description && (
                    <span className="text-muted-foreground text-sm">
                      <QuestionMarkdown>{opt.description}</QuestionMarkdown>
                    </span>
                  )}
                </span>
              </label>
            );
          })}
          {allowCustomInput && (
            /* Custom-input row — visually "one more option" with a
               matching radio/checkbox prefix, so the user picks
               between predefined options and free-form input the
               same way. */
            <label htmlFor={customRowId} className={choiceRowClass(customRowChecked)}>
              <input
                type={current.multiSelect ? "checkbox" : "radio"}
                id={customRowId}
                name={current.multiSelect ? undefined : currentKey}
                checked={customRowChecked}
                onChange={() =>
                  current.multiSelect
                    ? handleCustomToggleMulti(currentKey)
                    : handleCustomToggleSingle(currentKey)
                }
                className={choiceInputClass}
                aria-label="Custom answer"
                data-testid="ask-user-question-custom-toggle"
              />
              {/* ``field-sizing-content`` (Tailwind v4 / CSS) auto-grows
                  the textarea to fit its content, so typing past the
                  first line wraps and expands downward instead of
                  scrolling within a fixed single row. */}
              <textarea
                rows={1}
                placeholder="Type something"
                aria-label="Custom answer text"
                value={customRowValue}
                onChange={(e) => handleCustomInput(currentKey, e)}
                data-testid="ask-user-question-custom-input"
                className="field-sizing-content min-w-0 flex-1 resize-none rounded-sm bg-transparent text-ui placeholder:text-muted-foreground outline-none"
              />
            </label>
          )}
        </div>
        {previewsToShow.length > 0 && (
          <div className="flex flex-col gap-1" data-testid="ask-user-question-previews">
            {previewsToShow.map((opt) => (
              <pre
                key={opt.label}
                className={cn(
                  "rounded bg-muted px-2 py-1 font-mono text-sm whitespace-pre-wrap",
                  presentation === "popup" ? "overflow-x-auto" : "wrap-anywhere",
                )}
              >
                {opt.preview}
              </pre>
            ))}
          </div>
        )}
      </fieldset>

      <div
        className={cn(
          "flex items-center gap-2",
          presentation === "popup" ? "flex-nowrap" : "flex-wrap",
          inInbox && "justify-end pt-1",
        )}
      >
        {(!inInbox || !isFirst) && (
          <Button
            size="sm"
            variant="outline"
            className={compact ? "min-w-11" : undefined}
            aria-label={compact ? "Previous" : undefined}
            onClick={() => setCurrentIndex(currentIndex - 1)}
            disabled={isFirst}
            data-testid="ask-user-question-prev"
            componentId="question.prev"
          >
            <ChevronLeftIcon className={cn("size-3.5", !compact && "mr-1")} />
            {!compact && "Previous"}
          </Button>
        )}
        <div
          className={cn("flex items-center gap-2", inInbox ? "flex-wrap justify-end" : "ml-auto")}
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onReject}
            componentId="question.cancel"
          >
            Decline
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={isLast ? handleSubmit : () => setCurrentIndex(currentIndex + 1)}
            data-testid={isLast ? "ask-user-question-submit" : "ask-user-question-next"}
            componentId={isLast ? "question.submit" : "question.next"}
          >
            {isLast ? <CheckIcon className="mr-1 size-3.5" /> : null}
            {isLast ? "Submit" : currentAnswered ? "Next" : "Skip"} ({answeredCount}/
            {questions.length}){!isLast && <ChevronRightIcon className="ml-1 size-3.5" />}
          </Button>
        </div>
      </div>
    </div>
  );
}

// CardRadioGroup uses buttons, which cannot contain the custom answer editor.
// Keep its selection treatment with native radio and checkbox semantics here.
function choiceRowClass(selected: boolean) {
  return cn(
    selectionCardClass(selected, "flex items-start gap-2 p-2 cursor-pointer text-ui"),
    CONTROL_WITHIN_FOCUS_CLASS,
  );
}

const choiceInputClass = "mt-1 size-4 shrink-0 accent-primary outline-none";
