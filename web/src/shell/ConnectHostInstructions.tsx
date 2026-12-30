// Modified for Triune.
import type { ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { getCliServerUrl } from "@/lib/host";
import { quoteShellArgument } from "@/lib/shell";
import { CliCommandBlock } from "./CliCommandBlock";

export function ConnectMachineCommand({ serverUrl }: { serverUrl: string }) {
  return (
    <CliCommandBlock
      command={`triune host --server ${quoteShellArgument(serverUrl)}`}
      testIdPrefix="connect-host"
    />
  );
}

export function ConnectHostInstructions({
  serverUrl,
  label,
}: {
  serverUrl: string;
  label?: string;
}) {
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-dashed border-border p-4">
      {label && <p className="text-sm text-muted-foreground">{label}</p>}
      <ConnectMachineCommand serverUrl={serverUrl} />
    </div>
  );
}

/** Shared host setup keeps the owning workspace picker and its drafts mounted. */
export function ConnectHostDialog({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <ConnectHostDialogContent />
    </Dialog>
  );
}

export function ConnectHostDialogContent({
  onCloseAutoFocus,
}: {
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <DialogContent
      className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg [&_code]:break-normal [&_code]:wrap-anywhere"
      data-testid="connect-host-dialog"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <DialogHeader>
        <DialogTitle>Connect a host</DialogTitle>
        <DialogDescription>
          Run this on the machine you want to use, then pick it from the host list.
        </DialogDescription>
      </DialogHeader>
      <ConnectHostInstructions serverUrl={getCliServerUrl()} />
    </DialogContent>
  );
}
