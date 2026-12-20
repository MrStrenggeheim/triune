// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useMemo, type ReactNode } from "react";
import { ArtifactFrame } from "./ArtifactFrame";
import { renderVegaLite } from "./vegaLite";

export default function VegaLiteFigure({
  source,
  identity,
  children,
}: {
  source: string;
  identity: string;
  children: ReactNode;
}) {
  const html = useMemo(() => renderVegaLite(source), [source]);
  return html ? (
    <ArtifactFrame
      inline
      structuredFigure
      title="Chart"
      identity={identity}
      html={html}
      original={{ source, format: "vega-lite" }}
    />
  ) : (
    children
  );
}
