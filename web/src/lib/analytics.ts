// Modified for Triune.
/**
 * Product-analytics abstraction.
 *
 * Inversion of control: the app emits high-level events (clicks, field
 * value-changes, page views) and the *host* decides what to do with them via
 * `TriuneHostConfig.analytics` (see `lib/host.ts`). When no host sink is
 * configured — standalone web, or before the host wires it — every emit is a
 * no-op, so the app records nothing on its own. This mirrors the `searchUsers`
 * IoC pattern.
 *
 * Distinct from `lib/telemetry.ts`, which is low-level OpenTelemetry HTTP
 * tracing; this module is user-action analytics keyed by a stable componentId.
 *
 * PII: field values are redacted by default. A value is only forwarded when the
 * call site explicitly declares it PII-free (`{ valueHasNoPii: true }`), and
 * even then free-form strings should be avoided — prefer enumerable values.
 */

import { useEffect, useRef } from "react";
import { useLocation } from "@/lib/routing";

// The routing-free emit primitives live in `lib/analyticsEmit.ts` (so
// `lib/routing.tsx` can emit without a routing↔analytics import cycle). Re-export
// them here so this module stays the single import surface for analytics.
export {
  emitTriuneAnalytics,
  emitInteractionPhase,
  useTriuneAnalytics,
  type TriuneAnalytics,
  type TrackValueChangeOptions,
  type InteractionPhaseArgs,
} from "@/lib/analyticsEmit";
import { emitTriuneAnalytics } from "@/lib/analyticsEmit";

/**
 * Report a page view for the given stable `pageId`. Each page calls this at the
 * top of its body with its own explicit id (e.g. `useTriunePageView("chat")`)
 * — the page is the source of truth for its id, so there's no central route→id
 * table.
 *
 * Re-fires whenever the URL pathname changes, even when the page ID stays the
 * same. A component that stays mounted when the user moves from one chat to
 * another still emits a page view for the new destination.
 */
export function useTriunePageView(pageId: string): void {
  const { pathname } = useLocation();
  const lastFired = useRef<string | null>(null);
  useEffect(() => {
    // Key on pageId + pathname so a mounted page re-emits on a param change but
    // not on unrelated re-renders.
    const key = `${pageId} ${pathname}`;
    if (lastFired.current === key) return;
    lastFired.current = key;
    emitTriuneAnalytics({ type: "page_view", pageId });
  }, [pageId, pathname]);
}
