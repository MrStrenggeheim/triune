// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { MarkdownManager } from "@tiptap/markdown";
import { nativeApprovalReceipt } from "@/components/blocks/NativeApprovalActions";
import type { Bubble, RenderItem } from "@/lib/renderItems";
import { messageInputKind } from "@/lib/messageCommunication";
import { parseSystemMessage } from "@/lib/systemMessage";
import { readChatFileMarkdown } from "@/lib/chatFileCards";
import { formatToolRunLabel } from "@/lib/toolTitle";
import { isForkItem } from "@/workbench/durableSubchat";
import { bubbleKey, collectBubbleMarkdown, extractUserText } from "./chatBubbleParts";
import { formatBubbleTimestamp } from "./MessageFooter";

type Style = "bold" | "italic" | "code" | "strike";
interface Span {
  start: number;
  length: number;
  style: Style;
}
interface TextContent {
  text: string;
  spans?: Span[];
  detail?: string;
}
interface Row extends TextContent {
  id: string;
  kind: "user" | "assistant" | "activity" | "status" | "error";
  header?: boolean;
  timestamp?: string;
  actions?: string[];
}

// Only row crosses the bridge. Keep source identities and callbacks in React.
interface Binding {
  row: Row;
  key: string;
  boundaryId?: string;
  itemId?: string;
  forkId?: string;
  copy?: () => string;
  answer?: string;
}

type Lexer = MarkdownManager["instance"];
type Token = ReturnType<Lexer["lexer"]>[number];
let markdown: Lexer | undefined;
const textCache = new WeakMap<object, TextContent>();

// Parse the message once with the editor's Markdown lexer. UIKit and JS both index UTF-16.
function prose(owner: object, source: string, sessionId?: string): TextContent {
  const cached = textCache.get(owner);
  if (cached) return cached;
  const spans: Span[] = [];
  let text = "";
  let detail: string | undefined;
  function write(tokens: Token[], blocks = false) {
    for (const token of tokens) {
      if (token.type === "space" || token.type === "def") continue;
      if (blocks && text && !text.endsWith("\n")) text += "\n\n";
      const start = text.length;
      let style: Style | undefined;
      switch (token.type) {
        case "br":
          text += "\n";
          break;
        case "hr":
          text += "—";
          break;
        case "list":
          for (const [index, item] of token.items.entries()) {
            if (index) text += "\n";
            text += token.ordered ? String(Number(token.start) + index) + ". " : "• ";
            write(item.tokens);
          }
          break;
        case "checkbox":
          text += token.checked ? "☑ " : "☐ ";
          break;
        case "table":
          detail = "View table";
          for (const cells of [token.header, ...token.rows]) {
            if (text.length > start) text += "\n";
            for (const [index, cell] of cells.entries()) {
              if (index) text += "  │  ";
              write(cell.tokens);
            }
          }
          break;
        case "html":
          if (!sessionId) {
            text += token.raw;
            break;
          }
          detail = "View formatted message";
          if (/^<br\s*\/?>$/i.test(token.raw)) text += "\n";
          break;
        case "code":
          if (sessionId && /^(?:triune-|vega-lite|mermaid)/i.test(token.lang ?? "")) {
            const language = token.lang?.split(/\s/)[0];
            if (language === "triune-file") {
              const { cards } = readChatFileMarkdown(token.raw, sessionId);
              const card = cards.get(0);
              detail =
                card?.attachment?.filename ?? card?.reference?.split(/[\\/]/).at(-1) ?? "View file";
            } else detail = "View " + language;
            break;
          }
          text += token.text;
          style = "code";
          break;
        case "codespan":
          text += token.text;
          style = "code";
          break;
        case "image":
        case "link":
          detail = token.type === "link" ? "Open links" : "View image";
          if (token.tokens) write(token.tokens);
          break;
        default:
          if (token.type === "strong" || token.type === "heading") style = "bold";
          if (token.type === "em" || token.type === "blockquote") style = "italic";
          if (token.type === "del") style = "strike";
          if ("tokens" in token && token.tokens) write(token.tokens);
          else text += "text" in token ? token.text : token.raw;
      }
      if (style && start < text.length) spans.push({ start, length: text.length - start, style });
    }
  }

  // Keep the same expansion threshold as the web prompt. Never send raw fenced data.
  const excerpt = source.slice(0, 12000).replace(/[\uD800-\uDBFF]$/, "");
  markdown ??= new MarkdownManager({ extensions: [] }).instance;
  write(markdown.lexer(excerpt), true);
  if (/\\\(|\\\[|\$\$/.test(source)) detail ??= "View formatted message";
  if (excerpt.length < source.length) detail = "Show full message";
  const result = { text, spans: spans.length ? spans : undefined, detail };
  textCache.set(owner, result);
  return result;
}

function activity(item: Exclude<RenderItem, { kind: "text" }>): string {
  switch (item.kind) {
    case "tool": {
      const { name, arguments: args } = item.execution;
      if (item.state === "output-available") return formatToolRunLabel([{ name, args }]);
      return (
        name +
        " · " +
        {
          "input-available": "Running",
          "output-error": "Failed",
          cancelled: "Cancelled",
          "no-output": "No result",
        }[item.state]
      );
    }
    case "native_tool":
      return item.label || item.toolType;
    case "reasoning":
      return "Reasoning";
    case "error":
      return item.title || "Error";
    case "policy_denied":
      return "Permission denied";
    case "retry":
      return "Retry " + item.attempt + " of " + item.maxAttempts;
    case "subagent_activity":
      return "Agent activity";
    case "elicitation":
      return "Request details";
    case "slash_command":
      return "/" + item.name;
    case "terminal_command":
      return "Terminal " + item.terminalKind;
  }
}

interface Options {
  conversationId: string;
  hidden?: ReadonlySet<string>;
  canFork: boolean;
  foldNarration: boolean;
  selection: string[];
}

export function nativeTranscriptRows(bubbles: readonly Bubble[], options: Options) {
  const rows: Row[] = [];
  const bindings = new Map<string, Binding>();
  const append = (binding: Binding) => {
    if (bindings.has(binding.row.id)) throw new Error("Ambiguous transcript row");
    bindings.set(binding.row.id, binding);
    rows.push(binding.row);
  };

  for (const bubble of bubbles) {
    const key = bubbleKey(bubble);
    const status = (text: string, kind: Row["kind"] = "activity") =>
      append({ key, row: { id: key, kind, text } });
    if (bubble.kind === "user") {
      const origin = messageInputKind(
        bubble.communication,
        bubble.userAuthored || bubble.shellCommand !== undefined,
        bubble.isMeta,
      );
      const raw =
        bubble.shellCommand !== undefined
          ? "!" + bubble.shellCommand
          : extractUserText(bubble.content);
      if (origin === "system") {
        const system = parseSystemMessage(raw);
        if (system?.kind !== "subagent_wake") status(system?.label ?? "System event");
        continue;
      }
      if (origin === "agent") {
        status(bubble.communication?.source_title || "Agent message");
        continue;
      }
      const content: TextContent =
        bubble.shellCommand !== undefined
          ? { text: raw, spans: [{ style: "code" as const, start: 0, length: raw.length }] }
          : prose(bubble, raw);
      const attachment = bubble.content.find((block) => "filename" in block || !("text" in block));
      const detail =
        (attachment && "filename" in attachment && attachment.filename) ||
        (attachment ||
        bubble.content.some((block) => "text" in block && /\[Attached(?: file)?:/.test(block.text))
          ? "View attachments"
          : content.detail);
      const committed = !bubble.pending && isForkItem(bubble.itemId);
      append({
        key,
        itemId: committed ? bubble.itemId : undefined,
        boundaryId: bubble.itemId,
        row: {
          id: key,
          kind: origin === "human" ? "user" : "assistant",
          ...content,
          detail: detail || (!content.text ? "View message" : undefined),
          timestamp: bubble.awaitingAgent
            ? "Awaiting agent"
            : bubble.pending
              ? "Pending"
              : (formatBubbleTimestamp(bubble.createdAtS) ?? undefined),
          actions: committed && content.text ? options.selection : [],
        },
      });
      continue;
    }
    if (bubble.kind !== "assistant") {
      switch (bubble.kind) {
        case "compaction":
          status("Context compacted", "status");
          break;
        case "compaction_loading":
          status("Compacting context…", "status");
          break;
        case "peer_delivery_notice":
          status("Delivery failed", "error");
          break;
        case "subagent_activity":
          status("Agent activity");
          break;
        case "routing_decision":
          status(bubble.model + (bubble.applied ? " · Applied" : " · Suggested"));
          break;
      }
      continue;
    }

    const answer = JSON.stringify([options.conversationId, bubble.stableId]);
    if (options.hidden?.has(answer)) {
      status("Answer hidden");
      continue;
    }
    const start = rows.length;
    const fold =
      options.foldNarration &&
      bubble.lifecycle === "completed" &&
      !bubble.items.some((item) => item.kind === "error" || item.kind === "policy_denied");
    const lastText = bubble.items.findLast((item) => item.kind === "text" && item.text.trim());
    for (const [index, item] of bubble.items.entries()) {
      // Loading an earlier part of a turn changes its bubble key. Anchor the
      // existing sections to their stored IDs, including calls sharing a group.
      const id =
        item.kind === "tool"
          ? JSON.stringify(["tool", item.responseId ?? bubble.responseId, item.execution.callId])
          : JSON.stringify([item.kind, bubble.responseId, item.itemId ?? [key, index]]);
      if (
        item.kind !== "text" ||
        (fold &&
          item.phase !== "final_answer" &&
          (item.phase === "commentary" || item !== lastText))
      ) {
        const error = item.kind === "error" || item.kind === "policy_denied";
        const receipt =
          item.kind === "elicitation"
            ? nativeApprovalReceipt(options.conversationId, item)
            : undefined;
        append({
          key,
          itemId: isForkItem(item.itemId) ? item.itemId : undefined,
          row: receipt
            ? { id, kind: "status", text: receipt, actions: ["web"] }
            : {
                id,
                kind: error ? "error" : "activity",
                text: item.kind === "text" ? "Earlier message" : activity(item),
              },
        });
        continue;
      }
      const content = prose(item, item.text, options.conversationId);
      const file = item.attachments?.[0];
      const detail = file ? file.filename || "View attachments" : content.detail;
      if (!content.text && !detail) continue;
      const itemId =
        isForkItem(item.itemId) && isForkItem(bubble.responseId) && item.final
          ? item.itemId
          : undefined;
      append({
        key,
        boundaryId: bubble.responseId,
        itemId,
        row: {
          id,
          kind: "assistant",
          ...content,
          detail,
          actions: itemId && content.text ? [...options.selection] : [],
        },
      });
    }
    if (bubble.lifecycle === "cancelled" || (bubble.lifecycle === "failed" && bubble.error)) {
      append({
        key,
        row: {
          id: JSON.stringify([key, null]),
          kind: "error",
          text: bubble.lifecycle === "cancelled" ? "Interrupted" : "Response failed",
        },
      });
    }
    if (rows.length === start) continue;
    rows[start].header = true;
    const last = bindings.get(rows[rows.length - 1].id);
    if (!last) continue;
    const actions = last.row.actions ?? [];
    last.row.actions = actions;
    last.row.timestamp = formatBubbleTimestamp(bubble.createdAtS) ?? undefined;
    if (bubble.items.some((item) => item.kind === "text" && item.text.trim())) {
      last.copy = () => collectBubbleMarkdown(bubble.items);
      actions.push("copy");
    }
    if (options.canFork && bubble.lifecycle !== "streaming") {
      last.forkId = bubble.items.findLast((item) => isForkItem(item.itemId))?.itemId ?? undefined;
      if (last.forkId) actions.push("fork");
    }
    if (isForkItem(bubble.responseId)) {
      last.boundaryId = bubble.responseId;
      actions.push("link");
    }
    if (options.hidden) {
      last.answer = answer;
      actions.push("report");
    }
  }
  return { rows, bindings };
}
