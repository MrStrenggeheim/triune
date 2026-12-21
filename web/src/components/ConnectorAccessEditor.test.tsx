import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ConnectorAccessEditor } from "./ConnectorAccessEditor";
import { registryRequest, type RegistryService } from "@/lib/mcpRegistry";

vi.mock("@/lib/mcpRegistry", () => ({ registryRequest: vi.fn() }));

const service: RegistryService = {
  id: "slides",
  title: "Slides",
  description: "",
  auth: "oauth",
  connected: true,
  tools: ["read_presentation", "update_presentation"],
  connect_provider: "mcp-slides",
  grant_id: "grant",
  resource_label: "Presentation ID",
};

const access = {
  tools: [],
  resource_id: null,
  session_id: null,
  host_id: null,
  agent_id: null,
};

it("keeps the owner's selected tools and limits on failure and retries only on request", async () => {
  const updated = vi.fn().mockResolvedValue(null);
  vi.mocked(registryRequest)
    .mockRejectedValueOnce(new Error("Service unavailable"))
    .mockResolvedValueOnce({ saved: true });
  render(<ConnectorAccessEditor service={service} access={access} onChanged={updated} />);
  const save = screen.getByRole("button", { name: "Save access" });
  fireEvent.click(screen.getByRole("switch", { name: "read_presentation" }));
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Presentation ID"), { target: { value: "A" } });
  fireEvent.click(screen.getByText("Limit access to a chat, agent or host"));
  fireEvent.change(screen.getByLabelText("Chat ID"), { target: { value: "chat" } });
  fireEvent.click(save);
  expect(await screen.findByRole("alert")).toHaveTextContent("Service unavailable");
  expect(updated).not.toHaveBeenCalled();
  expect(screen.getByRole("switch", { name: "read_presentation" })).toBeChecked();
  expect(screen.getByRole("switch", { name: "update_presentation" })).not.toBeChecked();
  expect(screen.getByLabelText("Chat ID")).toHaveValue("chat");
  fireEvent.click(save);
  await waitFor(() => expect(updated).toHaveBeenCalledOnce());
  expect(registryRequest).toHaveBeenLastCalledWith("/slides/access", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_id: "grant",
      access: { ...access, tools: ["read_presentation"], resource_id: "A", session_id: "chat" },
    }),
  });
});
