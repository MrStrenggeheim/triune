import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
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
import { useIsCoarsePointer } from "@/hooks/useIsCoarsePointer";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";
import { cn } from "@/lib/utils";
import { useNavigate } from "@/lib/routing";
import { PickerSectionHeader } from "./HarnessMenuRow";
import {
  CONFIG_SUBMENU_SIDE_OFFSET,
  CONFIG_SUBMENU_WIDTH_REM,
  HarnessPickerSubContent,
} from "./HarnessPickerSubContent";

/** One checkbox row in the harness configuration menu. */
export interface ComposerConfigChoice {
  key: string;
  label: ReactNode;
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
          {choice.label}
        </DropdownMenuCheckboxItem>
      ))}
    </>
  );
}

export const NestedConfigPageContext = createContext<((open: boolean) => void) | null>(null);

function AccountConfigSection({
  section,
  children,
}: {
  section?: ComposerConfigSection;
  children: ReactNode;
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
  const selected = section?.choices.find((choice) => choice.checked);
  const hasChoices = (section?.choices.length ?? 0) > 1 || !!section?.manageAccounts;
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
  const summary = (
    <span className="min-w-0 flex-1 truncate" title={typeof name === "string" ? name : undefined}>
      {section.header}: {name}
    </span>
  );
  const choices = (
    <>
      <ConfigChoices
        choices={section.choices.map((choice) => ({
          ...choice,
          title: choice.title ?? (typeof choice.label === "string" ? choice.label : undefined),
          className: cn("whitespace-normal [overflow-wrap:anywhere]", choice.className),
        }))}
        onChoose={
          hasChoices
            ? closeAndFocus
            : () => summaryRef.current?.closest<HTMLElement>('[role="menu"]')?.focus()
        }
      />
      {section.manageAccounts && <ManageAccounts target={section.manageAccounts} />}
    </>
  );

  if (pageOpen) {
    return (
      <div
        data-testid={menuId}
        className="animate-in fade-in-0 slide-in-from-right-2 duration-150"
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
  const inlineAccount = mobile ? undefined : account;
  const [searchHeight, setSearchHeight] = useState<number>();
  const reasoning = [...(efforts ? [{ ...efforts, header: "Reasoning" }] : []), ...(extra ?? [])];
  const fast =
    reasoning.flatMap((section) => section.choices).find((choice) => choice.key === "__fast__") ??
    speed;

  return (
    <AccountConfigSection section={mobile ? account : undefined}>
      <div data-testid={testId} className="config-panel">
        <div
          className="config-columns"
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
                      <ConfigChoices choices={section.choices} />
                      {section.manageAccounts && <ManageAccounts target={section.manageAccounts} />}
                    </div>
                  ),
              )}
            </div>
          )}
          {models && (
            <div data-config-column="model" data-testid={models.testId}>
              <PickerSectionHeader>Model</PickerSectionHeader>
              {models.leading}
              <div data-model-list="">
                <ConfigChoices choices={models.choices} />
              </div>
            </div>
          )}
          {reasoning.length > 0 && (
            <div data-config-column="reasoning">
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
