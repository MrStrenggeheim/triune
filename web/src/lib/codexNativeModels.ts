// Modified for Triune.
import type { NativeModelOption } from "./types";

/** Prefer the actual picker id over another row's provider alias. */
export function findNativeModelOption(
  options: readonly NativeModelOption[],
  model: string | null | undefined,
): NativeModelOption | null {
  if (!model) return null;
  return (
    options.find((option) => option.id === model) ??
    options.find((option) => option.model === model) ??
    null
  );
}

/**
 * Whether a sticky model id is one Codex advertised for this session.
 *
 * @param options - Codex model options from the session snapshot.
 * @param model - Candidate model id.
 * @returns True only when the candidate matches a Codex-returned option.
 */
export function isCodexNativeModel(
  options: readonly NativeModelOption[],
  model: string | null | undefined,
): boolean {
  return findNativeModelOption(options, model) !== null;
}

/**
 * Effort levels for the currently selected Codex model.
 *
 * Codex's ``isDefault`` is a static property of its bundled catalog, not the
 * model a session launched with, so it cannot stand in for an unresolved
 * model — it would offer levels the running model rejects. An unknown model
 * yields no levels and the caller hides the picker until the model resolves.
 *
 * @param options - Codex model options from the session snapshot.
 * @param currentModel - Active override or bound model id.
 * @returns Model-specific effort values from Codex ``model/list``.
 */
export function codexEffortLevelsForModel(
  options: readonly NativeModelOption[],
  currentModel: string | null | undefined,
): readonly string[] {
  const selected = findNativeModelOption(options, currentModel);
  if (selected === null) return [];
  const efforts = selected.supportedReasoningEfforts ?? [];
  return Array.from(
    new Set(
      efforts
        .map((option) => option.reasoningEffort)
        .filter((effort): effort is string => typeof effort === "string" && effort.length > 0),
    ),
  );
}

/** An explicit list, including [], overrides any older harness-wide capability. */
export function modelEffortLevels(
  options: readonly NativeModelOption[],
  model: string | null | undefined,
  fallback: readonly string[] = [],
): readonly string[] {
  const row = model
    ? findNativeModelOption(options, model)
    : options.find((option) => option.isDefault);
  if (row?.supportedReasoningEfforts != null) return codexEffortLevelsForModel(options, row.id);
  return options.some((option) => option.supportedReasoningEfforts != null) ? [] : fallback;
}
