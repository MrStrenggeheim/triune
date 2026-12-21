// Modified for Triune.
import {
  WorkflowIcon,
  CalendarClockIcon,
  FileIcon,
  FolderSearchIcon,
  GitCompareIcon,
  GitPullRequestIcon,
  GlobeIcon,
  HatGlassesIcon,
  LayoutDashboardIcon,
  ListIcon,
  MessageSquareIcon,
  TerminalIcon,
} from "lucide-react";

const viewIcons = {
  conversation: MessageSquareIcon,
  files: FolderSearchIcon,
  preview: FileIcon,
  changes: GitCompareIcon,
  terminal: TerminalIcon,
  "agent-terminal": HatGlassesIcon,
  activity: WorkflowIcon,
  shells: WorkflowIcon,
  automations: CalendarClockIcon,
  canvas: LayoutDashboardIcon,
  pr: GitPullRequestIcon,
  browser: GlobeIcon,
  logs: ListIcon,
};

export function WorkbenchViewIcon({ kind }: { kind: string }) {
  const Icon = viewIcons[kind as keyof typeof viewIcons] ?? FileIcon;
  return <Icon className="size-4 shrink-0" aria-hidden="true" />;
}
