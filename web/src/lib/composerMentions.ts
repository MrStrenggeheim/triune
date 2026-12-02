// Modified for Triune.
import {
  serializeContextReference,
  referenceIdentity,
  type ComposerReference,
} from "./contextReferences";
import type { ComposerAttachment } from "@/store/chatStore";
import { nativeCodingAgentForHarness } from "@/lib/nativeCodingAgents";
import { titledMarkdownLink } from "./markdownText";

/**
 * Pure ``@``-file-mention utilities shared by the in-session composer
 * (``ChatPage``) and the new-session launcher (``NewChatDialog``). Kept free of
 * React/state so both surfaces parse, serialize, and mark up tagged paths
 * identically — and so the trigger logic is unit-testable without rendering.
 */

/** An active ``@``-file-mention being typed in a composer. */
export interface MentionState {
  /**
   * Text typed after the ``@``, which doubles as a path:
   * the part up to the last ``/`` is the directory being browsed, the rest
   * filters that directory's entries. E.g. ``"src/fo"`` browses ``src`` and
   * filters by ``"fo"``; ``"src/"`` browses ``src`` with no filter.
   */
  query: string;
  /** Index of the ``@`` character in the textarea value. */
  start: number;
  /** Caret index (one past the last query char) — end of the token. */
  end: number;
}

/**
 * A workspace path tagged in a composer — via the ``@``-mention menu
 * (file/folder) or the file viewer's "Attach to agent" button (line range).
 * Structurally identical to the store's queued attachment, so it is the same
 * type: a chip drained from ``pendingComposerAttachments`` is a ``MentionItem``
 * unchanged.
 */
export type MentionItem = ComposerAttachment & { reference?: ComposerReference };

/** Serialize a tagged item to the path string that goes inside its marker. */
export function mentionItemPath(item: MentionItem): string {
  if (item.reference) return `chat:${referenceIdentity(item.reference)}`;
  if (item.lineRange) return `${item.path}:${item.lineRange.start}-${item.lineRange.end}`;
  return item.isDir ? `${item.path}/` : item.path;
}

const MENTION_RE = /(?:^|[\s\uFFFC])@([^@\r\n\u2028\u2029\uFFFC]*)$/;

/** Find a candidate before the caret, within one line and outside existing chips. */
export function detectMentionAt(text: string, caret: number): MentionState | null {
  const match = MENTION_RE.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[1];
  return { query, start: caret - query.length - 1, end: caret };
}

/** Continue an active query across spaces, or start one from a newly typed @. */
export function mentionAfterEdit(
  previous: string,
  text: string,
  caret: number,
  active: MentionState | null,
): MentionState | null {
  const candidate = detectMentionAt(text, caret);
  if (!candidate) return null;
  const { start } = candidate;
  if (
    active?.start === start &&
    previous.slice(0, start + 1) === text.slice(0, start + 1) &&
    previous.slice(active.end) === text.slice(caret)
  )
    return candidate;

  // Exclude the unchanged suffix first, including identical text after an insertion.
  const suffix = text.slice(caret);
  const previousEnd = previous.endsWith(suffix) ? previous.length - suffix.length : previous.length;
  if (start < previousEnd && previous.slice(0, start + 1) === text.slice(0, start + 1)) return null;
  return candidate;
}

/**
 * Build the attachment marker for an "@"-tagged workspace ``path``, in the
 * wording the given native harness's executor uses for file delivery.
 *
 * Claude / pi / cursor executors emit ``[Attached: <path>]``; codex emits
 * ``[Attached file: <path>]`` (``codex_native_executor.py``). Both forms are
 * stripped from seeded titles by ``_ATTACHMENT_MARKER_RE``, but matching the
 * vendor's own wording keeps the marker consistent with what codex echoes
 * back in its mirrored transcript.
 *
 * Resolves the harness through ``nativeCodingAgentForHarness`` so reversed
 * spellings (``native-codex``) canonicalize to the same wording as
 * ``codex-native`` rather than silently falling through to the default.
 *
 * :param harness: The session harness, e.g. ``"codex-native"``.
 * :param path: Workspace-relative file path.
 * :returns: A single-line ``[Attached…: <path>]`` marker.
 */
export function mentionMarkerFor(harness: string | null, path: string): string {
  const isCodex = nativeCodingAgentForHarness(harness)?.key === "codex";
  return isCodex ? `[Attached file: ${path}]` : `[Attached: ${path}]`;
}

/** Default cap on how many mention rows the menu renders for one directory. */
export const MENTION_MATCH_CAP = 50;

/**
 * Split a mention query into the directory being browsed and the filter typed
 * within it. ``"src/fo"`` → browse ``"src"``, filter ``"fo"``; ``"src/"`` →
 * browse ``"src"``, no filter; ``"fo"`` → browse root (``""``), filter ``"fo"``.
 */
export function parseMentionToken(query: string): { dir: string; filter: string } {
  const slash = query.lastIndexOf("/");
  return slash >= 0
    ? { dir: query.slice(0, slash), filter: query.slice(slash + 1) }
    : { dir: "", filter: query };
}

/**
 * Rank exact, prefix and substring matches, then folders and names, and cap
 * the list. Generic over any ``{ name, type }`` row so
 * both the workspace-API and host-filesystem sources share one ranking. The cap
 * trims only the rendered *list*, never what gets delivered.
 */
export function rankMentionEntries<
  T extends { name: string; type: string; matchesQuery?: boolean },
>(entries: T[], filter: string, cap: number = MENTION_MATCH_CAP): T[] {
  const needle = filter.toLowerCase();
  const relevance = (name: string) => {
    const normalized = name.toLowerCase();
    return normalized === needle ? 0 : normalized.startsWith(needle) ? 1 : 2;
  };
  return entries
    .filter((e) => e.matchesQuery || e.name.toLowerCase().includes(needle))
    .sort((a, b) => {
      const score = relevance(a.name) - relevance(b.name);
      if (score) return score;
      if ((a.type === "directory") !== (b.type === "directory"))
        return a.type === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    })
    .slice(0, cap);
}

/**
 * Assemble the attachment preamble prepended to an outgoing message: one
 * harness-aware marker per tagged item, on its own line, terminated by a blank
 * line. Returns ``""`` when nothing is tagged.
 */
export function buildMentionPreamble(items: MentionItem[], harness: string | null): string {
  const markers = items
    .map((item) =>
      item.reference
        ? serializeContextReference(item.reference)
        : mentionMarkerFor(harness, mentionItemPath(item)),
    )
    .filter(Boolean);
  return markers.length ? markers.join("\n") + "\n\n" : "";
}

// Keep the item and its position together through plain-string draft storage,
// quote moves and history recall. Unrecognized sequences remain ordinary text.
const mentionDelimiter = "\uFFFC";
export function inlineMentionToken(item: MentionItem): string {
  return mentionDelimiter + encodeURIComponent(JSON.stringify(item)) + mentionDelimiter;
}

export function inlineMentions(text: string) {
  const mentions: { start: number; token: string; item: MentionItem }[] = [];
  for (const match of text.matchAll(/\uFFFC([^\uFFFC\s]+)\uFFFC/g)) {
    try {
      const item = JSON.parse(decodeURIComponent(match[1]));
      if (typeof item?.path !== "string" || typeof item.isDir !== "boolean") continue;
      if (
        item.reference &&
        !(
          item.reference.version === 2 &&
          typeof item.reference.source_title === "string" &&
          typeof item.reference.source_id === "string" &&
          typeof item.reference.url === "string" &&
          /^(?:https?:\/\/|\/(?!\/))/.test(item.reference.url)
        )
      )
        continue;
      mentions.push({ start: match.index!, token: match[0], item: item as MentionItem });
    } catch {
      // Literal or incomplete markers are authored text.
    }
  }
  return mentions;
}

export function deliverInlineMentions(text: string, harness: string | null): string {
  let end = 0;
  let result = "";
  for (const { start, token, item } of inlineMentions(text)) {
    result +=
      text.slice(end, start) +
      (item.reference?.version === 2
        ? titledMarkdownLink(item.reference.source_title, item.reference.url)
        : mentionMarkerFor(harness, mentionItemPath(item)));
    end = start + token.length;
  }
  return result + text.slice(end);
}
