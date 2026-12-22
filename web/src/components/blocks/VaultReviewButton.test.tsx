// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type * as IdentityModule from "@/lib/identity";
import { VaultRequests } from "./VaultReviewButton";

const fetchRequest = vi.hoisted(() => vi.fn());
vi.mock("@/lib/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof IdentityModule>()),
  authenticatedFetch: fetchRequest,
}));
vi.mock("@/hooks/useViewerId", () => ({ useViewerId: () => "owner" }));

const login = { id: "reader", kind: "login", name: "Library", username: "reader@example.test" };
const url = "https://library.test/check";
const request = {
  id: "pending",
  session_id: "chat",
  expires_at: Date.now() / 1000 + 300,
  operation: { kind: "http", auth: "basic", target: url, method: "PATCH", body: { active: true } },
  url,
  items: [login],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fetchRequest.mockReset();
});

it("keeps checking a running chat in the background without allowing a hidden decision", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fetchRequest.mockImplementation(async () => Response.json({ requests: [request] }));
  render(<VaultRequests sessionId="chat" working />);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(fetchRequest.mock.calls.length).toBeGreaterThan(1);
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(fetchRequest.mock.calls.some(([, init]) => init.method === "POST")).toBe(false);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
});

it.each(["focus", "pageshow"])("rechecks an idle chat immediately on %s", async (event) => {
  vi.useFakeTimers();
  fetchRequest
    .mockResolvedValueOnce(Response.json({ requests: [] }))
    .mockResolvedValueOnce(Response.json({ requests: [request] }));
  render(<VaultRequests sessionId="chat" working={false} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  fireEvent(window, new Event(event));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
});

it("recovers from a stalled read and a temporarily unavailable chat without reloading", async () => {
  vi.useFakeTimers();
  fetchRequest
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockImplementation(async () => Response.json({ requests: [request] }));
  render(<VaultRequests sessionId="chat" working />);
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(fetchRequest.mock.calls[0][1].signal.aborted).toBe(true);
  expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
});

it("polls until a running request appears even when no tool call renders", async () => {
  vi.useFakeTimers();
  fetchRequest
    .mockResolvedValueOnce(Response.json({ requests: [] }))
    .mockResolvedValueOnce(Response.json({ requests: [request] }));
  render(<VaultRequests sessionId="chat" working />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.queryByRole("group", { name: "Vault request" })).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
});

it("finds a pending request on a fresh chat mount without transcript items or Vault state", async () => {
  let pending = true;
  fetchRequest.mockImplementation(async (_path, init) => {
    if (init.method === "POST") {
      pending = false;
      return Response.json({ ok: true });
    }
    return Response.json({ requests: pending ? [request] : [] });
  });
  const first = render(<VaultRequests sessionId="chat" working />);
  const card = await screen.findByRole("group", { name: "Vault request" });
  for (const value of ["PATCH", url, "active", login.name, login.username])
    expect(card).toHaveTextContent(value);
  expect(card.querySelector("input[type=password]")).toBeNull();
  first.unmount();
  render(<VaultRequests sessionId="chat" working={false} />);
  fireEvent.click(await screen.findByRole("button", { name: "Allow once" }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "Vault request" })).toBeNull());
  const posts = fetchRequest.mock.calls.filter(([, init]) => init.method === "POST");
  expect(posts).toHaveLength(1);
  expect(JSON.parse(posts[0][1].body)).toEqual({ approved: true, item_id: login.id });
});

it("requires a choice despite an agent hint and clears the card on chat switch", async () => {
  fetchRequest
    .mockResolvedValueOnce(
      Response.json({
        requests: [
          {
            ...request,
            item_hint: login.name,
            items: [login, { ...login, id: "writer", name: "Writer" }],
          },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json({ requests: [] }));
  const view = render(<VaultRequests sessionId="chat" working />);
  expect(await screen.findByRole("button", { name: "Allow once" })).toBeDisabled();
  fireEvent.click(screen.getByRole("combobox"));
  fireEvent.click(screen.getByRole("option", { name: /Writer/ }));
  expect(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
  view.rerender(<VaultRequests sessionId="other" working />);
  expect(screen.queryByRole("group", { name: "Vault request" })).toBeNull();
  expect(fetchRequest.mock.calls[0][1].signal.aborted).toBe(true);
});

it("can deny with no matching credential", async () => {
  fetchRequest
    .mockResolvedValueOnce(Response.json({ requests: [{ ...request, items: [] }] }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ requests: [] }));
  render(<VaultRequests sessionId="chat" working />);
  expect(await screen.findByRole("button", { name: "Allow once" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  await waitFor(() => expect(fetchRequest).toHaveBeenCalledTimes(3));
  expect(JSON.parse(fetchRequest.mock.calls[1][1].body)).toEqual({ approved: false });
});
