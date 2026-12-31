// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { getCurrentUserId } from "@/lib/identity";
import { workspaceTransport } from "@/lib/nativeBridge";
import { useNativeAvailable } from "@/lib/nativeWorkspace";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import type { LandingDraftStore } from "@/shell/landingDrafts";
import { useNativeEditor } from "./useNativeComposer";

interface LandingEditor extends Omit<Parameters<typeof useNativeEditor>[0], "anchor"> {
  store: LandingDraftStore;
  pane?: string;
  target: string;
  draftIdentity: string;
  settings: string;
}

/** New Chat has no conversation yet. Its launch target and checkpoint own each action. */
export function useNativeLandingComposer(options: LandingEditor) {
  const { store, pane, target, settings, draftIdentity } = options;
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const available = useNativeAvailable();
  const authorized = () =>
    !!store.viewer &&
    store.viewer === getCurrentUserId() &&
    store.owner === sessionMetadataAuthority() &&
    !!store.scope &&
    !store.restoring &&
    !store.failed &&
    !store.pendingToken;
  const owner =
    available && authorized() ? JSON.stringify([store.owner, store.scope, pane, target]) : null;
  const revision = useMemo(
    () => ({ owner, draftIdentity, settings }),
    [owner, draftIdentity, settings],
  );
  // LandingComposer checkpoints in its earlier layout effect, advancing the store revision.
  const checkpoint = useRef(store.revision);
  useLayoutEffect(() => {
    checkpoint.current = store.revision;
  }, [store, draftIdentity]);
  const editor = useNativeEditor(
    {
      ...options,
      anchor,
      current: () => authorized() && store.revision === checkpoint.current && options.current(),
    },
    owner,
    revision,
  );
  return { ...editor, setAnchor, allowWebAutoFocus: !workspaceTransport() };
}
