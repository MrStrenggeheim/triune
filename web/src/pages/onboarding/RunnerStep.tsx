// Modified for Triune.
// Confirm laptop access before connecting to a preset server.
import { useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Laptop } from "lucide-react";
import { Card } from "@/components/ui/card";
import type { ConnectProgress } from "@/pages/onboarding/ServerSelectorV2";
import {
  ConnectStatus,
  InstallActionButton,
  OnboardingBackButton,
  OnboardingHeading,
  OnboardingRail,
} from "@/pages/onboarding/primitives";

export type Runner = "local";

export function RunnerStep({
  runnerTarget,
  installed,
  error,
  connection = null,
  onCancelConnect,
  onBack,
  onInstall,
}: {
  runnerTarget: string;
  /** Returning user (CLI installed) → "Open Triune"; new → "Install Triune". */
  installed?: boolean;
  /** A connect error to show above the actions. */
  error?: string;
  /** Progress of an in-flight direct connect (null when idle). */
  connection?: ConnectProgress | null;
  onCancelConnect?: () => void;
  onBack: () => void;
  onInstall: (runner?: Runner) => void;
}) {
  const [shareLaptop, setShareLaptop] = useState(false);
  const { origin, pathname } = new URL(runnerTarget);
  return (
    <div className="flex h-full flex-col px-2 pb-1 pt-3">
      <div className="-mx-2 min-h-0 flex-1 overflow-y-auto px-2">
        <OnboardingHeading>Where do you work today?</OnboardingHeading>

        <p id="runner-destination" className="mb-2 text-center text-base wrap-anywhere">
          <span className="sr-only">Server</span> <bdi dir="ltr">{origin + pathname}</bdi>
        </p>
        <label htmlFor="runner-local">
          <Card className="cursor-pointer flex-row pl-4 items-center shadow-card">
            <Checkbox
              id="runner-local"
              aria-describedby="runner-destination"
              checked={shareLaptop}
              onCheckedChange={(checked) => setShareLaptop(checked === true)}
              disabled={connection !== null}
            />
            <div className="flex flex-col">
              <span className="flex items-center justify-start gap-1">
                <Laptop className="size-4" aria-hidden />
                My laptop
              </span>

              <span className="text-center text-sm text-muted-foreground">
                The server will be able to run agents on this laptop.
              </span>
            </div>
          </Card>
        </label>

        <p className="mx-auto mt-4 max-w-sm text-center text-base text-muted-foreground">
          Leave My laptop unchecked to open the server without granting access to this computer.
        </p>

        {error && (
          <div role="alert" className="text-base wrap-anywhere text-destructive">
            <span className="font-medium">Couldn&apos;t connect to the server: </span>
            {error}
          </div>
        )}

        <ConnectStatus connection={connection} onCancel={onCancelConnect} />
      </div>

      <OnboardingRail>
        <OnboardingBackButton onClick={onBack} disabled={connection !== null} />
        <InstallActionButton
          installed={!shareLaptop || installed}
          disabled={connection !== null}
          loading={connection !== null && connection.phase !== "authenticating"}
          onClick={() => onInstall(shareLaptop ? "local" : undefined)}
        />
      </OnboardingRail>
    </div>
  );
}
