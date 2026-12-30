// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).

/** Remember the originating editor only while search owns an interrupted draft. */
export function captureSearchDraft() {
  const active = document.activeElement;
  // InlineMentionEditor mirrors its selection to the composer textarea.
  const field = active?.matches("[data-inline-mention-editor]")
    ? active.parentElement?.previousElementSibling
    : active;
  if (!(field instanceof HTMLTextAreaElement)) return null;
  const { value, selectionStart, selectionEnd, selectionDirection } = field;
  const href = location.href;
  return () => {
    if (
      location.href !== href ||
      !field.isConnected ||
      field.closest("[hidden], [inert]") ||
      field.disabled ||
      field.readOnly ||
      field.value !== value
    )
      return;
    field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    field.focus({ preventScroll: true });
  };
}
