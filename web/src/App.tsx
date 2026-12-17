// Modified for Triune.
import { ContentSkeleton } from "@/components/ui/loading";
import { lazy, Suspense, type ComponentType, type ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { ChatPageRoute } from "@/pages/ChatPage";
import { ConversationNavigationProvider } from "@/workbench/ConversationNavigation";
import { NewChatLandingScreen } from "@/shell/NewChatDialog";
import { NotFoundPage as NotFoundPageImpl } from "@/pages/NotFoundPage";
import { useOmnigentPageView } from "@/lib/analytics";
import { PageLoading } from "@/components/PageLoading";
import { ChunkLoadErrorBoundary } from "@/components/ChunkLoadErrorBoundary";
import { isFeatureEnabled, type FeatureKey } from "@/lib/capabilities";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { AppShell } from "@/shell/AppShell";
import { ExtensionPageRoute } from "@/extensions/ExtensionPageRoute";

// Bind a page component to its analytics page-view id. Declaring the id here,
// beside the component, keeps the route table clean and means no route ships
// without one. Re-fires on pathname change (see useOmnigentPageView), so a page
// kept mounted across a param change (ChatPage across `/` ↔ `/c/:id`) still emits
// one view per destination under the same id.
//
// SettingsPage opts out (stays unwrapped): its id is param-derived
// (`settings.<section>`), so it calls useOmnigentPageView itself.
function withPageView<P extends object>(id: string, Component: ComponentType<P>): ComponentType<P> {
  return function WithPageView(props: P) {
    useOmnigentPageView(id);
    return (
      <Suspense fallback={<ContentSkeleton label="Loading page…" rows={6} />}>
        <Component {...props} />
      </Suspense>
    );
  };
}

// Every `*Page` here is wrapped with its page-view id. Accounts pages stay lazy
// so a non-accounts (header / OIDC) deploy doesn't ship them in the main chunk —
// their routes aren't registered there, so the chunk never downloads. (Members /
// Policies are lazy inside SettingsPage now that they're settings sub-categories.)
const ChatPage = withPageView("chat", ChatPageRoute);
const NewSessionPage = withPageView("chat", NewChatLandingScreen);
const NotFoundPage = withPageView("not_found", NotFoundPageImpl);
const LoginPage = withPageView(
  "login",
  lazy(() => import("@/pages/LoginPage").then((m) => ({ default: m.LoginPage }))),
);
const RegisterPage = withPageView(
  "register",
  lazy(() => import("@/pages/RegisterPage").then((m) => ({ default: m.RegisterPage }))),
);
const SetupPage = withPageView(
  "setup",
  lazy(() => import("@/pages/SetupPage").then((m) => ({ default: m.SetupPage }))),
);
const ApprovePage = withPageView(
  "approve",
  lazy(() => import("@/pages/ApprovePage").then((m) => ({ default: m.ApprovePage }))),
);
const InboxPage = withPageView(
  "inbox",
  lazy(() => import("@/pages/InboxPage").then((m) => ({ default: m.InboxPage }))),
);
// The shell owns the board so selecting a conversation never unmounts it.
const CanvasLandingPage = withPageView("canvas", () => null);
const GridPage = withPageView("grid", () => null);
const TasksPage = withPageView(
  "tasks",
  lazy(() => import("@/pages/TasksPage").then((m) => ({ default: m.TasksPage }))),
);
const UsagePage = withPageView(
  "usage",
  lazy(() => import("@/pages/UsagePage").then((m) => ({ default: m.UsagePage }))),
);
const SettingsPage = lazy(() =>
  import("@/pages/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);

// A release-feature route stays registered so a hard load never falls through
// to the catch-all "Page not found" while the /v1/info probe is in flight; the
// gate is decided inside once the probe resolves.
function FeatureGatedPage({ feature, children }: { feature: FeatureKey; children: ReactNode }) {
  const info = useServerInfo();
  if (info === "loading") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <ContentSkeleton label="Loading page…" rows={6} />
      </div>
    );
  }
  return isFeatureEnabled(info, feature) ? children : <NotFoundPage />;
}

interface AppProps {
  /**
   * Mount prefix when embedded (e.g. `/ml/omnigent-embed`). The route table
   * matches the FULL pathname, so paths are declared as `${basename}/c/:id`.
   *
   * Why not rely on descendant-route prefix stripping? When embedded, web's
   * `<Routes>` uses the host's externalized react-router instance, but the host
   * mounts via `@databricks/web-shared/routing`, whose internal react-router
   * may be a DIFFERENT physical module — so the parent route-match context that
   * normally rebases descendant routes isn't reliably visible here. Matching
   * the absolute pathname removes that dependency. Standalone passes no
   * basename (BrowserRouter handles the root) and matches relatively (`prefix`
   * is empty, so every path is unchanged from the standalone route table).
   */
  basename?: string;
}

/**
 * The route table. AppShell is the parent layout-route — it renders
 * the sidebar + a main `<Outlet />` and every child route's content
 * lands in that outlet.
 *
 * The index opens the New Session composer. The session route supplies the
 * legacy chat's identity, while Workbench supplies each retained pane its
 * own conversation ID.
 *
 * **Accounts routes are CONDITIONAL** on the ``/v1/info`` probe
 * (see ``main.tsx`` + ``lib/CapabilitiesContext.tsx``). When
 * ``accounts_enabled`` is false — every header / OIDC deploy,
 * including the internal hosted product that syncs from this repo
 * — ``/login`` / ``/register`` / ``/members`` are NOT in the route
 * table at all. Navigating to any of those paths lands on
 * ``<NotFoundPage />``. The bundle still ships those components as
 * separate chunks (via ``React.lazy``) but they're never downloaded.
 *
 * ``/login`` and ``/register`` sit OUTSIDE the AppShell tree on
 * purpose — the shell loads sidebar / conversations / runner health
 * hooks which require an authed identity; mounting them on an
 * unauthed page is at best wasted fetches, at worst an infinite
 * loop with ``identity.ts``'s 401 redirect. Both pages own their
 * own minimal layout (centered card, no chrome).
 *
 * The wildcard route renders `<NotFoundPage />` for anything else. The
 * server's SPA fallback (`_SPAStaticFiles`) hands any extensionless URL
 * to the SPA, so unmatched paths land here after the bundle boots
 * rather than a server 404.
 */
function AppRoutes({ basename }: AppProps) {
  // Embedded: match the absolute pathname (`${basename}/...`). Standalone
  // (no basename): `prefix` is empty, so every `path` below is identical to
  // the original relative route table.
  const prefix = basename ?? "";
  const info = useServerInfo();

  // First-run: accounts on but no admin claimed yet. Route EVERY path to
  // the Create-admin form so the first visitor lands on it no matter how
  // they arrived (root, a bookmarked deep link, /login). The form's
  // /auth/setup is server-gated to the zero-admin state, and needs_setup
  // flips false the instant it succeeds — so this whole branch disappears
  // after the first admin exists.
  if (info !== "loading" && info.accounts_enabled && info.needs_setup) {
    return (
      <Suspense fallback={<PageLoading />}>
        <Routes>
          <Route path={basename ? `${prefix}/*` : "*"} element={<SetupPage />} />
        </Routes>
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<PageLoading />}>
      <Routes>
        {info !== "loading" && info.accounts_enabled && (
          <>
            <Route path={`${prefix}/login`} element={<LoginPage />} />
            <Route path={`${prefix}/register`} element={<RegisterPage />} />
          </>
        )}
        <Route path={`${prefix}/approve/:sessionId/:elicitationId`} element={<ApprovePage />} />
        <Route
          element={
            <ConversationNavigationProvider>
              <AppShell />
            </ConversationNavigationProvider>
          }
        >
          <Route path={prefix || "/"} element={<NewSessionPage />} />
          <Route path={`${prefix}/c/:conversationId`} element={<ChatPage />} />
          <Route path={`${prefix}/c/:conversationId/a/:attachmentId`} element={<ChatPage />} />
          <Route path={`${prefix}/c/:conversationId/m/:messageId`} element={<ChatPage />} />
          <Route path={`${prefix}/w/:workspaceId/f/*`} element={null} />
          <Route
            path={`${prefix}/grid/:gridId`}
            element={
              <FeatureGatedPage feature="grid_sessions_display_ui">
                <GridPage />
              </FeatureGatedPage>
            }
          />
          <Route path={`${prefix}/inbox`} element={<InboxPage />} />
          <Route
            path={`${prefix}/canvas`}
            element={
              <FeatureGatedPage feature="canvas">
                <CanvasLandingPage />
              </FeatureGatedPage>
            }
          />
          <Route
            path={`${prefix}/canvas/c/:conversationId`}
            element={
              <FeatureGatedPage feature="canvas">
                <ChatPage />
              </FeatureGatedPage>
            }
          />
          <Route path={`${prefix}/tasks`} element={<TasksPage />} />
          <Route
            path={`${prefix}/usage`}
            element={
              <FeatureGatedPage feature="usage_page">
                <UsagePage />
              </FeatureGatedPage>
            }
          />
          {/* Settings renders into the chat outlet so the conversations
              sidebar stays put — entering settings only swaps the card's
              content (the section nav) and the main area. The active section
              is carried in the URL (/settings/<section>); bare /settings
              redirects to the canonical General section. */}
          <Route
            path={`${prefix}/settings`}
            element={<Navigate to={`${prefix}/settings/general`} replace />}
          />
          <Route
            path={`${prefix}/settings/:section/:subSection?`}
            element={
              <Suspense fallback={<ContentSkeleton label="Loading settings…" rows={6} />}>
                <SettingsPage />
              </Suspense>
            }
          />
          <Route path={`${prefix}/extensions/:extensionId/*`} element={<ExtensionPageRoute />} />
          {/* Members / Policies are now settings sub-categories
              (/settings/members, /settings/policies) so entering them
              keeps the settings sidebar nav instead of dropping back to
              the conversation list. Redirect the old standalone paths so
              existing bookmarks / links still land in the right place.
              Registered in every multi-user mode (accounts AND OIDC) —
              the sections self-gate to admins. */}
          <Route
            path={`${prefix}/members`}
            element={<Navigate to={`${prefix}/settings/members`} replace />}
          />
          <Route
            path={`${prefix}/policies`}
            element={<Navigate to={`${prefix}/settings/policies`} replace />}
          />
          <Route path={basename ? `${prefix}/*` : "*"} element={<NotFoundPage />} />
        </Route>
      </Routes>
    </Suspense>
  );
}

export default function App(props: AppProps = {}) {
  return (
    <ChunkLoadErrorBoundary>
      <AppRoutes {...props} />
    </ChunkLoadErrorBoundary>
  );
}
