// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ExecutionPreferences } from "@/hooks/useExecutionDefaults";
import { nativeCodingAgentForHarness } from "@/lib/nativeCodingAgents";
import { launchPermissionModes } from "@/lib/nativeHarnessModes";

export function ExecutionPermissionDialog({
  target,
  settings,
  reason = "This may allow commands or file changes without asking you first.",
  action = "Allow and save",
  children,
  onCancel,
  onConfirm,
}: {
  target: string;
  settings: ExecutionPreferences;
  reason?: string;
  action?: string;
  children?: ReactNode;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const modes = launchPermissionModes(settings.harness);
  const mode = modes.find(({ value }) => value === settings.approval)?.label ?? settings.approval;
  const harness = nativeCodingAgentForHarness(settings.harness)?.displayName ?? settings.harness;
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        className={children ? "max-h-[90dvh] overflow-y-auto [overflow-wrap:anywhere]" : undefined}
      >
        <DialogHeader>
          <DialogTitle>Allow broader permissions?</DialogTitle>
          <DialogDescription>
            {target} will use {mode ? `“${mode}”` : "the default permissions"} with{" "}
            {harness ?? "the agent’s harness"}. {reason}
          </DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" onClick={onConfirm}>
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
