// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { ElicitationBlock } from "@/lib/blocks";

interface ApprovalDetails {
  kind: "command" | "file" | "directory" | "tool";
  request: string;
  reason: string | null;
  target: string;
  details: string | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Codex caps previews at 1024 characters. Never infer a missing target,
// permission scope or set of decisions from a partial JSON object.
function codexPreview(preview: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(preview);
    return record(value) ? value : null;
  } catch {
    return null;
  }
}

const metadata = [
  "threadId",
  "conversationId",
  "turnId",
  "itemId",
  "callId",
  "approvalId",
  "startedAtMs",
  "reason",
  "availableDecisions",
];

function onlyFields(data: Record<string, unknown>, fields: string[]) {
  return Object.keys(data).every(
    (field) => data[field] == null || metadata.includes(field) || fields.includes(field),
  );
}

function binaryChoices(value: unknown) {
  return (
    value == null ||
    (Array.isArray(value) &&
      value.includes("accept") &&
      value.includes("decline") &&
      value.every((choice) => ["accept", "decline", "cancel"].includes(choice)))
  );
}

/** Only these producers keep a verdict pending until the server answers. */
export function nativeApprovalDetails(block: ElicitationBlock): ApprovalDetails | null {
  if (
    !block.elicitationId ||
    !block.message.trim() ||
    block.status !== "pending" ||
    block.response ||
    block.runnerDelivery ||
    block.nativeDeliveryResolved ||
    block.askUserQuestion ||
    block.exitPlanMode ||
    block.agyPermission ||
    block.url ||
    Object.keys(block.requestedSchema).length ||
    block.allowAutoMode ||
    block.allowAllEdits ||
    block.rememberScope ||
    block.permissionDirectories?.length ||
    block.codexPersistModes?.length
  )
    return null;

  const { phase, policyName, contentPreview, codexCommand, nativeDelivery } = block;
  if (nativeDelivery) {
    if (
      phase !== "pre_tool_use" ||
      policyName !== "kiro_native_permission" ||
      nativeDelivery.state !== "ready" ||
      !nativeDelivery.attempt ||
      nativeDelivery.action ||
      codexCommand ||
      !contentPreview.trim() ||
      contentPreview.length >= 1024
    )
      return null;
    return {
      kind: "tool",
      request: block.message,
      target: contentPreview,
      reason: null,
      details: null,
    };
  }

  const data = codexPreview(contentPreview);
  if (!data || !binaryChoices(data.availableDecisions)) return null;
  if (data.reason != null && typeof data.reason !== "string") return null;
  const reason = data.reason ?? null;
  if (codexCommand) {
    const { command, cwd, execPolicyAmendment } = codexCommand;
    if (
      phase !== "codex_command_approval" ||
      policyName !== "codex_native_command_approval" ||
      !onlyFields(data, ["command", "cwd", "commandActions"]) ||
      !command.trim() ||
      data.command !== command ||
      (data.cwd != null && data.cwd !== cwd) ||
      (reason && reason !== codexCommand.reason) ||
      execPolicyAmendment?.length
    )
      return null;
    return {
      kind: "command",
      request:
        block.message === `Codex wants to run **${command}**`
          ? "Codex wants to run this command."
          : block.message,
      reason: codexCommand.reason,
      target: command,
      details: cwd,
    };
  }

  if (
    phase === "codex_file_change_approval" &&
    policyName === "codex_native_file_change_approval" &&
    onlyFields(data, ["grantRoot"]) &&
    typeof data.grantRoot === "string" &&
    data.grantRoot.trim()
  ) {
    return {
      kind: "directory",
      request: block.message,
      reason,
      target: data.grantRoot,
      details: null,
    };
  }

  if (
    phase === "codex_apply_patch_approval" &&
    policyName === "codex_native_apply_patch_approval" &&
    onlyFields(data, ["fileChanges"]) &&
    record(data.fileChanges)
  ) {
    const changes = Object.entries(data.fileChanges);
    if (changes.length !== 1) return null;
    const [path, change] = changes[0];
    if (!path.trim() || !record(change) || !Object.keys(change).length) return null;
    return {
      kind: "file",
      request: block.message,
      reason,
      target: path,
      details: JSON.stringify(change, null, 2),
    };
  }
  return null;
}
