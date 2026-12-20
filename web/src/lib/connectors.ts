import { useQuery } from "@tanstack/react-query";
import { listMcpPresets, type McpPreset } from "./mcpPresets";

export type Connector = McpPreset;
export const CONNECTORS_KEY = ["mcp-presets"];

export function useConnectors(enabled = true) {
  return useQuery({
    queryKey: CONNECTORS_KEY,
    queryFn: listMcpPresets,
    enabled,
    retry: false,
  });
}

export interface ConnectorOption extends Connector {
  description: string;
  docs: string;
  auth?: string;
}

export const CONNECTOR_OPTIONS: ConnectorOption[] = [
  {
    name: "context7",
    title: "Context7",
    description:
      "Search library documentation and code examples. Anonymous requests have lower limits.",
    url: "https://mcp.context7.com/mcp",
    docs: "https://context7.com/docs/resources/all-clients",
  },
  {
    name: "microsoft-learn",
    title: "Microsoft Learn",
    description: "Search Microsoft documentation and code samples.",
    url: "https://learn.microsoft.com/api/mcp",
    docs: "https://learn.microsoft.com/training/support/mcp",
  },
  {
    name: "google-slides",
    title: "Google Slides",
    description: "Read presentations, preview slides and edit content.",
    url: "https://slidesmcp.googleapis.com/mcp/v1",
    docs: "https://developers.google.com/workspace/slides/api/guides/configure-mcp-server",
    auth: "Set up a Google Cloud project and an OAuth client for AI agents. Sign in with a compatible client that can request approvals.",
  },
  {
    name: "github",
    title: "GitHub",
    description: "Explore repositories, issues and pull requests.",
    url: "https://api.githubcopilot.com/mcp/",
    docs: "https://github.com/github/github-mcp-server#remote-github-mcp-server",
    auth: "GitHub requires OAuth or a personal access token with the permissions needed for your repositories.",
  },
  {
    name: "linear",
    title: "Linear",
    description: "Find and update issues, projects and comments.",
    url: "https://mcp.linear.app/mcp",
    docs: "https://linear.app/docs/mcp",
    auth: "Linear requires OAuth or a bearer token, such as a restricted API key.",
  },
  {
    name: "notion",
    title: "Notion",
    description: "Search and edit pages in your workspace.",
    url: "https://mcp.notion.com/mcp",
    docs: "https://developers.notion.com/guides/mcp/get-started-with-mcp",
    auth: "Complete OAuth in a compatible client to authorize access to your Notion workspace.",
  },
];

export function connectorRequiresAuth(url: string) {
  return CONNECTOR_OPTIONS.some((entry) => entry.url === url && !!entry.auth);
}
