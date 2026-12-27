// Modified for Triune.
/**
 * Inbox page (``/inbox``) — every approval prompt waiting on the user,
 * across loaded sessions, rendered as actionable cards.
 *
 * Built entirely from existing primitives:
 *
 * - The shared sidebar caches carry
 *   `pending_elicitations_count` per row, kept live by the
 *   `WS /v1/sessions/updates` stream. Manual pagination grows the
 *   same caches used by the sidebar and its badge.
 * - Each session's snapshot (`GET /v1/sessions/{id}`) already replays
 *   the full pending `response.elicitation_request` event dicts; the
 *   per-session query key stays stable while row changes pushed over
 *   the socket invalidate exactly that session.
 * - Cards are the same `ApprovalCard` the chat renders, with a local
 *   submit handler (the chat store is single-conversation, so the
 *   inbox posts the verdict itself via `approve()` — same endpoint).
 *
 * Alongside approvals the inbox lists unseen file comments — draft
 * comments other users left on session files (`useCommentInbox`),
 * each iconed with the author's avatar pill. A comment clears when
 * it's actually opened in the file browser — the FileViewer records
 * it in the client-side seen registry (`useSeenComments`) while the
 * comments panel is open on its file; the "Open file" link deep-links
 * to exactly that (`?file=` + `?comment=` auto-opens the panel).
 *
 * It also lists sessions with unseen agent output — the same read-state
 * behind the sidebar's unread dot — previewing the latest reply. Opening
 * the session or "Mark as read" clears a row.
 *
 * Every kind renders as the same card: a one-line row (kind tile, label,
 * source chat, session link, time, disclosure) that expands in place. All
 * items sort newest first under recency headers ("Just now", "Earlier
 * today", …). Only the newest approval starts expanded; manual toggles are
 * keyed by item, so they stick as new items arrive. Tabs narrow the list
 * to "Unread" (comments + unread sessions) or "Awaiting response"
 * (approvals); the pick persists per device.
 *
 * Deliberately NOT here: dismissing approvals and mentions — neither
 * exists as a server concept. Resolving (or the prompt timing out) is
 * what clears an approval.
 */

import type { Query } from "@tanstack/react-query";
import type { Session } from "@/lib/types";
import { Component, createRef, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  HandIcon,
  InboxIcon,
  MessageCircleIcon,
  MessageCircleQuestionMarkIcon,
  ScrollTextIcon,
  type LucideIcon,
} from "lucide-react";
import { ApprovalCard, type SubmitApprovalFn } from "@/components/blocks/ApprovalCard";
import { schemaFields } from "@/components/blocks/ElicitationSchemaForm";
import {
  castAskUserQuestionPayload,
  exitPlanModePlan,
  parseAskUserQuestionPreview,
} from "@/lib/askUserQuestion";
import {
  captureTranscriptViewSnapshot,
  resolveTranscriptViewOffset,
  type TranscriptViewSnapshot,
} from "@/components/chat/Transcript";
import { hasTranscriptScrollOwner } from "@/hooks/useTranscriptDisclosureAnchor";
import { PageScroll } from "@/components/PageScroll";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { ContentSkeleton, OperationStatus } from "@/components/ui/loading";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSidebarData } from "@/hooks/useSidebarData";
import {
  isConversationUnseen,
  markConversationRead,
  useUnseenTick,
} from "@/hooks/useUnseenConversations";
import {
  collectInboxItems,
  collectUnreadInboxItems,
  groupInboxEntries,
  type CommentInboxItem,
  type InboxItem,
  type InboxSource,
  type UnreadInboxItem,
} from "@/lib/inbox";
import {
  isInboxFilter,
  readInboxFilter,
  writeInboxFilter,
  type InboxFilter,
} from "@/lib/inboxFilterPreferences";
import { latestOutputPreview } from "@/lib/lastAssistantText";
import { relativeTime } from "@/lib/relativeTime";
import { Link } from "@/lib/routing";
import { useOmnigentAnalytics } from "@/lib/analytics";
import {
  ApiError,
  approve,
  fetchSessionItemsPage,
  getSession,
  isElicitationUnavailable,
  type ElicitResult,
} from "@/lib/sessionsApi";
import { isCodexElicitation } from "@/lib/blocks";
import { userColor, userInitials } from "@/lib/userBadge";
import { cn } from "@/lib/utils";
import { conversationDisplayLabel } from "@/shell/sidebarNav";

/** A stale request stays inactive until its own session supplies a new snapshot. */
type RespondedMap = Record<
  string,
  | (ElicitResult & { attempt?: string })
  | { action: "auto_resolved"; reason: "unavailable"; attempt?: never; snapshot: string }
>;

const INBOX_TABS: { value: InboxFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "unread", label: "Unread" },
  { value: "awaiting", label: "Awaiting response" },
];

const EMPTY_STATES: Record<InboxFilter, { title: string; body: string }> = {
  all: {
    title: "Nothing waiting on you",
    body: "When an agent replies or needs your input, or someone comments on a file, it will show up here.",
  },
  unread: {
    title: "You’re all caught up",
    body: "New agent replies and unseen file comments will show up here.",
  },
  awaiting: {
    title: "No approvals waiting",
    body: "When an agent needs your input, it will show up here.",
  },
};

// Enough trailing items to step past a tool call or two after the final reply.
const PREVIEW_SCAN_ITEMS = 12;
const PREVIEW_MAX_CHARS = 280;

/** One inbox card, tagged by kind, with the epoch-seconds time it sorts and groups by. */
type InboxEntry =
  | { kind: "approval"; key: string; at: number; item: InboxItem }
  | { kind: "comment"; key: string; at: number; item: CommentInboxItem }
  | { kind: "unread"; key: string; at: number; item: UnreadInboxItem };

function approvalKey(item: InboxItem) {
  return JSON.stringify(["approval", item.resolveSessionId, item.elicitation.elicitationId]);
}

const TILE_TONES = {
  question: "bg-primary/12 text-primary",
  permission: "bg-yellow-500/12 text-yellow-600 dark:text-yellow-400",
  done: "bg-success/12 text-success",
  error: "bg-destructive/10 text-destructive",
} as const;

export function InboxPage() {
  const queryClient = useQueryClient();
  const { trackClick } = useOmnigentAnalytics();
  const {
    inbox: conversationsQuery,
    inboxRows: allRows,
    comments: commentInbox,
  } = useSidebarData();
  const [filter, setFilter] = useState<InboxFilter>(readInboxFilter);
  const [responded, setResponded] = useState<RespondedMap>({});
  const pendingSubmissions = useRef(new Map<string, RespondedMap[string]>());
  // Manual expand/collapse toggles keyed by entry key. Anything not in
  // the map falls back to the initial automatic expansion. Keying by id (not index) keeps a user's explicit toggles
  // stable when new items shift positions.
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});

  const { hasNextPage, isFetchingNextPage, fetchNextPage } = conversationsQuery;
  const rows = allRows.filter((c) => (c.pending_elicitations_count ?? 0) > 0);

  // Keep confirmed prompts mounted during refresh; row changes invalidate
  // the stable session query rather than replacing its cache identity.
  const previousSnapshotRows = useRef(new Map<string, string>());
  const snapshotRowsKey = JSON.stringify(
    rows.map((row) => [row.id, row.pending_elicitations_count, row.updated_at]),
  );
  useEffect(() => {
    const next = new Map<string, string>();
    for (const [id, count, updatedAt] of JSON.parse(snapshotRowsKey) as [
      string,
      number,
      number,
    ][]) {
      const version = JSON.stringify([count, updatedAt]);
      const previous = previousSnapshotRows.current.get(id);
      next.set(id, version);
      if (previous !== undefined && previous !== version) {
        void queryClient.invalidateQueries({ queryKey: ["inbox-elicitations", id] });
      }
    }
    previousSnapshotRows.current = next;
  }, [snapshotRowsKey, queryClient]);

  const snapshotQueries = useQueries({
    queries: rows.map((row) => ({
      queryKey: ["inbox-elicitations", row.id],
      queryFn: () => getSession(row.id),
      retry: 1,
      // The count and snapshot can disagree briefly while a native request re-parks.
      refetchInterval: (query: Query<Session>) =>
        query.state.data?.pendingElicitations?.length === 0 ||
        query.state.data?.pendingElicitations?.some((event) => {
          const params = event.params as Record<string, unknown> | undefined;
          return params?.native_delivery !== undefined;
        })
          ? 1000
          : false,
    })),
  });

  const sources: InboxSource[] = [];
  rows.forEach((row, i) => {
    const query = snapshotQueries[i];
    const snapshot = query?.data;
    // A transient refresh failure retains the draft; revoked/deleted access does not.
    const inaccessible =
      query?.error instanceof ApiError && [401, 403, 404].includes(query.error.status);
    if (snapshot && !inaccessible)
      sources.push({ row, pendingElicitations: snapshot.pendingElicitations ?? [] });
  });
  const items = collectInboxItems(sources);

  // Subscribed to the read-state mirror so "Mark as read" (here or in the
  // sidebar) drops the row immediately instead of on the next list poll.
  useUnseenTick();
  const unreadItems = collectUnreadInboxItems(allRows, isConversationUnseen);
  const showApprovals = filter !== "unread";
  const showUnread = filter !== "awaiting";

  // Latest-output preview per unread session. `updated_at` in the key
  // refetches after a new turn; a failed fetch just leaves the row bare.
  const previewQueries = useQueries({
    queries: unreadItems.map(({ row }) => ({
      queryKey: ["inbox-unread-preview", row.id, row.updated_at],
      queryFn: async () => {
        const page = await fetchSessionItemsPage(row.id, { limit: PREVIEW_SCAN_ITEMS });
        return latestOutputPreview(page.items, PREVIEW_MAX_CHARS) ?? null;
      },
      enabled: showUnread,
      staleTime: Infinity,
      retry: 1,
    })),
  });
  const previewBySession = new Map(
    unreadItems.map(({ row }, i) => [row.id, previewQueries[i]?.data ?? undefined]),
  );

  const visibleApprovals = showApprovals ? items : [];
  const visibleComments = showUnread ? commentInbox.items : [];
  const visibleUnread = showUnread ? unreadItems : [];
  const visibleCount = visibleApprovals.length + visibleComments.length + visibleUnread.length;
  const totalCount = items.length + commentInbox.items.length + unreadItems.length;
  const summary = [
    items.length > 0 && (items.length === 1 ? "1 approval" : `${items.length} approvals`),
    commentInbox.items.length > 0 &&
      (commentInbox.items.length === 1 ? "1 comment" : `${commentInbox.items.length} comments`),
    unreadItems.length > 0 && `${unreadItems.length} unread`,
  ]
    .filter(Boolean)
    .join(" · ");
  const emptyState = EMPTY_STATES[filter];

  const groups = groupInboxEntries<InboxEntry>([
    ...visibleApprovals.map((item) => ({
      kind: "approval" as const,
      key: approvalKey(item),
      at: item.row.updated_at,
      item,
    })),
    ...visibleComments.map((item) => ({
      kind: "comment" as const,
      key: `comment:${item.comment.id}`,
      at: item.comment.created_at,
      item,
    })),
    ...visibleUnread.map((item) => ({
      kind: "unread" as const,
      key: `unread:${item.row.id}`,
      at: item.row.updated_at,
      item,
    })),
  ]);
  const [automaticExpandedKey, setAutomaticExpandedKey] = useState<string | undefined>();
  const defaultExpandedKey = items.some((item) => approvalKey(item) === automaticExpandedKey)
    ? automaticExpandedKey
    : items[0] && approvalKey(items[0]);
  if (defaultExpandedKey !== automaticExpandedKey) setAutomaticExpandedKey(defaultExpandedKey);

  // A newer delivery attempt supersedes optimistic sending, even if the
  // old POST is still in flight. Other prompts retain their refresh behavior.
  const snapshotVersion = (id: string) =>
    JSON.stringify([id, queryClient.getQueryState(["inbox-elicitations", id])?.dataUpdateCount]);
  const snapshotVersionKey = JSON.stringify(
    snapshotQueries.map((query, i) => [rows[i].id, query.dataUpdatedAt]),
  );
  const isFirstRender = useRef(true);
  useEffect(() => {
    // Skip the first render — there are no stale verdicts yet.
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    setResponded((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      const stale = items
        .filter((item) => {
          const { elicitation } = item;
          const verdict = prev[approvalKey(item)];
          if (verdict?.action === "auto_resolved")
            return verdict.snapshot !== snapshotVersion(item.row.id);
          return (
            verdict &&
            (elicitation.nativeDelivery
              ? verdict.attempt !== elicitation.nativeDelivery.attempt
              : !pendingSubmissions.current.has(approvalKey(item)))
          );
        })
        .map(approvalKey);
      if (stale.length === 0) return prev;
      return Object.fromEntries(Object.entries(prev).filter(([id]) => !stale.includes(id)));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshotVersionKey]);

  // "Settled" gating for the empty state: while the session list is
  // still paging or ANY snapshot is in flight, an empty `items` only
  // means "not assembled yet" — showing "No approvals waiting" then
  // would be a lie. Failed snapshots also block the empty state (their
  // approvals exist, we just couldn't fetch them) and get a banner.
  const assembling =
    conversationsQuery.isLoading ||
    isFetchingNextPage ||
    snapshotQueries.some((q) => q.isLoading) ||
    commentInbox.isLoading;
  const failedSnapshots = snapshotQueries.filter((q) => q.isError);
  const failedSessionCount =
    failedSnapshots.length + commentInbox.failedCount + Number(Boolean(conversationsQuery.isError));

  // Keep the live Codex form and its choices mounted until the POST settles.
  const makeSubmit = (item: InboxItem): SubmitApprovalFn => {
    return (elicitationId, action, content, meta) => {
      const key = approvalKey(item);
      const codex = isCodexElicitation(item.elicitation);
      const snapshot = snapshotVersion(item.row.id);
      const attempt = item.elicitation.nativeDelivery?.attempt;
      const previous = pendingSubmissions.current.get(key);
      if (previous && previous.attempt === attempt) return;
      const verdict = {
        action,
        attempt,
        ...(content === undefined ? {} : { content }),
        ...(meta === undefined ? {} : { _meta: meta }),
      };
      pendingSubmissions.current.set(key, verdict);
      if (!codex) setResponded((prev) => ({ ...prev, [key]: verdict }));
      const submission = approve(item.resolveSessionId, elicitationId, {
        action,
        ...(content === undefined ? {} : { content }),
        ...(meta === undefined ? {} : { _meta: meta }),
      }).then(
        () => {
          if (pendingSubmissions.current.get(key) !== verdict) return;
          pendingSubmissions.current.delete(key);
          if (codex) setResponded((prev) => ({ ...prev, [key]: verdict }));
          void queryClient.invalidateQueries({ queryKey: ["conversations"] });
          const queryKey = ["inbox-elicitations", item.row.id];
          void queryClient
            .cancelQueries({ queryKey })
            .then(() => queryClient.invalidateQueries({ queryKey }));
        },
        (error) => {
          if (pendingSubmissions.current.get(key) !== verdict) return;
          pendingSubmissions.current.delete(key);
          if (codex) {
            if (isElicitationUnavailable(error) && snapshotVersion(item.row.id) === snapshot)
              setResponded((prev) => ({
                ...prev,
                [key]: { action: "auto_resolved", reason: "unavailable", snapshot },
              }));
            return;
          }
          // Roll back to pending so the buttons reappear and the user
          // can retry — same recovery the chat store uses.
          setResponded((prev) => {
            if (prev[key] !== verdict) return prev;
            const { [key]: _respondedVerdict, ...pendingVerdicts } = prev;
            return pendingVerdicts;
          });
        },
      );
      return codex ? submission : undefined;
    };
  };

  const renderEntry = (entry: InboxEntry) => {
    const expanded = expandedOverrides[entry.key] ?? entry.key === defaultExpandedKey;
    const onToggle = () => {
      trackClick(`inbox.${entry.kind}.toggle_expanded`, "button");
      setExpandedOverrides((prev) => ({ ...prev, [entry.key]: !expanded }));
    };
    const title = conversationDisplayLabel(entry.item.row);

    if (entry.kind === "approval") {
      const { item } = entry;
      const elicitationId = item.elicitation.elicitationId;
      const optimistic = responded[entry.key];
      const verdict =
        optimistic?.attempt === item.elicitation.nativeDelivery?.attempt ? optimistic : undefined;
      const { askUserQuestion, contentPreview, exitPlanMode, requestedSchema, url } =
        item.elicitation;
      const isPlan = exitPlanModePlan(exitPlanMode) !== null;
      const hasInlineSchema =
        (!url || url.startsWith("/approve/")) && schemaFields(requestedSchema).length > 0;
      const isQuestion =
        Boolean(
          castAskUserQuestionPayload(askUserQuestion) ??
          parseAskUserQuestionPreview(contentPreview),
        ) || hasInlineSchema;
      const kindLabel = isPlan ? "Plan review" : isQuestion ? "Question" : "Permission";
      const kindIcon = isPlan
        ? ScrollTextIcon
        : isQuestion
          ? MessageCircleQuestionMarkIcon
          : HandIcon;
      return (
        <InboxCard
          key={entry.key}
          entryKey={entry.key}
          testId="inbox-item"
          tile={
            <KindTile icon={kindIcon} tone={!isPlan && isQuestion ? "question" : "permission"} />
          }
          kindLabel={kindLabel}
          title={title}
          sessionId={item.row.id}
          openSessionComponentId="inbox.approval.open_session"
          at={entry.at}
          expanded={expanded}
          onToggle={onToggle}
        >
          <ApprovalCard
            elicitationId={elicitationId}
            runnerDelivery={item.elicitation.runnerDelivery}
            message={item.elicitation.message}
            phase={item.elicitation.phase}
            policyName={item.elicitation.policyName}
            contentPreview={item.elicitation.contentPreview}
            requestedSchema={item.elicitation.requestedSchema}
            url={item.elicitation.url}
            nativeDelivery={
              verdict && verdict.action !== "auto_resolved" && item.elicitation.nativeDelivery
                ? {
                    ...item.elicitation.nativeDelivery,
                    state: "sending",
                    action: verdict.action,
                  }
                : item.elicitation.nativeDelivery
            }
            status={
              verdict && !item.elicitation.nativeDelivery && !item.elicitation.runnerDelivery
                ? "responded"
                : "pending"
            }
            response={verdict ?? null}
            askUserQuestion={item.elicitation.askUserQuestion}
            exitPlanMode={item.elicitation.exitPlanMode}
            codexCommand={item.elicitation.codexCommand}
            allowAllEdits={item.elicitation.allowAllEdits}
            allowAutoMode={item.elicitation.allowAutoMode}
            permissionDirectories={item.elicitation.permissionDirectories}
            rememberScope={item.elicitation.rememberScope}
            codexPersistModes={item.elicitation.codexPersistModes}
            agyPermission={item.elicitation.agyPermission}
            onSubmit={makeSubmit(item)}
            requester={
              item.resolveSessionId !== item.row.id
                ? { sessionId: item.resolveSessionId, ancestorSessionId: item.row.id }
                : null
            }
            presentation="inbox"
          />
        </InboxCard>
      );
    }

    if (entry.kind === "comment") {
      const { comment } = entry.item;
      // Single-user mode stores no author; mirror CommentsPanel's "You"
      // fallback (the only human in that mode is the viewer).
      const author = comment.created_by ?? "You";
      return (
        <InboxCard
          key={entry.key}
          entryKey={entry.key}
          testId="inbox-comment"
          tile={
            // The author's avatar pill (same deterministic initials + color
            // as presence circles) says who left it at a glance.
            <Avatar className="size-8">
              <AvatarFallback
                className="font-medium text-white"
                style={{ backgroundColor: userColor(author) }}
              >
                {userInitials(author)}
              </AvatarFallback>
            </Avatar>
          }
          kindLabel="Comment"
          title={title}
          sessionId={entry.item.row.id}
          openSessionComponentId="inbox.comment.open_session"
          at={entry.at}
          expanded={expanded}
          onToggle={onToggle}
        >
          <p className="text-muted-foreground">
            <span className="font-medium text-foreground">{author}</span> commented on{" "}
            <code>{comment.path}</code>
          </p>
          {comment.anchor_content && (
            <p className="truncate font-mono text-sm text-muted-foreground">
              {comment.anchor_content.trim()}
            </p>
          )}
          <p className="whitespace-pre-wrap">{comment.body}</p>
          <InboxActions>
            <Button asChild size="sm">
              {/* Deep-link into the file browser with this comment selected —
                  opening it there marks it seen, which clears this item. */}
              <Link
                to={`/c/${entry.item.row.id}?file=${encodeURIComponent(comment.path)}&comment=${encodeURIComponent(comment.id)}`}
                componentId="inbox.comment.open_file"
              >
                Open file
                <ArrowRightIcon className="size-3.5" />
              </Link>
            </Button>
          </InboxActions>
        </InboxCard>
      );
    }

    const { item } = entry;
    const sessionId = item.row.id;
    const isError = item.kind === "error";
    const preview = previewBySession.get(sessionId);
    const markRead = () => {
      // Drop the toggle so a later reply re-surfaces the row collapsed.
      setExpandedOverrides(({ [entry.key]: _cleared, ...rest }) => rest);
      markConversationRead(sessionId, item.row.updated_at);
    };
    return (
      <InboxCard
        key={entry.key}
        entryKey={entry.key}
        testId="inbox-unread"
        dataKind={item.kind}
        tile={
          <KindTile
            icon={isError ? CircleAlertIcon : CircleCheckIcon}
            tone={isError ? "error" : "done"}
          />
        }
        kindLabel={isError ? "Error" : "Done"}
        title={title}
        sessionId={sessionId}
        openSessionComponentId="inbox.unread.open_session"
        onOpenSession={markRead}
        at={entry.at}
        expanded={expanded}
        onToggle={onToggle}
      >
        {preview && <p className="whitespace-pre-wrap">{preview}</p>}
        <InboxActions>
          <Button size="sm" onClick={markRead} componentId="inbox.unread.mark_read">
            Mark as read
          </Button>
        </InboxActions>
      </InboxCard>
    );
  };

  return (
    <PageScroll maxWidthClassName="max-w-[1140px]" contentClassName="px-2.5 min-[541px]:px-5">
      <div className="mb-4 flex items-center gap-3">
        <h1 className="text-[28px] font-medium">Inbox</h1>
        {totalCount > 0 && (
          <span
            title={summary}
            className="rounded-full bg-foreground px-2 py-0.5 text-sm font-medium text-card"
          >
            <span aria-hidden>{totalCount}</span>
            <span className="sr-only">{summary}</span>
          </span>
        )}
      </div>

      <Tabs
        value={filter}
        onValueChange={(value) => {
          if (!isInboxFilter(value)) return;
          setFilter(value);
          writeInboxFilter(value);
        }}
        componentId="inbox.filter"
        className="mb-4"
      >
        <TabsList variant="pill" aria-label="Inbox filter" className="gap-1">
          {INBOX_TABS.map(({ value, label }) => (
            <TabsTrigger key={value} value={value} className="h-7 flex-none px-3">
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {failedSessionCount > 0 && (
        <div
          data-testid="inbox-load-error"
          className="mb-4 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-ui"
        >
          <AlertTriangleIcon className="size-4 shrink-0 text-destructive" />
          <span className="flex-1">
            Couldn’t load inbox items from {failedSessionCount}{" "}
            {failedSessionCount === 1 ? "session" : "sessions"}.
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              failedSnapshots.forEach((q) => void q.refetch());
              commentInbox.retryFailed();
              if (conversationsQuery.isError) void conversationsQuery.refetch?.();
            }}
            componentId="inbox.retry"
          >
            Retry
          </Button>
        </div>
      )}

      {assembling && visibleCount === 0 && <ContentSkeleton label="Loading inbox…" rows={5} />}

      {!assembling && failedSessionCount === 0 && visibleCount === 0 && (
        <div className="flex flex-col items-center gap-2 py-16 text-center">
          <InboxIcon className="size-8 text-muted-foreground/50" />
          <p className="text-ui font-medium">
            {hasNextPage ? "Nothing waiting in these sessions" : emptyState.title}
          </p>
          <p className="text-sm text-muted-foreground">{emptyState.body}</p>
        </div>
      )}

      <InboxReaderAnchor>
        {groups.flatMap((group) => [
          <h2
            key={`group:${group.label}`}
            className="mt-2 text-sm font-normal text-muted-foreground first:mt-0"
          >
            {group.label}
          </h2>,
          ...group.entries.map(renderEntry),
        ])}
        {assembling && visibleCount > 0 && (
          <OperationStatus className="py-2">Checking remaining sessions…</OperationStatus>
        )}
      </InboxReaderAnchor>
      {hasNextPage && (
        <Button
          variant="outline"
          disabled={conversationsQuery.isFetching}
          onClick={() => void fetchNextPage()}
          componentId="inbox.load_more"
          loading={isFetchingNextPage}
          className="mt-4"
        >
          Load more sessions
        </Button>
      )}
    </PageScroll>
  );
}

const CARD_HEADER_ACTION =
  "shrink-0 max-[540px]:size-11 pointer-coarse:size-11 [&_svg]:size-[15px]";

function InboxCard({
  testId,
  entryKey,
  dataKind,
  tile,
  kindLabel,
  title,
  sessionId,
  openSessionComponentId,
  onOpenSession,
  at,
  expanded,
  onToggle,
  children,
}: {
  testId: string;
  entryKey: string;
  dataKind?: string;
  tile: ReactNode;
  kindLabel: string;
  title: string;
  sessionId: string;
  openSessionComponentId: string;
  onOpenSession?: () => void;
  /** Epoch seconds. */
  at: number;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const bodyId = useId();
  // Extend the disclosure hit area over the header while keeping the session link separate.
  return (
    <article
      data-testid={testId}
      data-inbox-key={entryKey}
      data-kind={dataKind}
      data-expanded={expanded}
      className={cn(
        "min-w-0 rounded-xl border border-border bg-background",
        expanded && "shadow-card",
      )}
    >
      <header className="relative flex items-center gap-1 px-2 py-1 min-[541px]:gap-2 min-[541px]:px-2.5 min-[541px]:py-2">
        <span className="shrink-0">{tile}</span>
        <span className="flex min-w-0 flex-1 items-baseline gap-1.25 text-sm">
          <strong className="shrink-0 font-semibold">{kindLabel}</strong>
          <span className="text-muted-foreground">from</span>
          <span className="truncate font-medium text-foreground" title={title}>
            {title}
          </span>
        </span>
        <Button
          asChild
          size="icon-sm"
          variant="ghost"
          className={cn(CARD_HEADER_ACTION, "relative z-10 text-muted-foreground")}
          aria-label="Open session"
        >
          <Link to={`/c/${sessionId}`} onClick={onOpenSession} componentId={openSessionComponentId}>
            <MessageCircleIcon aria-hidden />
          </Link>
        </Button>
        <time className="min-w-6 shrink-0 text-right text-xs text-muted-foreground">
          {relativeTime(at * 1000)}
        </time>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-expanded={expanded}
          aria-controls={expanded ? bodyId : undefined}
          aria-label={`${kindLabel}: ${title}`}
          tooltip={expanded ? "Collapse card" : "Expand card"}
          tooltipDescription={title}
          onClick={onToggle}
          className={cn(CARD_HEADER_ACTION, "static before:absolute before:inset-0")}
        >
          <ChevronDownIcon aria-hidden className={cn(!expanded && "-rotate-90")} />
        </Button>
      </header>
      {expanded && (
        <div
          id={bodyId}
          className="flex min-w-0 flex-col gap-1.5 px-2.5 pb-2.5 text-sm wrap-anywhere min-[541px]:pr-3.5 min-[541px]:pb-3 min-[541px]:pl-[50px]"
        >
          {children}
        </div>
      )}
    </article>
  );
}

function KindTile({ icon: Icon, tone }: { icon: LucideIcon; tone: keyof typeof TILE_TONES }) {
  return (
    <span className={cn("flex size-8 items-center justify-center rounded-md", TILE_TONES[tone])}>
      <Icon aria-hidden className="size-[18px]" />
    </span>
  );
}

function InboxActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-end gap-2 pt-1">{children}</div>;
}

// Capture in the pre-mutation lifecycle: user scrolls during a background
// fetch are already included, and no deferred restore can fight later input.
class InboxReaderAnchor extends Component<{ children: ReactNode }> {
  private root = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate() {
    const root = this.root.current;
    const scroller = root?.closest<HTMLElement>(".overflow-y-auto");
    if (!root || !scroller || hasTranscriptScrollOwner(scroller)) return null;
    const top = scroller.getBoundingClientRect().top;
    const anchor = [...root.querySelectorAll<HTMLElement>("[data-inbox-key]")].find(
      (element) => element.getBoundingClientRect().bottom > top,
    );
    const focused =
      document.activeElement instanceof HTMLElement &&
      this.root.current?.contains(document.activeElement)
        ? document.activeElement
        : null;
    const selection =
      focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement
        ? ([focused.selectionStart, focused.selectionEnd, focused.selectionDirection] as const)
        : null;
    const snapshot = captureTranscriptViewSnapshot({
      atBottom: false,
      scrollTop: scroller.scrollTop,
      anchor: anchor
        ? {
            key: anchor.dataset.inboxKey!,
            start: anchor.getBoundingClientRect().top - top + scroller.scrollTop,
          }
        : undefined,
    }) as Exclude<TranscriptViewSnapshot, { atBottom: true }>;
    return { scroller, scrollTop: scroller.scrollTop, snapshot, focused, selection };
  }

  override componentDidUpdate(
    _previousProps: Readonly<{ children: ReactNode }>,
    _previousState: Readonly<unknown>,
    captured: ReturnType<InboxReaderAnchor["getSnapshotBeforeUpdate"]>,
  ) {
    if (!captured) return;
    const { scroller, scrollTop, snapshot, focused, selection } = captured;
    // Moving an existing DOM node can blur it in browsers, even with stable keys.
    if (focused?.isConnected && document.activeElement === document.body) {
      focused.focus({ preventScroll: true });
      if (
        selection &&
        selection[0] !== null &&
        selection[1] !== null &&
        (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement)
      ) {
        focused.setSelectionRange(selection[0], selection[1], selection[2] ?? undefined);
      }
    }
    if (scroller.scrollTop !== scrollTop || hasTranscriptScrollOwner(scroller)) return;
    const top = scroller.getBoundingClientRect().top;
    const target = resolveTranscriptViewOffset(snapshot, (key) => {
      const anchor = [
        ...(this.root.current?.querySelectorAll<HTMLElement>("[data-inbox-key]") ?? []),
      ].find((element) => element.dataset.inboxKey === key);
      return anchor ? anchor.getBoundingClientRect().top - top + scroller.scrollTop : undefined;
    });
    if (Math.abs(target - scroller.scrollTop) > 0.5) scroller.scrollTop = target;
  }

  override render() {
    return (
      <div ref={this.root} className="flex flex-col gap-2.5">
        {this.props.children}
      </div>
    );
  }
}
