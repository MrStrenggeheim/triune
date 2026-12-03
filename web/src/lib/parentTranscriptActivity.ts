import type { Conversation } from "@/hooks/useConversations";
import type { ActiveResponse } from "@/store/types";
import type { Bubble, RenderItem } from "./renderItems";
import type { SessionStatus } from "./types";
import { waitAgentTargets } from "./subagentActivity";
import type { ChildSessionInfo } from "@/hooks/useChildSessions";

export type SessionActivity = Conversation["activity"];

function isAgentWait(item: RenderItem): boolean {
  return (
    item.kind === "tool" &&
    (item.execution.name === "wait_agent" || item.execution.name === "functions.wait_agent")
  );
}

/** Leave waits in the lifecycle stream and omit them from transcript rows and folds. */
export function withoutAgentWaitCards(bubbles: Bubble[]): Bubble[] {
  let visible: Bubble[] | undefined;
  for (const [index, bubble] of bubbles.entries()) {
    if (bubble.kind !== "assistant" || !bubble.items.some(isAgentWait)) {
      visible?.push(bubble);
      continue;
    }
    visible ??= bubbles.slice(0, index);
    const items = bubble.items.filter((item) => !isAgentWait(item));
    if (
      items.length ||
      bubble.lifecycle === "cancelled" ||
      (bubble.lifecycle === "failed" && bubble.error)
    ) {
      visible.push({ ...bubble, items });
    }
  }
  return visible ?? bubbles;
}

/** Display evidence for the parent only. Admission and interrupt controls use the store. */
export function parentTranscriptActivity(
  bubbles: Bubble[],
  response: ActiveResponse | null,
  status: SessionStatus,
  activity: SessionActivity,
  children: readonly ChildSessionInfo[] = [],
) {
  const tail = bubbles.findLast(
    (bubble) =>
      bubble.kind === "user" ||
      (bubble.kind === "assistant" &&
        bubble.items.some((item) => item.kind !== "subagent_activity")),
  );
  const assistant = tail?.kind === "assistant" ? tail : undefined;
  const lastItem = assistant?.items.findLast(
    (item) =>
      item.kind !== "subagent_activity" &&
      !(item.kind === "tool" && item.execution.name === "turn_diff"),
  );
  const sameResponse = !!assistant && response?.responseId === assistant.responseId;
  const streaming = response?.state === "streaming";
  const finalAnswer = lastItem?.kind === "text" && lastItem.phase === "final_answer";
  const settled =
    (!streaming || sameResponse) &&
    (finalAnswer || (sameResponse && response?.state === "completed"));
  if (status === "failed" || (sameResponse && response?.state === "cancelled")) return null;
  if (settled || (!streaming && status === "idle" && activity?.own_status === "idle")) {
    if (activity?.descendant_running === true && activity.own_status === "idle") {
      return { ready: true, label: "Parent ready · Child agent active" };
    }
    if (settled) return { ready: true, label: null };
  }
  if (
    (!streaming || sameResponse) &&
    lastItem?.kind === "tool" &&
    lastItem.state === "input-available"
  ) {
    const { name, arguments: args } = lastItem.execution;
    if (isAgentWait(lastItem))
      return {
        ready: false,
        waiting: true,
        label: `Waiting for ${waitAgentTargets(args, children)}`,
      };
    return { ready: false, label: `Running ${name}…` };
  }
  if (sameResponse && streaming && lastItem?.kind === "reasoning" && !lastItem.settled)
    return { ready: false, label: "Reasoning…" };
  if (sameResponse && streaming && lastItem?.kind === "text" && !lastItem.final)
    return { ready: false, label: "Responding…" };
  if (status === "waiting") return { ready: false, waiting: true, label: "Waiting…" };
  if (streaming || status === "running") return { ready: false, label: "Working…" };
  return null;
}
