import { useQuery } from "@tanstack/react-query";
import { listMcpPresets, type McpPreset } from "./mcpPresets";

export type Connector = McpPreset;
export { CONNECTOR_OPTIONS, connectorRequiresAuth, type ConnectorOption } from "./connectorCatalog";
export const CONNECTORS_KEY = ["mcp-presets"];

export function useConnectors(enabled = true) {
  return useQuery({
    queryKey: CONNECTORS_KEY,
    queryFn: listMcpPresets,
    enabled,
    retry: false,
  });
}
