// Modified for Triune.
/**
 * Claude-native model picker options: Claude Code's version-agnostic
 * aliases (not pinned IDs), so `/model opus` resolves to the latest
 * installed Opus. The harness resolves each alias.
 *
 * Lives in a leaf module (no React / store imports) so both the picker UI
 * (`ChatPage`) and the store (`chatStore`) can read it without a circular
 * import.
 */
export const CLAUDE_NATIVE_MODELS = [
  // Ordered by capability tier, most powerful first.
  { id: "fable", label: "Fable" },
  { id: "opus", label: "Opus" },
  // Version-agnostic on purpose: which Sonnet the alias lands on is the
  // harness's call, and the live catalog's display name supersedes this
  // label wherever one has arrived. A pinned version here paints a wrong
  // claim during the pre-catalog window (it read "Sonnet 4.6" while the
  // catalog resolves the alias to Sonnet 5).
  { id: "sonnet", label: "Sonnet" },
  { id: "haiku", label: "Haiku" },
] as const;
