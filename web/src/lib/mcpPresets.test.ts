import { expect, it, vi } from "vitest";
import { authenticatedFetch } from "./identity";
import { deleteMcpPreset, listMcpPresets, saveMcpPreset } from "./mcpPresets";

vi.mock("./identity", () => ({ authenticatedFetch: vi.fn() }));

it("saves only endpoint fields, lists presets, deletes and surfaces validation failures", async () => {
  const endpoint = { title: "Docs", url: "https://docs.example.test/mcp" };
  const preset = { name: "docs", ...endpoint };
  const request = vi
    .mocked(authenticatedFetch)
    .mockResolvedValueOnce(Response.json(preset))
    .mockResolvedValueOnce(Response.json({ presets: [preset] }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ detail: "Invalid URL" }, { status: 422 }));
  const input = { ...preset, headers: { authorization: "excluded" } };
  await expect(saveMcpPreset(input)).resolves.toEqual(preset);
  expect(request).toHaveBeenCalledWith(
    "/v1/mcp-presets/docs",
    expect.objectContaining({ method: "PUT", body: JSON.stringify(endpoint) }),
  );
  await expect(listMcpPresets()).resolves.toEqual([preset]);
  await deleteMcpPreset("docs");
  expect(request).toHaveBeenLastCalledWith("/v1/mcp-presets/docs", { method: "DELETE" });
  await expect(saveMcpPreset(preset)).rejects.toThrow("Invalid URL");
});
