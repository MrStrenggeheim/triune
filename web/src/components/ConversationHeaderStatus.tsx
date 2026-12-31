import { Progress } from "@/components/ui/progress";
import { useNativeNavigationUsage } from "@/workbench/NativeNavigationBindings";
// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRightIcon, GaugeIcon, InfoIcon } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RuntimeNoticeIndicator } from "@/components/composer/RuntimeNoticeIndicator";
import { useRuntimeNotices, type RuntimeQuota } from "@/hooks/useRuntimeNotices";
import { useSessionHarnessAccount } from "@/hooks/useSessionHarnessAccount";
import { formatSessionCostUsd, formatTokenCount } from "@/lib/formatCost";
import { relativeTime } from "@/lib/relativeTime";
import type { ModelUsage } from "@/lib/types";
import { useConversationChatStore } from "@/workbench/ScopedChatStore";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import {
  harnessAccountUsageBoundaryKey,
  readHarnessAccountObservation,
} from "@/lib/harnessAccountBinding";

function recordedNumber(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

function observationDate(seconds: number | null): Date | null {
  if (recordedNumber(seconds) == null) return null;
  const date = new Date(seconds! * 1000);
  return Number.isFinite(date.getTime()) ? date : null;
}

const STALE_REPORT_MS = 5 * 60_000;

/** A refresh can return the same measurement while the account is idle. */
function staleAge(quota: RuntimeQuota): string | null {
  const observed = observationDate(quota.observed_at)?.getTime();
  return observed != null && Date.now() - observed >= STALE_REPORT_MS
    ? relativeTime(observed)
    : null;
}

function UsageBar({ percent, label }: { percent: number; label: string }) {
  const value = Math.min(percent, 100);
  return (
    <Progress
      value={value}
      aria-label={label}
      getValueLabel={() => `${Math.round(percent)}% used`}
    />
  );
}

function UsageDisclosure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Collapsible className="min-w-0">
      <CollapsibleTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="group -ml-1 justify-start px-1 text-muted-foreground"
        >
          <ChevronRightIcon className="size-3.5 group-data-[state=open]:rotate-90" />
          {label}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-[var(--popup-item-gap)] pt-[var(--popup-text-gap)]">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

const tokenScope = "This session, including descendants";

const tokenRows = [
  ["inputTokens", "Input"],
  ["outputTokens", "Output"],
  ["cacheReadInputTokens", "Cache read"],
  ["cacheCreationInputTokens", "Cache write"],
  ["totalTokens", "Total"],
] as const;

/** Cumulative accounting and provider allowances retain separate units and scopes. */
export function ConversationUsageContent({
  cost,
  usageByModel,
  quotas,
  quotasHidden = false,
  nativeSubagent = false,
  harness,
}: {
  cost: number | null;
  usageByModel: Record<string, ModelUsage> | null;
  quotas: RuntimeQuota[];
  /** Quotas are withheld while the account is confirmed, rather than unreported. */
  quotasHidden?: boolean;
  /** A sub-agent inside its parent's CLI process, which reports the limits for both. */
  nativeSubagent?: boolean;
  harness?: string | null;
}) {
  const claudeNative = harness === "claude-native";
  // Kiro's legacy USD-named field contains credits, with no verified USD conversion.
  const priced = !harness?.toLowerCase().includes("kiro");
  const sessionCost = priced ? recordedNumber(cost) : null;
  const models = Object.entries(usageByModel ?? {}).map(
    ([model, usage]) =>
      [
        model,
        {
          inputTokens: recordedNumber(usage.inputTokens),
          outputTokens: recordedNumber(usage.outputTokens),
          totalTokens: recordedNumber(usage.totalTokens),
          cacheReadInputTokens: recordedNumber(usage.cacheReadInputTokens),
          cacheCreationInputTokens: recordedNumber(usage.cacheCreationInputTokens),
          totalCostUsd: priced ? recordedNumber(usage.totalCostUsd) : null,
        },
      ] as const,
  );
  models.sort(([, left], [, right]) => (right.totalTokens ?? 0) - (left.totalTokens ?? 0));
  // Recorded totals already include cache buckets and descendants; never add those again.
  const sessionTokens =
    models.length > 0 && models.every(([, usage]) => usage.totalTokens != null)
      ? recordedNumber(models.reduce((total, [, usage]) => total + usage.totalTokens!, 0))
      : null;
  // Claude Code's status line carries a session cost but no cumulative token counts.
  const tokensUnreported =
    claudeNative && sessionTokens == null && (sessionCost != null || models.length > 0);
  const tokensReported =
    !claudeNative || models.some(([, usage]) => tokenRows.some(([key]) => usage[key] != null));
  return (
    <div className="flex min-w-0 flex-col gap-[var(--popup-inset)] [overflow-wrap:anywhere]">
      <section aria-label="Provider quotas" className="space-y-[var(--popup-item-gap)]">
        <h2 className="font-medium">Usage</h2>
        {!quotas.length && (
          <p className="text-sm text-muted-foreground">
            {!claudeNative || quotasHidden
              ? "No provider quota observation available."
              : nativeSubagent
                ? "Plan limits appear in the parent chat."
                : "No plan limits reported yet. Claude Code sends them with its next reply, on Pro, Max and Ultra plans only."}
          </p>
        )}
        <ul className="space-y-[var(--popup-item-gap)]">
          {quotas.map((quota) => {
            const percent = recordedNumber(quota.used_percent);
            const quotaPercent = percent != null && percent <= 100 ? percent : null;
            const reset = observationDate(quota.reset_at);
            const expired = reset != null && reset.getTime() <= Date.now();
            const age = quotaPercent != null && !expired ? staleAge(quota) : null;
            return (
              <li key={quota.id} className="space-y-[var(--popup-text-gap)]">
                <div className="flex flex-wrap items-baseline justify-between gap-x-[var(--popup-item-gap)] gap-y-[var(--popup-text-gap)]">
                  <span className="min-w-0">{quotaTitle(quota)}</span>
                  <span className="text-sm tabular-nums text-muted-foreground">
                    {quotaPercent != null ? `${Math.round(quotaPercent)}% used` : "Usage unknown"}
                  </span>
                </div>
                {quotaPercent != null && (
                  <UsageBar
                    percent={quotaPercent}
                    label={`${quota.provider} ${quota.window} allowance used`}
                  />
                )}
                {reset != null && (
                  <p className="text-sm text-muted-foreground">
                    Resets {reset.toLocaleString()}
                    {expired && <span className="block">Current availability unconfirmed</span>}
                  </p>
                )}
                {age != null && (
                  <p className="text-sm text-muted-foreground">
                    Reported {age} ago. Usage may have changed.
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        {quotas.length > 0 && (
          <UsageDisclosure label="Observation details">
            {quotas.map((quota) => {
              const observed = observationDate(quota.observed_at);
              const minutes = recordedNumber(quota.window_minutes);
              return (
                <div key={quota.id} className="space-y-[var(--popup-text-gap)]">
                  <p>
                    {quota.provider} · {quota.window}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {observed
                      ? `Observed ${observed.toLocaleString()}`
                      : "Observation time unavailable"}
                  </p>
                  {quota.status && (
                    <p className="text-sm text-muted-foreground">
                      Provider status: {quota.status.replaceAll("_", " ")}
                    </p>
                  )}
                  {minutes != null && (
                    <p className="text-sm text-muted-foreground">
                      Reported window: {minutes} minutes
                    </p>
                  )}
                  <p className="text-sm text-muted-foreground">Source: {quota.source_kind}</p>
                </div>
              );
            })}
          </UsageDisclosure>
        )}
      </section>
      <section
        aria-label="Session accounting"
        className="space-y-[var(--popup-item-gap)] border-t border-border pt-[var(--popup-inset)]"
      >
        <dl className="grid grid-cols-2 gap-[var(--popup-inset)]">
          {sessionCost != null && (
            <div className="min-w-0 space-y-[var(--popup-text-gap)]">
              <dt className="text-sm text-muted-foreground">Session cost</dt>
              <dd className="text-[length:calc(var(--text-ui)*1.5)] leading-tight font-medium tabular-nums">
                {formatSessionCostUsd(sessionCost)}{" "}
                <span className="text-sm font-normal text-muted-foreground">USD</span>
              </dd>
            </div>
          )}
          {sessionTokens != null && (
            <div className="min-w-0 space-y-[var(--popup-text-gap)]">
              <dt className="flex items-center gap-0.5 text-sm text-muted-foreground">
                Session tokens
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label="About session tokens"
                      tooltip={tokenScope}
                      className="size-5 pointer-coarse:after:absolute pointer-coarse:after:size-11"
                    >
                      <InfoIcon className="size-3.5" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent
                    aria-label="About session tokens"
                    className="w-fit max-w-[calc(100vw-2rem)] text-sm"
                  >
                    {tokenScope}
                  </PopoverContent>
                </Popover>
              </dt>
              <dd className="text-[length:calc(var(--text-ui)*1.5)] leading-tight font-medium tabular-nums">
                {formatTokenCount(sessionTokens)}
              </dd>
            </div>
          )}
        </dl>
        {sessionCost == null && sessionTokens == null && (
          <p className="text-sm text-muted-foreground">Session accounting unavailable.</p>
        )}
        {tokensUnreported && (
          <p className="text-sm text-muted-foreground">
            Session tokens unavailable. Claude Code sends a session cost but no token total.
          </p>
        )}
        {models.length > 0 && (
          <UsageDisclosure label={tokensReported ? "Token breakdown" : "Cost by model"}>
            {models.map(([model, usage]) => (
              <div key={model} className="min-w-0 space-y-[var(--popup-text-gap)]">
                <h4>{model}</h4>
                <dl>
                  {tokenRows.map(
                    ([key, label]) =>
                      usage[key] != null && (
                        <div
                          key={key}
                          className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-[var(--popup-inset)] py-[var(--popup-text-gap)]"
                        >
                          <dt className="text-muted-foreground">{label}</dt>
                          <dd className="text-right tabular-nums">{usage[key].toLocaleString()}</dd>
                        </div>
                      ),
                  )}
                  {usage.totalCostUsd != null && (
                    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-[var(--popup-inset)] py-[var(--popup-text-gap)]">
                      <dt className="text-muted-foreground">Cost</dt>
                      <dd className="text-right tabular-nums">
                        {formatSessionCostUsd(usage.totalCostUsd)} USD
                      </dd>
                    </div>
                  )}
                </dl>
              </div>
            ))}
          </UsageDisclosure>
        )}
      </section>
    </div>
  );
}

function quotaDuration(quota: RuntimeQuota) {
  if (
    quota.window_minutes != null &&
    quota.window_minutes > 0 &&
    Number.isFinite(quota.window_minutes)
  )
    return quota.window_minutes;
  if (quota.window === "five_hour") return 300;
  if (quota.window === "seven_day") return 10080;
  return null;
}

function durationLabel(minutes: number) {
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function quotaTitle(quota: RuntimeQuota) {
  const minutes = quotaDuration(quota);
  const bucket = quota.window.split(":")[0];
  const provider =
    quota.provider === "codex" ? "Codex" : quota.provider === "claude" ? "Claude" : quota.provider;
  const scope =
    quota.window.includes(":") && bucket !== quota.provider && bucket !== "quota"
      ? `${provider} · ${bucket}`
      : provider;
  return `${scope} · ${minutes ? durationLabel(minutes) : quota.window.replaceAll("_", " ")}`;
}

function headerMeters(quotas: RuntimeQuota[]) {
  const cutoff = Date.now() / 1000;
  const windows = quotas.flatMap((quota) => {
    if (quota.used_percent == null || (quota.reset_at != null && quota.reset_at <= cutoff))
      return [];
    const minutes = quotaDuration(quota);
    return [
      {
        quota,
        percent: quota.used_percent,
        age: staleAge(quota),
        minutes,
        label: minutes ? durationLabel(minutes) : "Limit",
      },
    ];
  });
  // Keep the most consumed allowance for each duration. The popover retains every bucket.
  return windows
    .sort((a, b) => b.percent - a.percent)
    .filter((entry, index, all) => all.findIndex((other) => other.label === entry.label) === index)
    .slice(0, 2)
    .sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity));
}

function HeaderMeter({ percent, stale }: { percent: number; stale: boolean }) {
  // Usage only grows until its reset, so an old report near the limit keeps its warning.
  const fill =
    percent >= 100
      ? "bg-destructive"
      : percent >= 90
        ? "bg-warning"
        : stale
          ? "bg-muted-foreground/50"
          : "bg-primary";
  return (
    <span className="block h-1 w-full overflow-hidden rounded-full bg-primary/15">
      <span className={`block h-full rounded-full ${fill}`} style={{ width: `${percent}%` }} />
    </span>
  );
}

function UsagePopover({
  conversationId,
  active,
  harness,
  nativeSubagent,
  hostId,
  permissionLevel,
  quotas,
  error,
  onRefresh,
  onOpen,
  refreshing,
}: {
  conversationId: string;
  active: boolean;
  harness?: string | null;
  nativeSubagent?: boolean;
  hostId?: string | null;
  permissionLevel?: number | null;
  quotas: RuntimeQuota[];
  error: boolean;
  onRefresh: () => void;
  onOpen: () => void;
  refreshing: boolean;
}) {
  const [open, setOpen] = useState(false);
  const account = useSessionHarnessAccount({
    conversationId,
    harness,
    hostId,
    permissionLevel,
    requested: active && open,
    observeStorage: true,
  });
  const { showAccount, confirmedAccount, namedAccounts, canSwitchAccount } = account;
  const visibleQuotas = account.hideQuotas ? [] : quotas;
  useEffect(() => {
    if (!active) setOpen(false);
  }, [active]);
  const useStore = useConversationChatStore();
  const cost = useStore((state) =>
    state.conversationId === conversationId ? state.sessionCostUsd : null,
  );
  const usageByModel = useStore((state) =>
    state.conversationId === conversationId ? state.sessionUsageByModel : null,
  );
  // Opening Usage rechecks the account. Keep the chat's current meters during that read.
  const meters = headerMeters(account.hideMeters ? [] : quotas);
  useNativeNavigationUsage(active ? conversationId : null, meters, open, () => {
    setOpen(true);
    onOpen();
  });
  const description =
    meters
      .map(({ percent, quota, age }) => {
        const reported = age != null ? ` · reported ${age} ago` : "";
        return `${quotaTitle(quota)} · ${Math.round(percent)}% used${reported}`;
      })
      .join("\n") || undefined;
  return (
    <Popover
      open={active && open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onOpen();
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={meters.length ? "sm" : "icon-sm"}
          menuFeedback="ordinary"
          aria-label="Usage"
          aria-description={description}
          tooltipDescription={description}
          className="rounded-lg border-0 py-0 text-muted-foreground data-[size=sm]:px-2 pointer-coarse:data-[size=icon-sm]:mx-2 pointer-coarse:after:absolute pointer-coarse:after:h-11 pointer-coarse:after:w-full pointer-coarse:after:min-w-11"
        >
          {meters.length === 0 ? (
            <GaugeIcon className="size-4" />
          ) : meters.length === 1 ? (
            <span aria-hidden className="grid w-16 gap-1 text-xs leading-3 tabular-nums">
              <span className="flex items-center justify-between">
                <span>{meters[0].label}</span>
                <span className="font-medium text-foreground">
                  {Math.round(meters[0].percent)}%
                </span>
              </span>
              <HeaderMeter percent={meters[0].percent} stale={meters[0].age != null} />
            </span>
          ) : (
            <span
              aria-hidden
              className="grid w-16 grid-cols-[auto_1fr] items-center gap-x-1.5 text-left text-[11px] leading-3 tabular-nums"
            >
              {meters.map(({ label, percent, age }) => (
                <Fragment key={label}>
                  <span>{label}</span>
                  <HeaderMeter percent={percent} stale={age != null} />
                </Fragment>
              ))}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        collisionPadding={8}
        aria-label="Conversation usage"
        onCloseAutoFocus={(event) => {
          if (!active) event.preventDefault();
        }}
        className="max-h-[min(calc(100dvh-2rem),var(--radix-popover-content-available-height))] w-[min(25rem,calc(100vw-2rem))] overflow-x-hidden overflow-y-auto gap-[var(--popup-item-gap)] p-[var(--popup-inset)]"
      >
        {showAccount && (
          <div className="space-y-2 border-b border-border pb-3">
            <div className="flex min-w-0 items-center justify-between gap-3">
              <span className="text-ui">Account</span>
              {confirmedAccount !== undefined && (
                <Select
                  value={confirmedAccount ?? "default"}
                  disabled={!canSwitchAccount}
                  onValueChange={(id) => account.select(id === "default" ? null : id)}
                >
                  <SelectTrigger variant="ghost" aria-label="Account" className="max-w-[65%]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">{account.machineName}</SelectItem>
                    {confirmedAccount !== null &&
                      !namedAccounts.some(({ id }) => id === confirmedAccount) && (
                        <SelectItem value={confirmedAccount} disabled>
                          {account.inventoryPending ? "Loading account…" : "Unavailable account"}
                        </SelectItem>
                      )}
                    {namedAccounts.map(({ id, name, signed_in }) => (
                      <SelectItem key={id} value={id} disabled={signed_in === false}>
                        {signed_in === false ? name + " (signed out)" : name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
            <SessionAccountFeedback account={account} />
          </div>
        )}
        {error && (
          <div role="alert" className="flex items-center gap-[var(--popup-text-gap)] text-sm">
            <span>Could not refresh usage.</span>
            <Button variant="ghost" size="xs" disabled={refreshing} onClick={onRefresh}>
              Retry
            </Button>
          </div>
        )}
        <ConversationUsageContent
          cost={cost}
          usageByModel={usageByModel}
          quotas={visibleQuotas}
          quotasHidden={account.hideQuotas}
          nativeSubagent={nativeSubagent}
          harness={harness}
        />
      </PopoverContent>
    </Popover>
  );
}

export function SessionAccountFeedback({
  account,
}: {
  account: ReturnType<typeof useSessionHarnessAccount>;
}) {
  return (
    <>
      {account.error && (
        <div role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
          <span>{account.error}</span>
          <Button
            variant="ghost"
            size="xs"
            disabled={account.retryDisabled}
            onClick={account.retry}
          >
            Retry
          </Button>
        </div>
      )}
      {account.cannotSwitchReason && (
        <p className="text-sm text-muted-foreground">{account.cannotSwitchReason}</p>
      )}
      {account.loading && (
        <p role="status" className="text-sm text-muted-foreground">
          Loading account…
        </p>
      )}
      {account.pending && (
        <p role="status" className="text-sm text-muted-foreground">
          Confirming account…
        </p>
      )}
    </>
  );
}

/** A captured chat always exposes Usage; only exceptional observations add Notices. */
export function ConversationHeaderStatus({
  conversationId,
  active = true,
  permissionLevel,
  harness,
  nativeSubagent,
  hostId,
}: {
  conversationId: string;
  active?: boolean;
  permissionLevel?: number | null;
  harness?: string | null;
  nativeSubagent?: boolean;
  hostId?: string | null;
}) {
  const readable = permissionLevel == null || permissionLevel >= 1;
  const useStore = useConversationChatStore();
  const busy = useStore((state) =>
    state.conversationId === conversationId
      ? state.status === "streaming" || state.sessionStatus === "running"
      : null,
  );
  const observations = useRuntimeNotices(conversationId, active && readable, busy);
  const authority = sessionMetadataAuthority();
  const { data: usageAfter } = useQuery<number | null>({
    queryKey: harnessAccountUsageBoundaryKey(authority, conversationId),
    queryFn: () => null,
    initialData: () => readHarnessAccountObservation(conversationId)?.usageAfter ?? null,
    enabled: false,
    gcTime: Infinity,
  });
  const owner = useMemo(() => ({ conversationId, authority }), [conversationId, authority]);
  const currentOwner = useRef<typeof owner | null>(owner);
  currentOwner.current = owner;
  const pendingUsage = useRef<{ owner: typeof owner } | null>(null);
  const [usageState, setUsageState] = useState({ owner, error: false, refreshing: false });
  const usageError = usageState.owner === owner && usageState.error;
  const usageRefreshing = usageState.owner === owner && usageState.refreshing;
  useEffect(() => {
    currentOwner.current = owner;
    return () => {
      if (currentOwner.current === owner) currentOwner.current = null;
    };
  }, [owner]);
  const refreshUsage = (force = false) => {
    if (pendingUsage.current?.owner === owner) return;
    const request = { owner };
    pendingUsage.current = request;
    setUsageState({ owner, error: usageError, refreshing: true });
    const current = () =>
      currentOwner.current === owner &&
      pendingUsage.current === request &&
      sessionMetadataAuthority() === owner.authority;
    void useStore
      .getState()
      .refreshSessionUsage(conversationId, force ? { force: true } : undefined)
      .then(
        () => {
          if (current()) setUsageState({ owner, error: false, refreshing: false });
        },
        () => {
          if (current()) setUsageState({ owner, error: true, refreshing: false });
        },
      )
      .finally(() => {
        if (pendingUsage.current === request) pendingUsage.current = null;
      });
  };
  if (!readable || observations.accessDenied) return null;
  return (
    <>
      <RuntimeNoticeIndicator
        key={`notices:${conversationId}`}
        conversationId={conversationId}
        active={active}
        notices={
          usageAfter == null
            ? observations.notices
            : observations.notices.filter(
                (notice) =>
                  notice.category !== "quota" ||
                  (notice.observed_at ?? notice.created_at) > usageAfter,
              )
        }
        onDismiss={observations.dismiss}
      />
      <UsagePopover
        key={`usage:${conversationId}`}
        conversationId={conversationId}
        active={active}
        harness={harness}
        nativeSubagent={nativeSubagent}
        hostId={hostId}
        permissionLevel={permissionLevel}
        quotas={
          usageAfter == null
            ? observations.quotas
            : observations.quotas.filter((quota) => quota.observed_at > usageAfter)
        }
        error={!!observations.error || usageError}
        onOpen={() => {
          if (!observations.isEnabled) return;
          if (observations.isStale && !observations.isFetching)
            void observations.refetch({ cancelRefetch: false });
          refreshUsage();
        }}
        onRefresh={() => {
          if (!observations.isEnabled) return;
          void observations.refetch({ cancelRefetch: false });
          refreshUsage(true);
        }}
        refreshing={observations.isFetching || usageRefreshing}
      />
    </>
  );
}
