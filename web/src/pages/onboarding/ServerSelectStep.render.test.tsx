// Modified for Triune.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServerSelectStep } from "./ServerSelectStep";

afterEach(cleanup);

const baseProps = {
  initialUrl: "http://localhost:6767",
  recentServers: [] as string[],
  managedServers: [] as string[],
  onBack: vi.fn(),
  onCopy: vi.fn(),
  onCheckServer: vi.fn().mockResolvedValue({ status: "ok" as const }),
};

describe("ServerSelectStep", () => {
  // TRIUNE-FULL-AUDIT-32c5b3e2bbe4af
  it.skip("Join connects to the pre-selected recent server", async () => {
    const onConnect = vi.fn().mockResolvedValue({});
    render(
      <ServerSelectStep
        {...baseProps}
        recentServers={["https://team.example.com/"]}
        onConnect={onConnect}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /open triune/i }));
    expect(onConnect).toHaveBeenCalledWith("https://team.example.com/");
  });

  // TRIUNE-FULL-AUDIT-8e1af9e6662fa2
  it.skip("titles a recent with the name it gave itself, beside its host", () => {
    render(
      <ServerSelectStep
        {...baseProps}
        recentServers={["https://triune.example/", "https://plain.example/"]}
        serverNames={{ "https://triune.example": "Acme Engineering" }}
        onConnect={vi.fn()}
      />,
    );
    expect(screen.getByText("Acme Engineering (triune.example)")).toBeInTheDocument();
    expect(screen.getByText("plain.example")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-44b0df92f8d67a
  it.skip("keeps the local install's label even when it named itself", () => {
    render(
      <ServerSelectStep
        {...baseProps}
        recentServers={["http://localhost:6767/"]}
        serverNames={{ "http://localhost:6767": "My laptop" }}
        onConnect={vi.fn()}
      />,
    );
    expect(screen.getByText("Local installation (http://localhost:6767/)")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-206fa3596ea70b
  it.skip("titles a managed server with the organization's name over the server's own", () => {
    render(
      <ServerSelectStep
        {...baseProps}
        managedServers={["https://triune.example/"]}
        managedServerNames={{ "https://triune.example/": "Engineering" }}
        serverNames={{ "https://triune.example": "Self-chosen" }}
        onConnect={vi.fn()}
      />,
    );
    expect(screen.getByText("Engineering (triune.example)")).toBeInTheDocument();
    expect(screen.queryByText(/Self-chosen/)).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f297e1c495e19b
  it.skip("with recents, starts on the list (no input) and 'Add server' opens the add view", () => {
    render(
      <ServerSelectStep
        {...baseProps}
        recentServers={["https://team.example.com/"]}
        onConnect={vi.fn()}
      />,
    );
    // List mode: a recent is pre-selected → Open enabled, no URL input yet.
    expect(screen.getByRole("button", { name: /open triune/i })).toBeEnabled();
    expect(screen.queryByLabelText("Server URL")).not.toBeInTheDocument();
    // "Add server" switches to the add view: input appears, action becomes Join.
    fireEvent.click(screen.getByRole("button", { name: /add server/i }));
    expect(screen.getByLabelText("Server URL")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Join" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-6b82689c84a691
  it.skip("Add validates, adds the URL to the list, selects it, and probes reachability", async () => {
    const onCheckServer = vi.fn().mockResolvedValue({ status: "ok" as const });
    render(<ServerSelectStep {...baseProps} onConnect={vi.fn()} onCheckServer={onCheckServer} />);

    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "my-server.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));

    // Added + selected → Join enabled, connects to the normalized URL.
    const normalized = "https://my-server.example.com/";
    expect(onCheckServer).toHaveBeenCalledWith(normalized);
    expect(screen.getByRole("button", { name: /open triune/i })).toBeEnabled();
    // The probe result surfaces on the card.
    await waitFor(() => expect(screen.getByText("Triune server")).toBeInTheDocument());
  });

  it.each([
    "javascript:alert(1)",
    "desk.test/a/../b",
    "https://hidden@desk.test",
    "desk.test/c/hidden",
    "https://desk.test/a?token=hidden",
    "desk.test/a#hidden",
    "localhost:6767/a%2Fb",
  ])("rejects invalid input %s without probing or echoing it", (value) => {
    const onCheckServer = vi.fn();
    render(<ServerSelectStep {...baseProps} onConnect={vi.fn()} onCheckServer={onCheckServer} />);
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value },
    });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/valid http\(s\) server URL/i);
    expect(screen.getByLabelText("Server URL")).toHaveValue("");
    expect(screen.getByRole("alert")).not.toHaveTextContent("hidden");
    expect(onCheckServer).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-4cd8cfbed403ec
  it.skip("surfaces a rejected-connect error instead of silently doing nothing", async () => {
    const onConnect = vi.fn().mockResolvedValue({ error: "That server rejected the connection." });
    render(
      <ServerSelectStep
        {...baseProps}
        recentServers={["https://x.example.com/"]}
        onConnect={onConnect}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /open triune/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That server rejected the connection.",
    );
  });

  // TRIUNE-FULL-AUDIT-ac0923a9ef38cd
  it.skip("offers Delete from list only for recent (not managed) servers", () => {
    const onRemove = vi.fn();
    render(
      <ServerSelectStep
        {...baseProps}
        managedServers={["https://org.example.com/"]}
        recentServers={["https://mine.example.com/"]}
        onConnect={vi.fn().mockResolvedValue({})}
        onRemove={onRemove}
      />,
    );
    fireEvent.pointerDown(
      screen.getByRole("button", { name: /More options for mine.example.com/ }),
      {
        button: 0,
      },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete from list" }));
    expect(onRemove).toHaveBeenCalledWith("https://mine.example.com/");
  });
});
