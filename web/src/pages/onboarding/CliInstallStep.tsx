// Modified for Triune.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { OnboardingBackButton, OnboardingHeading } from "./primitives";

export function CliInstallStep({
  onBack,
  onRecheck,
  localLaunchSupported,
  onConnectAnyway,
}: {
  onBack: () => void;
  localLaunchSupported?: boolean;
  onRecheck?: () => Promise<boolean>;
  onConnectAnyway?: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string>();
  const recheck = async () => {
    setChecking(true);
    setError(undefined);
    try {
      if (!(await onRecheck?.())) {
        setError("Triune CLI not found. Make sure triune is on your PATH, then check again.");
      }
    } catch {
      setError("Could not check for the Triune CLI. Please try again.");
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-4 px-2 pb-1 pt-8">
      <OnboardingHeading>Install the Triune CLI</OnboardingHeading>
      <p className="text-base text-muted-foreground">
        {localLaunchSupported === false
          ? "Install and start Triune in WSL2, then open its server URL from Join your team."
          : "Automatic installation is unavailable on this platform. Follow the installation instructions for your operating system, then return here and check again."}
      </p>
      <Button asChild variant="outline">
        <a
          href="https://github.com/MrStrenggeheim/triune#run-on-your-machine"
          target="_blank"
          rel="noreferrer"
        >
          Installation instructions
        </a>
      </Button>
      {localLaunchSupported !== false && (
        <p className="text-sm text-muted-foreground">
          Check that <code>triune --version</code> works in a new terminal.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="mt-auto flex justify-between gap-2">
        <OnboardingBackButton onClick={onBack} />
        {onConnectAnyway && (
          <Button variant="outline" onClick={onConnectAnyway}>
            Continue anyway
          </Button>
        )}
        {localLaunchSupported !== false && (
          <Button loading={checking} disabled={!onRecheck} onClick={recheck}>
            Check again
          </Button>
        )}
      </div>
    </div>
  );
}
