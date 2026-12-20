import { useState } from "react";
import { Plug } from "lucide-react";
import { withBasePath } from "@/lib/basePath";
import { CONNECTOR_OPTIONS } from "@/lib/connectorCatalog";
import { cn } from "@/lib/utils";

export function ConnectorIcon({
  url,
  serviceId,
  className,
}: {
  url?: string;
  serviceId?: string;
  className?: string;
}) {
  const [failedName, setFailedName] = useState<string>();
  const option =
    CONNECTOR_OPTIONS.find((entry) => entry.url === url) ??
    CONNECTOR_OPTIONS.find((entry) => entry.name === serviceId);
  const classes = cn("size-5 shrink-0", className);

  if (!option || option.name === failedName) {
    return <Plug aria-hidden="true" className={classes} />;
  }
  return (
    <img
      key={option.name}
      alt=""
      className={cn(classes, "object-contain", option.invertInDark && "dark:invert")}
      src={withBasePath(`/connector-icons/${option.name}.png`)}
      onError={() => setFailedName(option.name)}
    />
  );
}
