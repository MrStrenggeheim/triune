// PolyForm Noncommercial 1.0.0. See LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { getBasePath } from "@/lib/basePath";
import {
  privateProfile,
  probeMobileCompanion,
  type MobileCompanionProfile,
} from "@/lib/capabilities";
import { getTriuneServerIdentity, mobileChatAllowed, setMobileChatAccess } from "@/lib/host";
import { getCurrentUserId } from "@/lib/identity";
import { setNativeRoutePaused } from "@/lib/nativeBridge";

export function deployment() {
  return JSON.stringify([getTriuneServerIdentity(), getBasePath()]);
}

export function namedViewer(value: unknown, demo?: boolean): value is string {
  if (demo) return value === "synthetic-guest";
  return (
    typeof value === "string" &&
    !/^(local|__public__)$/i.test(value) &&
    value.length <= 254 &&
    /^[a-z0-9][a-z0-9._+-]{0,63}(?:@(?:[a-z0-9-]+\.)+[a-z]{2,})?$/i.test(value)
  );
}

type Permission = "ask" | "allowed" | "declined" | "review" | "failed";

export function useMobilePermission(
  initial: MobileCompanionProfile,
  viewer: string,
  server: string,
  accounts: boolean,
) {
  const [profile, setProfile] = useState(initial);
  const [permission, setPermission] = useState<Permission>("ask");
  const [checking, setChecking] = useState<"refresh" | "approval" | null>(null);
  const [promptKey, setPromptKey] = useState(0);
  const pending = useRef<{ controller: AbortController; approvalRequested: boolean } | null>(null);
  const suspended = useRef(document.hidden);

  const cancel = useCallback(() => {
    setNativeRoutePaused(true);
    pending.current?.controller.abort();
    pending.current = null;
    setChecking(null);
    // A touch that began before suspension or a disclosure change must end on the old button.
    setPromptKey((key) => key + 1);
  }, []);

  const pause = useCallback(
    (reason: "declined" | "failed" | "review") => {
      setMobileChatAccess(() => false);
      cancel();
      setPermission(reason);
    },
    [cancel],
  );

  const check = useCallback(
    async function verify(activate: boolean) {
      if (suspended.current || document.hidden) return;
      if (pending.current) {
        if (activate) {
          pending.current.approvalRequested = true;
          setChecking("approval");
        }
        return;
      }
      const request = { controller: new AbortController(), approvalRequested: false };
      pending.current = request;
      setNativeRoutePaused(true);
      setChecking(activate ? "approval" : "refresh");
      const timer = window.setTimeout(() => {
        if (pending.current === request) pause("failed");
      }, 15000);
      try {
        // Do not replace the identity that owns the open document and its drafts.
        const { viewer: current, info } = await probeMobileCompanion(request.controller.signal);
        if (pending.current !== request) return;
        request.controller.signal.throwIfAborted();
        const next = privateProfile(info);
        if (
          !next ||
          info.accounts_enabled !== accounts ||
          current !== viewer ||
          !namedViewer(viewer, next.demo) ||
          getCurrentUserId() !== viewer ||
          deployment() !== server
        ) {
          pause("failed");
        } else if (JSON.stringify(next) !== JSON.stringify(profile)) {
          pause("review");
          setProfile(next);
        } else if (activate && !document.hidden) {
          setPermission("allowed");
        } else if (request.approvalRequested && !document.hidden) {
          // A tap during refresh needs its own post-tap probe, only if the refresh still matches.
          pending.current = null;
          void verify(true);
        } else {
          setPermission((previous) => (previous === "failed" ? "review" : previous));
        }
      } catch {
        if (pending.current === request) pause("failed");
      } finally {
        clearTimeout(timer);
        if (pending.current === request) {
          pending.current = null;
          setChecking(null);
          if (!suspended.current && mobileChatAllowed()) setNativeRoutePaused(false);
        }
      }
    },
    [accounts, pause, profile, server, viewer],
  );

  useLayoutEffect(() => {
    const suspend = () => {
      suspended.current = true;
      cancel();
    };
    const resume = () => {
      if (document.hidden) return;
      suspended.current = false;
      void check(false);
    };
    const visibility = () => (document.hidden ? suspend() : resume());
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) resume();
    };
    document.addEventListener("visibilitychange", visibility, true);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    return () => {
      pending.current?.controller.abort();
      pending.current = null;
      document.removeEventListener("visibilitychange", visibility, true);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
    };
  }, [cancel, check]);

  useLayoutEffect(() => {
    if (permission !== "allowed") return;
    const review = () => {
      pause("review");
      void check(false);
    };
    setMobileChatAccess(
      () =>
        !suspended.current &&
        !pending.current &&
        getCurrentUserId() === viewer &&
        deployment() === server,
      profile.revision ? { revision: profile.revision, review } : undefined,
    );
    setNativeRoutePaused(!mobileChatAllowed());
    return () => {
      setNativeRoutePaused(true);
      setMobileChatAccess(() => false);
    };
  }, [check, pause, permission, profile, server, viewer]);

  return { profile, permission, checking, promptKey, check, pause };
}
