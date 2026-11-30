// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).

export function ToolOverflowRightFade() {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-y-0 right-0 hidden w-4 bg-gradient-to-l from-background to-transparent group-data-[tool-overflow-right]/tool-viewport:block"
    />
  );
}
