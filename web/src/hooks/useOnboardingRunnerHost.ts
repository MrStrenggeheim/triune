// Modified for Triune.
import { useEffect, useRef, useState } from "react";
import type { Host } from "@/hooks/useHosts";
import { getHostIdentity, isElectronShell, takeOnboardingRunner } from "@/lib/nativeBridge";

/** How long the new-session picker waits for the onboarding runner to come online. */
export const ONBOARDING_RUNNER_GRACE_MS = 30_000;

/**
 * Resolve the laptop selected during desktop onboarding to its online host.
 * `pending` holds the picker's own default while the runner is still coming
 * online; after the grace period it gives up and the normal default applies.
 */
export function useOnboardingRunnerHost(hosts: Host[] | undefined): {
  pending: boolean;
  hostId: string | null;
} {
  // undefined = not asked yet; the shell hands the choice over only once.
  const [runner, setRunner] = useState<"local" | null | undefined>(() =>
    isElectronShell() ? undefined : null,
  );
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current || runner !== undefined) return;
    asked.current = true;
    void takeOnboardingRunner().then(setRunner, () => setRunner(null));
  }, [runner]);

  const [localHostId, setLocalHostId] = useState<string | null>(null);
  useEffect(() => {
    if (!runner) return;
    let cancelled = false;
    void getHostIdentity().then((identity) => {
      if (cancelled) return;
      if (!identity?.hostId) setRunner(null);
      else setLocalHostId(identity.hostId);
    });
    return () => {
      cancelled = true;
    };
  }, [runner]);
  const hostId =
    runner === "local" && hosts?.some((h) => h.status === "online" && h.host_id === localHostId)
      ? localHostId
      : null;

  // Stop waiting after the grace period, unless the runner already resolved.
  useEffect(() => {
    if (runner === null || hostId) return;
    const timer = setTimeout(() => setRunner(null), ONBOARDING_RUNNER_GRACE_MS);
    return () => clearTimeout(timer);
  }, [runner, hostId]);

  const pending = runner !== null && hostId === null;
  return { pending, hostId };
}
