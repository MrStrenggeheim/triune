// Modified for Triune.
import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type UIEvent,
} from "react";
import { ChevronLeftIcon, ChevronRightIcon, ZapIcon } from "lucide-react";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { ComposerAgentIcon } from "@/components/ComposerAgentIcon";
import type { ComposerTarget } from "@/hooks/useComposerTargets";
import { useIsCoarsePointer } from "@/hooks/useIsCoarsePointer";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";
import { cn } from "@/lib/utils";
import { useNavigate } from "@/lib/routing";
import { PickerSectionHeader } from "./HarnessMenuRow";
import {
  CONFIG_SUBMENU_SIDE_OFFSET,
  CONFIG_SUBMENU_WIDTH_REM,
  HarnessPickerSubContent,
  PickerInteractionContext,
} from "./HarnessPickerSubContent";

/** One checkbox row in the harness configuration menu. */
export interface ComposerConfigChoice {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  /** Muted text after the label, such as the account or why the row is disabled. */
  note?: string;
  checked: boolean;
  disabled?: boolean;
  // Omitted for a static, non-selectable row (e.g. the disabled "(current)"
  // model). When present it drives the checkbox's change handler.
  onSelect?: () => void;
  testId?: string;
  title?: string;
  className?: string;
  // Extra data-* attributes (e.g. data-model-id / data-effort-level).
  data?: Record<string, string | undefined>;
}

/** A labeled section of the harness configuration menu. */
export interface ComposerConfigSection {
  testId: string;
  header: ReactNode;
  // Rendered between the header and the choices — e.g. a model search box or a
  // loading/empty note. Page-local because it varies per surface.
  leading?: ReactNode;
  manageAccounts?: { hostId?: string | null; harness?: string | null };
  choices: ComposerConfigChoice[];
  /** Names the current choice on phones when the header names the whole list. */
  summaryLabel?: string;
  agents?: ComposerConfigChoice[];
  actions?: ReactNode;
}

/** One list on desktop and one drill-in page on phones. */
export function composerTargetSection({
  targets,
  prefix,
  selectedAgentId,
  selectedAccountAgentId = selectedAgentId,
  selectedAccountId,
  onSelect,
  state,
}: {
  targets: ComposerTarget[];
  prefix: string;
  selectedAgentId: string | null;
  /** Harness row the account belongs to. Differs when a configured agent is selected. */
  selectedAccountAgentId?: string | null;
  /** Undefined while the account is unknown. Null is the machine login. */
  selectedAccountId: string | null | undefined;
  onSelect: (target: ComposerTarget) => void;
  state?: (target: ComposerTarget) => { disabled?: boolean; note?: string };
}): ComposerConfigSection {
  const choices: ComposerConfigChoice[] = [];
  const agents: ComposerConfigChoice[] = [];
  for (const target of targets) {
    const { agent, accountId, harness, label, detail, group, disabledReason } = target;
    const active = agent.id === (group === "agents" ? selectedAgentId : selectedAccountAgentId);
    // Settings lists the harnesses that still need setup.
    if (target.needsSetup && !active) continue;
    const current = active && (group === "agents" || selectedAccountId === accountId);
    const extra = current ? undefined : state?.(target);
    const note = [detail, disabledReason ?? extra?.note].filter(Boolean).join(" · ") || undefined;
    const id = accountId ?? "default";
    (group === "accounts" ? choices : agents).push({
      key: JSON.stringify([agent.id, accountId ?? null]),
      icon: <ComposerAgentIcon agent={{ name: agent.name, harness }} />,
      label,
      note,
      title: [...new Set([agent.display_name, label, note])].filter(Boolean).join(" · "),
      checked: current,
      disabled: extra?.disabled || !!disabledReason,
      testId: active ? `${prefix}-account-${id}` : `${prefix}-agent-${agent.id}-${id}`,
      data: {
        "data-agent-id": agent.id,
        "data-account-id": id,
        "data-harness": harness ?? undefined,
      },
      onSelect: () => onSelect(target),
    });
  }
  const checked = (rows: ComposerConfigChoice[]) => rows.some((row) => row.checked);
  return {
    testId: prefix + "-accounts",
    header: choices.length ? "Accounts" : "Agents",
    summaryLabel: choices.length && (checked(choices) || !checked(agents)) ? "Account" : "Agent",
    choices,
    agents,
  };
}

/** Accounts first, then configured agents. */
export function ComposerTargetList({
  section,
  onChoose,
}: {
  section: ComposerConfigSection;
  onChoose?: () => void;
}) {
  return (
    <>
      <ConfigChoices choices={section.choices} onChoose={onChoose} />
      {!!section.agents?.length && (
        <>
          {!!section.choices.length && <PickerSectionHeader>Agents</PickerSectionHeader>}
          <ConfigChoices choices={section.agents} onChoose={onChoose} />
        </>
      )}
      {(section.actions || section.manageAccounts) && <DropdownMenuSeparator />}
      {section.actions}
      {section.manageAccounts && <ManageAccounts target={section.manageAccounts} />}
    </>
  );
}

function ManageAccounts({ target }: { target: ComposerConfigSection["manageAccounts"] }) {
  const navigate = useNavigate();
  if (!target?.hostId || !target.harness) return null;
  const search = new URLSearchParams({ host: target.hostId, harness: target.harness });
  return (
    <DropdownMenuItem onSelect={() => navigate(`/settings/harnesses?${search}`)}>
      Manage accounts
    </DropdownMenuItem>
  );
}

function ConfigChoices({
  choices,
  onChoose,
}: {
  choices: readonly ComposerConfigChoice[];
  onChoose?: () => void;
}) {
  return (
    <>
      {choices.map((choice) => (
        <DropdownMenuCheckboxItem
          key={choice.key}
          checked={choice.checked}
          disabled={choice.disabled}
          onSelect={(event) => event.preventDefault()}
          onCheckedChange={
            choice.onSelect
              ? () => {
                  onChoose?.();
                  choice.onSelect?.();
                }
              : undefined
          }
          data-testid={choice.testId}
          title={choice.title}
          className={choice.className}
          {...choice.data}
        >
          {choice.icon || choice.note ? (
            <span className="flex min-w-0 flex-1 items-center gap-2">
              {choice.icon}
              <span className="min-w-0 wrap-anywhere">
                {choice.label}
                {choice.note && (
                  <span className="block text-xs text-muted-foreground">{choice.note}</span>
                )}
              </span>
            </span>
          ) : (
            choice.label
          )}
        </DropdownMenuCheckboxItem>
      ))}
    </>
  );
}

function wrapChoice(choice: ComposerConfigChoice): ComposerConfigChoice {
  return {
    ...choice,
    title: choice.title ?? (typeof choice.label === "string" ? choice.label : undefined),
    className: cn("whitespace-normal [overflow-wrap:anywhere]", choice.className),
  };
}

export const NestedConfigPageContext = createContext<((open: boolean) => void) | null>(null);

function AccountConfigSection({
  section,
  children,
  composer = false,
}: {
  section?: ComposerConfigSection;
  children: ReactNode;
  composer?: boolean;
}) {
  const narrow = useIsMobileViewport();
  const coarsePointer = useIsCoarsePointer();
  const mobile = narrow || coarsePointer;
  const setNestedPage = useContext(NestedConfigPageContext);
  const [accountOpen, setAccountOpen] = useState(false);
  const [rightPadding, setRightPadding] = useState<number>();
  const summaryRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const account = section?.choices.find((choice) => choice.checked);
  const agent = section?.agents?.find((choice) => choice.checked);
  // An open chat can mark both the configured agent and its underlying account.
  const selected = composer ? (agent ?? account) : (account ?? agent);
  const hasChoices =
    (section?.choices.length ?? 0) > 1 ||
    !!section?.agents?.length ||
    !!section?.actions ||
    !!section?.manageAccounts;
  const open = hasChoices && accountOpen;
  const pageOpen = mobile && open;
  const trigger = () => summaryRef.current?.querySelector<HTMLElement>('[role="menuitem"]');

  useLayoutEffect(() => {
    if (pageOpen) {
      setNestedPage?.(true);
      backRef.current?.focus();
      return () => setNestedPage?.(false);
    }
    if (returnFocus.current) {
      returnFocus.current = false;
      summaryRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    }
    return undefined;
  }, [pageOpen, setNestedPage]);

  const changeFlyout = (next: boolean) => {
    if (next) {
      const anchor = trigger();
      const viewport = anchor?.ownerDocument.documentElement;
      const win = anchor?.ownerDocument.defaultView;
      if (anchor && viewport && win) {
        const { left } = anchor.getBoundingClientRect();
        const rem = parseFloat(win.getComputedStyle(viewport).fontSize);
        const leftFlyoutEnd = left - CONFIG_SUBMENU_SIDE_OFFSET;
        // Radix submenus start on the right. Exclude that side from the collision
        // area when the full menu fits to the left, so its native flip places it there.
        setRightPadding(
          leftFlyoutEnd >= CONFIG_SUBMENU_WIDTH_REM * rem + 24
            ? viewport.clientWidth - leftFlyoutEnd
            : undefined,
        );
      }
    }
    setAccountOpen(next);
  };
  const closeAndFocus = () => {
    if (pageOpen) returnFocus.current = true;
    else trigger()?.focus();
    setAccountOpen(false);
  };

  // Keep the model rows mounted when the account inventory first arrives.
  if (!section) {
    return (
      <>
        {null}
        {children}
      </>
    );
  }

  const name = selected?.label ?? "Unavailable";
  const triggerId = `${section.testId}-trigger`;
  const menuId = `${section.testId}-menu`;
  const summary = composer ? (
    <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
      <span className="shrink-0">Account or agent</span>
      <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
        {selected?.icon}
        <span className="truncate" title={typeof name === "string" ? name : undefined}>
          {name}
        </span>
      </span>
    </span>
  ) : (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {selected?.icon}
      <span className="min-w-0 truncate" title={typeof name === "string" ? name : undefined}>
        {section.summaryLabel ?? section.header}: {name}
      </span>
    </span>
  );
  const choices = (
    <ComposerTargetList
      section={{
        ...section,
        choices: section.choices.map(wrapChoice),
        agents: section.agents?.map(wrapChoice),
      }}
      onChoose={
        hasChoices
          ? closeAndFocus
          : () => summaryRef.current?.closest<HTMLElement>('[role="menu"]')?.focus()
      }
    />
  );

  if (pageOpen) {
    return (
      <div
        data-testid={menuId}
        className={cn(
          "animate-in fade-in-0 slide-in-from-right-2 duration-150",
          composer && "overflow-y-auto",
        )}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft") return;
          event.preventDefault();
          closeAndFocus();
        }}
      >
        <DropdownMenuItem
          asChild
          data-testid={`${section.testId}-back`}
          className="items-center font-medium"
          onSelect={(event) => {
            event.preventDefault();
            closeAndFocus();
          }}
        >
          <div ref={backRef}>
            <ChevronLeftIcon className="size-4 shrink-0 opacity-70" aria-hidden /> Back
          </div>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {choices}
      </div>
    );
  }

  return (
    <>
      <div ref={summaryRef} data-testid={section.testId}>
        {!hasChoices ? (
          <div data-testid={triggerId} className="flex min-w-0 px-1.5 py-1 text-ui">
            {summary}
          </div>
        ) : mobile ? (
          <DropdownMenuItem
            data-testid={triggerId}
            aria-label={
              composer && typeof name === "string" ? `Account or agent: ${name}` : undefined
            }
            aria-haspopup="menu"
            aria-expanded={false}
            onSelect={(event) => {
              event.preventDefault();
              setAccountOpen(true);
            }}
          >
            {summary}
            <ChevronRightIcon className="size-4 shrink-0" aria-hidden />
          </DropdownMenuItem>
        ) : (
          <DropdownMenuSub open={open} onOpenChange={changeFlyout}>
            <DropdownMenuSubTrigger data-testid={triggerId}>{summary}</DropdownMenuSubTrigger>
            <HarnessPickerSubContent
              data-testid={menuId}
              collisionPadding={rightPadding === undefined ? 8 : { right: rightPadding }}
              onFocusOutside={(event) => {
                // Crossing the flyout edge can briefly focus the model menu
                // before the pointer reaches an account row.
                if (event.target === trigger()?.closest('[role="menu"]')) event.preventDefault();
              }}
              onEscapeKeyDown={(event) => {
                event.preventDefault();
                closeAndFocus();
              }}
            >
              {choices}
            </HarnessPickerSubContent>
          </DropdownMenuSub>
        )}
        {section.leading}
        {!hasChoices && !selected && choices}
      </div>
      {children}
    </>
  );
}

/**
 * Shared Account, Models and Effort sections rendered inside both harness pickers
 * — the in-session composer (ChatPage) and the landing dialog (NewChatDialog).
 *
 * Each page supplies the option data, labels, callbacks, and any search/loading
 * slot; the section structure (header, separator, checkbox rows) lives here so
 * the two surfaces render the same composed menu instead of drifting into
 * separate page-local copies. Pass a section as undefined to omit it.
 */
interface ConfigProps {
  columns?: boolean;
  testId?: string;
  speed?: ComposerConfigChoice;
  approval?: ReactNode;
  sdk?: ComposerConfigSection;
  account?: ComposerConfigSection;
  models?: ComposerConfigSection;
  efforts?: ComposerConfigSection;
  // Additional sections rendered after Models/Effort — e.g. Devin Fusion's
  // Lead / Effort / Sidekick selectors. Each gets its own separator + header.
  extra?: readonly ComposerConfigSection[];
  trailing?: ReactNode;
}

export function ComposerConfigSections(props: ConfigProps) {
  if (props.columns) return <ConfigColumns {...props} />;
  const { account, models, sdk, efforts, extra, trailing } = props;
  const sections = [
    ...(!account && sdk ? [sdk] : []),
    ...(models ? [models] : []),
    ...(account && sdk ? [sdk] : []),
    ...(efforts ? [efforts] : []),
    ...(extra ?? []),
  ];
  const config = (
    <>
      {sections.map((section, index) => (
        <div key={section.testId} data-testid={section.testId}>
          {(account || index > 0) && <DropdownMenuSeparator />}
          <PickerSectionHeader>{section.header}</PickerSectionHeader>
          {section.leading}
          <ConfigChoices choices={section.choices} />
        </div>
      ))}
      {trailing}
    </>
  );
  return <AccountConfigSection section={account}>{config}</AccountConfigSection>;
}

// The phone account page temporarily unmounts both lists. Back should restore each
// position, while choosing a different target starts its catalog at the top.
function useListScroll(target: string | undefined) {
  return useMemo(() => {
    if (!target) return;
    let top = 0;
    return {
      ref: (list: HTMLDivElement | null) => {
        if (list) list.scrollTop = top;
      },
      onScroll: (event: UIEvent<HTMLDivElement>) => {
        top = event.currentTarget.scrollTop;
      },
    };
  }, [target]);
}

function ConfigColumns({
  testId,
  account,
  sdk,
  models,
  efforts,
  extra,
  speed,
  approval,
  trailing,
}: ConfigProps) {
  const mobile = useIsMobileViewport();
  const composer = useContext(PickerInteractionContext)?.composer && mobile;
  const inlineAccount = mobile ? undefined : account;
  const target = composer
    ? JSON.stringify(
        [...(account?.choices ?? []), ...(account?.agents ?? [])]
          .filter((choice) => choice.checked)
          .map((choice) => choice.key),
      )
    : undefined;
  const modelScroll = useListScroll(target);
  const reasoningScroll = useListScroll(target);
  const [searchHeight, setSearchHeight] = useState<number>();
  const reasoning = [...(efforts ? [{ ...efforts, header: "Reasoning" }] : []), ...(extra ?? [])];
  const fast =
    reasoning.flatMap((section) => section.choices).find((choice) => choice.key === "__fast__") ??
    speed;

  return (
    <AccountConfigSection section={mobile ? account : undefined} composer={composer}>
      <div data-testid={testId} className="config-panel">
        <div
          className="config-columns"
          data-mobile-composer={composer || undefined}
          style={{ height: searchHeight }}
          onInputCapture={(event) => {
            const input = event.target;
            if (
              !(input instanceof HTMLInputElement) ||
              !input.closest('[data-config-column="model"]')
            )
              return;
            // Measure before the controlled search filters its rows, after any catalog load.
            setSearchHeight(
              input.value ? (searchHeight ?? event.currentTarget.offsetHeight) : undefined,
            );
          }}
        >
          {(inlineAccount || sdk) && (
            <div data-config-column="account">
              {[inlineAccount, sdk].map(
                (section) =>
                  section && (
                    <div key={section.testId} data-testid={section.testId}>
                      <PickerSectionHeader>{section.header}</PickerSectionHeader>
                      {section.leading}
                      <ComposerTargetList section={section} />
                    </div>
                  ),
              )}
            </div>
          )}
          {models && (
            <div data-config-column="model" data-testid={models.testId}>
              <PickerSectionHeader>Model</PickerSectionHeader>
              {models.leading}
              <div data-model-list="" {...modelScroll}>
                <ConfigChoices choices={models.choices} />
              </div>
            </div>
          )}
          {reasoning.length > 0 && (
            <div data-config-column="reasoning" {...reasoningScroll}>
              {reasoning.map((section) => (
                <div key={section.testId} data-testid={section.testId}>
                  <PickerSectionHeader>{section.header}</PickerSectionHeader>
                  {section.leading}
                  <ConfigChoices
                    choices={section.choices.filter((choice) => choice.key !== "__fast__")}
                  />
                </div>
              ))}
            </div>
          )}
        </div>
        {trailing}
        {(fast || approval) && (
          <div data-config-footer="">
            {fast && (
              <SegmentedControl aria-label="Speed" className="h-auto">
                {["Standard", "Fast"].map((label) => {
                  const isFast = label === "Fast";
                  return (
                    <SegmentedControlItem
                      key={label}
                      label={isFast ? (fast.title ?? "Fast increases usage") : label}
                      aria-label={label}
                      aria-description={isFast ? "Fast increases usage" : undefined}
                      active={fast.checked === isFast}
                      disabled={fast.disabled || !fast.onSelect}
                      onClick={() => {
                        if (fast.checked !== isFast) fast.onSelect?.();
                      }}
                      data-testid={isFast ? fast.testId : undefined}
                      className="h-8"
                    >
                      {isFast && <ZapIcon aria-hidden className="size-3.5" />}
                      {label}
                    </SegmentedControlItem>
                  );
                })}
              </SegmentedControl>
            )}
            {approval && <div className="ml-auto flex min-w-0">{approval}</div>}
          </div>
        )}
      </div>
    </AccountConfigSection>
  );
}
