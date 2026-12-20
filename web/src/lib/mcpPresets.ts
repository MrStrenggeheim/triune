import { authenticatedFetch } from "./identity";

export interface McpPreset {
  name: string;
  title: string;
  url: string;
}

async function presetRequest(path: string, init?: RequestInit): Promise<Response> {
  const response = await authenticatedFetch(`/v1/mcp-presets${path}`, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(
      typeof body.detail === "string"
        ? body.detail
        : body.message || `Connector request failed (${response.status})`,
    );
  }
  return response;
}

export async function listMcpPresets(): Promise<McpPreset[]> {
  const response = await presetRequest("");
  return (await response.json()).presets;
}

export async function saveMcpPreset({ name, title, url }: McpPreset): Promise<McpPreset> {
  const response = await presetRequest(`/${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, url }),
  });
  return response.json();
}

export async function deleteMcpPreset(name: string): Promise<void> {
  await presetRequest(`/${encodeURIComponent(name)}`, { method: "DELETE" });
}
