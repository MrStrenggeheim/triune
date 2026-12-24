// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { OperationStatus } from "@/components/ui/loading";
import { showToast } from "@/components/ui/toast";
import { supportsHarnessAccounts, type HarnessAccountHarness } from "@/hooks/useHarnessAccounts";
import { machineAccountName, useHarnessIdentities } from "@/hooks/useHarnessIdentities";
import type { Host } from "@/hooks/useHosts";
import { useViewerId } from "@/hooks/useViewerId";
import { hostSupportsHarnessAccounts } from "@/lib/harnessAccountBinding";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import { HarnessLogin } from "./HarnessLogin";

interface MachineLoginProps {
  host: Host;
  harness: string | null;
  slug: string;
  onExit: (completed: boolean, saveName?: () => Promise<void>) => void;
}

export function MachineLogin(props: MachineLoginProps) {
  const { host, harness, slug, onExit } = props;
  if (!host.harness_accounts || !supportsHarnessAccounts(harness)) {
    return <HarnessLogin hostId={host.host_id} slug={slug} onExit={onExit} />;
  }
  return (
    <AccountLogin key={JSON.stringify([host.host_id, harness])} {...props} harness={harness} />
  );
}

function AccountLogin({
  host,
  harness,
  slug,
  onExit,
}: MachineLoginProps & { harness: HarnessAccountHarness }) {
  const viewerId = useViewerId();
  const authority = sessionMetadataAuthority();
  const [initial, setInitial] = useState<{ viewerId: string; authority: string } | null>(null);
  const changed = initial && (initial.viewerId !== viewerId || initial.authority !== authority);
  const eligible = !changed && hostSupportsHarnessAccounts(host, viewerId);
  const directory = useHarnessIdentities(eligible);
  const linked = directory.identities.some(
    (item) =>
      item.harness === harness &&
      item.profiles.some(
        (profile) => profile.host_id === host.host_id && profile.account_id === null,
      ),
  );
  // Keep the terminal mounted if a background refresh changes the binding.
  const [attempt, setAttempt] = useState<{ name?: string } | null>(null);
  const placeholder = machineAccountName(harness);

  async function saveName(name: string) {
    // The host check can finish after the dialog closes or the viewer changes.
    if (sessionMetadataAuthority() !== authority) {
      showToast("Your session changed. The account name wasn’t saved.", { duration: 0 });
      return;
    }
    try {
      await directory.create({
        host_id: host.host_id,
        harness,
        account_id: null,
        name,
      });
    } catch {
      showToast("Signed in, but couldn’t save the account name. Check Settings → Harnesses.", {
        duration: 0,
      });
    }
  }

  if (changed) return <p role="alert">Your session changed. Reopen sign-in to continue.</p>;
  if (viewerId === null) return <OperationStatus>Checking your account…</OperationStatus>;
  if (!initial) setInitial({ viewerId, authority });

  if (attempt) {
    const name = attempt.name;
    const save = name && eligible && !linked ? () => saveName(name) : undefined;
    return (
      <HarnessLogin
        hostId={host.host_id}
        slug={slug}
        onExit={(completed) => {
          const current = completed && sessionMetadataAuthority() === authority;
          onExit(current, current ? save : undefined);
        }}
      />
    );
  }
  if (directory.loading) return <OperationStatus>Checking account name…</OperationStatus>;
  if (!eligible || linked) {
    setAttempt({});
    return null;
  }
  return (
    <form
      className="flex flex-col items-start gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const name = new FormData(event.currentTarget).get("accountName");
        setAttempt(typeof name === "string" ? { name: name.trim() || placeholder } : {});
      }}
    >
      {directory.error ? (
        <p role="alert" className="text-sm text-destructive">
          Couldn’t load accounts. You can still sign in without saving a name.
        </p>
      ) : (
        <label className="flex w-full flex-col gap-1.5 text-ui">
          Account name (optional)
          <Input autoFocus maxLength={64} placeholder={placeholder} name="accountName" />
        </label>
      )}
      <Button type="submit">Continue</Button>
    </form>
  );
}
