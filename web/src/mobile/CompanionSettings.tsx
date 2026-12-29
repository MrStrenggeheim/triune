// PolyForm Noncommercial 1.0.0. See LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { SettingsGroup } from "@/components/SettingsGroup";
import { Button } from "@/components/ui/button";
import { useCompanion } from "./CompanionContext";

export function CompanionSettings() {
  const companion = useCompanion();
  if (!companion) return null;
  return (
    <SettingsGroup title="AI chat and privacy" contentClassName="space-y-4 text-ui">
      <p className="[overflow-wrap:anywhere]">
        <bdi>{companion.profile.operator}</bdi>{" "}
        {companion.profile.demo ? "simulates chat with" : "can share chat data with"}{" "}
        {companion.profile.recipients.join(", ")}. Withdrawing pauses chat on this device. It cannot
        recall data already sent.
      </p>
      <a
        className="block w-fit text-primary underline"
        href={companion.profile.privacy_url}
        target={companion.profile.demo ? undefined : "_blank"}
        rel="noopener noreferrer"
      >
        Privacy policy
      </a>
      <div className="flex flex-wrap gap-3">
        <Button variant="outline" onClick={companion.withdraw}>
          Withdraw permission
        </Button>
        <Button variant="outline" onClick={() => companion.report()}>
          Report content
        </Button>
      </div>
    </SettingsGroup>
  );
}
