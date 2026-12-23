// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CapturedChanges } from "./CapturedChanges";

vi.mock("@/hooks/useSession", () => ({
  useSession: () => ({ session: { workspace: "/original" } }),
}));
vi.mock("@/components/ai-elements/code-block", () => ({
  CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre>,
}));
vi.mock("./MonacoDiffViewer", () => ({
  MonacoDiffViewer: ({
    before,
    after,
    allowComments,
  }: {
    before: string;
    after: string;
    allowComments: boolean;
  }) => (
    <pre aria-readonly={!allowComments}>
      {before} → {after}
    </pre>
  ),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("opens the first saved patch, switches source directories and restores only an authorized row", async () => {
  const external = "/tmp/review/same.txt";
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://local");
    const turn = url.searchParams.get("turn_id");
    const path = url.searchParams.get("path");
    const entry = { name: "same.txt", status: "modified", bytes: 42, modified_at: null };
    const identity = {
      source: "agent",
      baseline: "last_turn",
      turn_id: turn === "stale" ? "unrelated" : turn,
    };
    requests.push(url.pathname);
    if (url.pathname.endsWith("/changes")) {
      return Response.json({
        ...identity,
        ...(turn === "stable" ? { turn_id: "canonical", requested_turn_id: "stable" } : {}),
        shared_response: turn === "codex_shared",
        data: [
          { ...entry, path: external, outside_workspace: true },
          { ...entry, path: "src/same.txt" },
          { ...entry, path: "/unmarked/hidden.txt", name: "hidden.txt" },
        ],
      });
    }
    if (turn === "canonical")
      return Response.json({ ...identity, path, before: "previous", after: "committed" });
    return Response.json({ ...identity, path, patch: `+${turn} ${path}` });
  });
  function show(turnId: string) {
    return (
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TooltipProvider>
          <CapturedChanges viewId="review" sessionId="source" turnId={turnId} active />
        </TooltipProvider>
      </QueryClientProvider>
    );
  }
  const first = render(show("codex_shared"));
  expect(await screen.findByText(`+codex_shared ${external}`)).toBeVisible();
  expect(screen.getByText("Shared Codex turn")).toBeVisible();
  expect(screen.getByTitle("/tmp/review")).toBeVisible();
  expect(screen.queryByText("hidden.txt")).toBeNull();
  expect(screen.queryByRole("button", { name: /Actions for|Download|Reveal/ })).toBeNull();
  const rows = screen.getAllByRole("button", { name: "same.txt" });
  fireEvent.click(rows.find((row) => !row.hasAttribute("aria-current"))!);
  expect(await screen.findByText("+codex_shared src/same.txt")).toBeVisible();
  expect(screen.getByTitle("/original/src")).toBeVisible();
  first.unmount();
  const restored = render(show("codex_shared"));
  expect(await screen.findByText("+codex_shared src/same.txt")).toBeVisible();
  restored.rerender(show("stable"));
  expect(await screen.findByText("previous → committed")).toHaveAttribute("aria-readonly", "true");
  restored.rerender(show("stale"));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByText(/\+codex_shared/)).toBeNull();
  expect(requests).toEqual(
    [
      "changes",
      "agent-diff",
      "agent-diff",
      "changes",
      "agent-diff",
      "changes",
      "agent-diff",
      "changes",
    ].map((endpoint) => `/v1/sessions/source/resources/environments/default/${endpoint}`),
  );
});
