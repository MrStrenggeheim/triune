// Modified for Triune.
// Create-time Codex approvals include an explicit full-bypass option in the
// composer's permission picker, separate from runtime approval presets.
//
// Running sessions use the native next-turn settings RPC without bypass.

import {
  CODEX_NATIVE_APPROVAL_MODES,
  CODEX_NATIVE_BYPASS_APPROVAL_OPTION,
  CODEX_NATIVE_BYPASS_APPROVAL_VALUE,
  CODEX_NATIVE_DEFAULT_APPROVAL_MODE,
  type NativeHarnessMode,
} from "@/lib/nativeHarnessModes";

/** Each selected row also supplies the create request's launch arguments. */
export function codexCreateApprovalOptions(): NativeHarnessMode[] {
  return [...CODEX_NATIVE_APPROVAL_MODES, CODEX_NATIVE_BYPASS_APPROVAL_OPTION];
}

/**
 * The picker's current value from the two pieces of composer state: when bypass
 * is armed it wins over the approval preset (matching how the create request
 * treats the bypass label as overriding the preset flags).
 */
export function codexApprovalSelectionValue(approvalMode: string, bypass: boolean): string {
  return bypass ? CODEX_NATIVE_BYPASS_APPROVAL_VALUE : approvalMode;
}

/**
 * Reduce a picker selection to the `{ approvalMode, bypass }` the composer
 * stores. Selecting bypass sets the flag and LEAVES the underlying approval
 * preset untouched (so unchecking bypass restores it); selecting any preset
 * clears bypass. Pure — the caller writes the result through its own setters.
 *
 * @param value The selected option value.
 * @param prevApprovalMode The approval preset currently in state, kept when
 *   bypass is selected.
 */
export function applyCodexApprovalSelection(
  value: string,
  prevApprovalMode: string = CODEX_NATIVE_DEFAULT_APPROVAL_MODE,
): { approvalMode: string; bypass: boolean } {
  if (value === CODEX_NATIVE_BYPASS_APPROVAL_VALUE) {
    return { approvalMode: prevApprovalMode, bypass: true };
  }
  return { approvalMode: value, bypass: false };
}
