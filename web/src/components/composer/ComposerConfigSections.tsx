import { useId, useRef, useState, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { PickerSectionHeader } from "./HarnessMenuRow";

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
  choices: ComposerConfigChoice[];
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

function AccountConfigSection({ section }: { section: ComposerConfigSection }) {
  const [expanded, setExpanded] = useState(false);
  const summaryRef = useRef<HTMLDivElement>(null);
  const choicesId = useId();
  const selected = section.choices.find((choice) => choice.checked);
  const canExpand = section.choices.length > 1;
  const open = canExpand && expanded;
  const name = selected?.label ?? "Unavailable";
  const triggerId = `${section.testId}-trigger`;
  const summary = (
    <span className="min-w-0 flex-1 truncate" title={typeof name === "string" ? name : undefined}>
      {section.header}: {name}
    </span>
  );

  return (
    <div data-testid={section.testId}>
      {canExpand ? (
        <DropdownMenuItem
          asChild
          className="group/account"
          data-testid={triggerId}
          data-disclosure-trigger=""
          aria-expanded={open}
          aria-controls={open ? choicesId : undefined}
          onSelect={(event) => {
            event.preventDefault();
            summaryRef.current?.focus();
            setExpanded(!open);
          }}
        >
          <div ref={summaryRef}>
            {summary}
            <ChevronDownIcon
              className="size-4 shrink-0 group-aria-expanded/account:rotate-180"
              aria-hidden
            />
          </div>
        </DropdownMenuItem>
      ) : (
        <div ref={summaryRef} data-testid={triggerId} className="flex min-w-0 px-1.5 py-1 text-ui">
          {summary}
        </div>
      )}
      {section.leading}
      {(open || (!canExpand && !selected)) && (
        <div id={choicesId}>
          <ConfigChoices
            choices={section.choices.map((choice) => ({
              ...choice,
              title: choice.title ?? (typeof choice.label === "string" ? choice.label : undefined),
              className: cn("whitespace-normal [overflow-wrap:anywhere]", choice.className),
            }))}
            onChoose={() => {
              if (canExpand) {
                summaryRef.current?.focus();
              } else {
                summaryRef.current?.closest<HTMLElement>('[role="menu"]')?.focus();
              }
              setExpanded(false);
            }}
          />
        </div>
      )}
    </div>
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
export function ComposerConfigSections({
  sdk,
  account,
  models,
  efforts,
  extra,
}: {
  sdk?: ComposerConfigSection;
  account?: ComposerConfigSection;
  models?: ComposerConfigSection;
  efforts?: ComposerConfigSection;
  // Additional sections rendered after Models/Effort — e.g. Devin Fusion's
  // Lead / Effort / Sidekick selectors. Each gets its own separator + header.
  extra?: readonly ComposerConfigSection[];
}) {
  const sections = [
    ...(!account && sdk ? [sdk] : []),
    ...(models ? [models] : []),
    ...(account && sdk ? [sdk] : []),
    ...(efforts ? [efforts] : []),
    ...(extra ?? []),
  ];
  return (
    <>
      {account && <AccountConfigSection key={account.testId} section={account} />}
      {sections.map((section, index) => (
        <div key={section.testId} data-testid={section.testId}>
          {(account || index > 0) && <DropdownMenuSeparator />}
          <PickerSectionHeader>{section.header}</PickerSectionHeader>
          {section.leading}
          <ConfigChoices choices={section.choices} />
        </div>
      ))}
    </>
  );
}
