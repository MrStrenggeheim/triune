import { Link } from "@/lib/routing";
import { Button } from "@/components/ui/button";
import { ContentSkeleton } from "@/components/ui/loading";
import { ServiceConnection } from "@/components/McpRegistry";
import { useMcpRegistryCatalog } from "@/hooks/useMcpRegistry";
import { useServerInfo } from "@/lib/CapabilitiesContext";

export function VaultAccounts({
  query = "",
  locked = false,
}: {
  query?: string;
  locked?: boolean;
}) {
  const info = useServerInfo();
  const enabled = info !== "loading" && !!info.enabled_connections?.includes("mcp");
  const { services, loading, refresh, error } = useMcpRegistryCatalog(enabled && !locked);
  if (locked) return null;
  if (info === "loading" || (enabled && loading)) {
    return <ContentSkeleton label="Loading connector accounts…" />;
  }
  if (enabled && error)
    return (
      <div role="alert" className="text-ui">
        {error}{" "}
        <Button size="sm" variant="outline" onClick={() => void refresh()}>
          Retry
        </Button>
      </div>
    );
  const accounts = enabled ? services.filter((s) => !s.personal_url && s.auth !== "none") : [];
  const filtered = accounts.filter((s) =>
    s.title.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const failed = [...new URLSearchParams(window.location.search)].some(
    ([key, value]) => key.startsWith("mcp-") && value === "error",
  );
  return (
    <div className="space-y-3">
      <p className="text-ui text-muted-foreground">
        {accounts.length
          ? "Triune stores these credentials on the server. They stay available to authorized chats when your personal Vault locks."
          : "No account sign-ins are configured on this server. Personal Vault items stay separate."}{" "}
        <Link className="underline" to="/settings/connectors">
          Manage connectors
        </Link>
      </p>
      {failed && (
        <p role="alert" className="text-ui text-destructive">
          Sign-in failed. Try connecting again.
        </p>
      )}
      {accounts.length > 0 && !filtered.length && (
        <p className="text-ui text-muted-foreground">No matching connector accounts.</p>
      )}
      {filtered.map((service) => (
        <ServiceConnection
          key={service.id}
          service={service}
          onChanged={async () => {
            await refresh();
          }}
        />
      ))}
    </div>
  );
}
