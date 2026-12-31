// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useLayoutEffect, useSyncExternalStore } from "react";
import { getCurrentUserId, isLoginRedirectPending, subscribeIdentity } from "@/lib/identity";
import { useIOSSettings } from "@/lib/iosSettings";
import { workspaceTransport } from "@/lib/nativeBridge";
import { startNativeWorkspace } from "@/lib/nativeWorkspace";
import { useLocation } from "@/lib/routing";

// Mount inside the permission gate. A different account, a revoked grant or a
// login redirect must discard every native callback from the previous viewer.
export function IOSWorkspaceSession() {
  return workspaceTransport() ? <AuthorizedWorkspace /> : null;
}

function AuthorizedWorkspace() {
  const viewer = useSyncExternalStore(subscribeIdentity, getCurrentUserId);
  const { pathname } = useLocation();
  const admitted =
    !!viewer &&
    !isLoginRedirectPending() &&
    !/^\/(login|register|setup|approve)(\/|$)/.test(pathname);
  useLayoutEffect(() => {
    return admitted && viewer ? startNativeWorkspace(viewer) : undefined;
  }, [admitted, viewer]);
  return admitted ? <WorkspaceSettings key={viewer} /> : null;
}

function WorkspaceSettings() {
  useIOSSettings();
  return null;
}
