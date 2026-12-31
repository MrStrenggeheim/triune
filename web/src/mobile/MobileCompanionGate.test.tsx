// PolyForm Noncommercial 1.0.0. See LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BubbleView } from "@/components/chat/chatBubbleParts";
import { FALLBACK_SERVER_INFO, type ServerInfo } from "@/lib/capabilities";
import { hostFetch, mobileChatAllowed, setMobileChatAccess } from "@/lib/host";
import * as identity from "@/lib/identity";
import { CompanionSettings } from "./CompanionSettings";
import { MobileCompanionGate } from "./MobileCompanionGate";

const profile = {
  version: 1 as const,
  revision: "a".repeat(64),
  operator: "Example server",
  recipients: ["Provider A", "Provider B"],
  privacy_url: "https://example.org/privacy/",
};
const info: ServerInfo = {
  ...FALLBACK_SERVER_INFO,
  accounts_enabled: true,
  login_url: "/login",
  sharing_mode: "off",
  public_sharing_enabled: false,
  mobile_companion: profile,
};
const demo = {
  ...info,
  accounts_enabled: false,
  login_url: null,
  mobile_companion: { ...profile, demo: true, revision: undefined, privacy_url: "/privacy/" },
};
const start = vi.fn();
const setup = vi.fn();
const request = vi.fn<typeof identity.authenticatedFetch>();
const viewerChanged = new Set<() => void>();
let viewer: string | null;
let server: ServerInfo;
const transport = vi.fn<typeof fetch>();

beforeEach(() => {
  viewer = "alice";
  server = info;
  vi.stubGlobal("triuneNative", { kind: "ios", storeRelease: true, openServerSetup: setup });
  setMobileChatAccess(() => false);
  vi.stubGlobal("fetch", transport);
  transport.mockImplementation(async (path) => {
    if (String(path).endsWith("/v1/me")) return Response.json({ user_id: viewer });
    if (String(path).endsWith("/v1/info")) return Response.json(server);
    return Response.json({ object: "list", data: [] });
  });
  vi.spyOn(identity, "getCurrentUserId").mockImplementation(() => viewer);
  vi.spyOn(identity, "resolveIdentity").mockImplementation(async () => viewer);
  vi.spyOn(identity, "subscribeIdentity").mockImplementation((listener) => {
    viewerChanged.add(listener);
    return () => viewerChanged.delete(listener);
  });
  vi.spyOn(identity, "authenticatedFetch").mockImplementation(request);
  request.mockImplementation(async () => Response.json({ object: "list", data: [] }));
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  setMobileChatAccess(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function tree(boot: ServerInfo | "loading" = info, route = "/") {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[route]}>
        <MobileCompanionGate info={boot} startChat={start}>
          <CompanionSettings />
          <BubbleView
            bubble={{
              kind: "assistant",
              responseId: "private-message",
              stableId: "private-answer",
              lifecycle: "completed",
              error: null,
              items: [
                {
                  kind: "text",
                  itemId: "text",
                  final: true,
                  text: 'Private answer\n\n```triune-artifact\n{"file_id":"uploaded-id"}\n```',
                },
              ],
            }}
          />
        </MobileCompanionGate>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

it("allows changing servers during a stalled probe and recovers when the disclosure arrives", async () => {
  vi.useFakeTimers();
  const { rerender } = render(tree("loading"));
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  click("Change server");
  expect(setup).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  rerender(tree());
  await allow();
  expect(start).toHaveBeenCalledOnce();
});

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

async function allow() {
  await act(async () => click("Allow for this launch"));
}

function chooseCategory() {
  fireEvent.click(screen.getByRole("combobox"));
  fireEvent.click(screen.getByRole("option", { name: "Spam" }));
}

it.each([
  undefined,
  { kind: "electron", storeRelease: true },
  { kind: "ios", storeRelease: false },
  { kind: "android" },
])("keeps the normal extension provider and transcript for %j", (bridge) => {
  vi.stubGlobal("triuneNative", bridge);
  render(tree());
  expect(screen.getByTestId("message-bubble")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
  expect(request).toHaveBeenCalledWith(expect.stringContaining("extensions"), expect.anything());
});

it.each(["ios", "android"])(
  "blocks %s before permission and on withdrawal without clearing drafts",
  async (kind) => {
    vi.stubGlobal("triuneNative", { kind, storeRelease: true, openServerSetup: setup });
    const draft = vi.spyOn(Storage.prototype, "removeItem");
    const { rerender, unmount } = render(tree("loading"));
    expect(start).not.toHaveBeenCalled();
    rerender(tree());
    expect(screen.getByText(profile.operator)).toBeInTheDocument();
    for (const recipient of profile.recipients) expect(screen.getByText(recipient)).toBeVisible();
    const privacy = () => screen.getByRole("link", { name: "Privacy policy" });
    expect(privacy()).toHaveAttribute("href", profile.privacy_url);
    expect(privacy()).toHaveAttribute("target", "_blank");
    expect(privacy()).toHaveAttribute("rel", "noopener noreferrer");
    click("Don’t allow");
    click("Change server");
    expect(setup).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(draft).not.toHaveBeenCalled();
    expect(screen.queryByTestId("message-bubble")).toBeNull();
    await allow();
    expect(start).toHaveBeenCalledOnce();
    expect(privacy()).toHaveAttribute("href", profile.privacy_url);
    expect(privacy()).toHaveAttribute("target", "_blank");
    expect(privacy()).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText(/previews are unavailable/)).toBeVisible();
    expect(document.querySelector("iframe")).toBeNull();
    expect(request).not.toHaveBeenCalled();
    click("Withdraw permission");
    expect(screen.queryByTestId("message-bubble")).toBeNull();
    await expect(hostFetch("/v1/sessions", { method: "POST" })).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(2);
    await allow();
    expect(transport.mock.calls.map(([path]) => path)).toEqual([
      "/v1/me",
      "/v1/info",
      "/v1/me",
      "/v1/info",
    ]);
    for (const [, init] of transport.mock.calls) {
      expect(init).toMatchObject({ cache: "no-store", mode: "same-origin", redirect: "error" });
      expect(new Headers(init?.headers).has("X-Triune-Mobile-Disclosure")).toBe(false);
    }
    expect(screen.getByTestId("message-bubble")).toBeVisible();
    unmount();
    render(tree());
    expect(screen.queryByTestId("message-bubble")).toBeNull();
  },
);

it.each([
  FALLBACK_SERVER_INFO,
  { ...info, needs_setup: true },
  { ...info, single_user: true },
  { ...info, sharing_mode: "on" as const },
  { ...info, public_sharing_enabled: true },
  { ...info, mobile_companion: { ...profile, revision: undefined } },
])("offers a different server on unsupported configurations", (boot) => {
  render(tree(boot, "/login"));
  click("Change server");
  expect(setup).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it.each(["/register?invite=abc", "/REGISTER/", "/%72egister", "/setup"])(
  "blocks account creation at %s",
  (path) => {
    render(tree(info, path));
    expect(screen.getByRole("link", { name: "Continue" })).toHaveAttribute("href", "/login");
    expect(start).not.toHaveBeenCalled();
  },
);

it.each([
  null,
  "local",
  "__public__",
  " ",
  " alice",
  "a\nb",
  "a@@b",
  "a@b",
  "a\u202Eb",
  "a".repeat(255),
])("blocks chat without a signed-in viewer (%j)", async (value) => {
  viewer = value;
  render(tree());
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Allow for this launch" })).toBeNull();
  expect(start).not.toHaveBeenCalled();
});

it("offers existing account login without mounting chat", async () => {
  viewer = null;
  render(tree(info, "/login?reauth=1"));
  expect(await screen.findByLabelText("Username")).toBeInTheDocument();
  expect(screen.getByLabelText("Password")).toBeInTheDocument();
  expect(start).not.toHaveBeenCalled();
});

it.each(["/auth/login", null])(
  "masks the named OIDC or proxy viewer and omits the private server mount (%j)",
  async (login_url) => {
    vi.stubGlobal("__TRIUNE_BASE_PATH__", "/private-mount");
    viewer = "alice+test@example.org";
    server = { ...info, accounts_enabled: false, login_url };
    render(tree(server));
    expect(screen.getByText("a•••")).toBeVisible();
    expect(document.body).not.toHaveTextContent(viewer);
    expect(document.body).not.toHaveTextContent("private-mount");
    await allow();
    expect(start).toHaveBeenCalledOnce();
  },
);

function delayViewerProbe() {
  let resolve!: (response: Response) => void;
  transport.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  return async (userId: string | null) =>
    act(async () => resolve(Response.json({ user_id: userId })));
}

it("honors one demo tap during a focus probe only after a fresh account and disclosure check", async () => {
  viewer = "synthetic-guest";
  server = demo;
  render(tree(demo));
  const focus = delayViewerProbe();
  fireEvent.focus(window);
  const approval = delayViewerProbe();
  await allow();
  expect(mobileChatAllowed()).toBe(false);
  expect(screen.getByRole("button", { name: "Allow for this launch" })).toBeDisabled();
  await focus(viewer);
  expect(start).not.toHaveBeenCalled();
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    "/v1/me",
    "/v1/info",
    "/v1/me",
    "/v1/info",
  ]);
  await approval(viewer);
  expect(start).toHaveBeenCalledOnce();
  expect(mobileChatAllowed()).toBe(true);
  expect(screen.getByTestId("message-bubble")).toBeVisible();
});

it.each(["viewer", "disclosure"])(
  "discards a tap when focus finds a changed %s",
  async (change) => {
    render(tree());
    const focus = delayViewerProbe();
    if (change === "disclosure") {
      server = { ...info, mobile_companion: { ...profile, revision: "b".repeat(64) } };
    }
    fireEvent.focus(window);
    await allow();
    await focus(change === "viewer" ? "bob" : viewer);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(start).not.toHaveBeenCalled();
    expect(mobileChatAllowed()).toBe(false);
    expect(screen.getByRole(change === "viewer" ? "alert" : "status")).toBeVisible();
  },
);

it("drops a tap during focus when the page becomes hidden and resumes without consent", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  render(tree());
  const focus = delayViewerProbe();
  fireEvent.focus(window);
  await allow();
  hidden.mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await focus(viewer);
  expect(start).not.toHaveBeenCalled();
  expect(mobileChatAllowed()).toBe(false);
  await allow();
  expect(start).toHaveBeenCalledOnce();
});

it("does not apply a touch started on the old disclosure to a replacement", async () => {
  const user = userEvent.setup();
  render(tree());
  const button = screen.getByRole("button", { name: "Allow for this launch" });
  await user.pointer({ target: button, keys: "[TouchA>]" });
  server = { ...info, mobile_companion: { ...profile, recipients: ["Provider C"] } };
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(screen.getByText("Provider C")).toBeVisible();
  await user.pointer("[/TouchA]");
  expect(start).not.toHaveBeenCalled();
  expect(mobileChatAllowed()).toBe(false);
  await allow();
  expect(start).toHaveBeenCalledOnce();
});

it("requires a second click on a changed disclosure even after withdrawal", async () => {
  render(tree());
  await allow();
  click("Withdraw permission");
  server = { ...info, mobile_companion: { ...profile, recipients: ["Provider C"] } };
  await allow();
  expect(screen.getByText("Provider C")).toBeVisible();
  expect(screen.queryByText("Provider A")).toBeNull();
  expect(start).toHaveBeenCalledOnce();
  expect(mobileChatAllowed()).toBe(false);
  await allow();
  expect(start).toHaveBeenCalledTimes(2);
});

it("disarms writes while suspended and requires review for a revision-only change", async () => {
  const setRoutePaused = vi.fn();
  vi.stubGlobal("triuneNative", {
    kind: "ios",
    workspaceVersion: 1,
    storeRelease: true,
    setRoutePaused,
  });
  render(tree());
  await allow();
  expect(setRoutePaused).toHaveBeenLastCalledWith(false);
  act(() => window.dispatchEvent(new Event("pagehide")));
  expect(setRoutePaused).toHaveBeenLastCalledWith(true);
  expect(mobileChatAllowed()).toBe(false);
  server = { ...info, mobile_companion: { ...profile, revision: "b".repeat(64) } };
  await act(async () => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  expect(screen.getByRole("status")).toHaveTextContent("Review");
  expect(mobileChatAllowed()).toBe(false);
  expect(setRoutePaused).toHaveBeenLastCalledWith(true);
  await allow();
  expect(mobileChatAllowed()).toBe(true);
  expect(setRoutePaused).toHaveBeenLastCalledWith(false);
});

it.each([
  () => Response.json({ user_id: "bob" }),
  () => Response.json({ user_id: "__public__" }),
  () => Response.json({ user_id: null }, { status: 401 }),
  () => new Response("broken"),
  () => {
    throw new Error("offline");
  },
])("pauses on a failed or changed identity and never switches the viewer (%#)", async (reply) => {
  render(tree());
  await allow();
  transport.mockImplementationOnce(async () => reply());
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(screen.getByRole("alert")).toBeVisible();
  expect(mobileChatAllowed()).toBe(false);
  expect(identity.getCurrentUserId()).toBe("alice");
  await act(async () => click("Try again"));
  expect(mobileChatAllowed()).toBe(false);
  expect(start).toHaveBeenCalledOnce();
  await allow();
  expect(start).toHaveBeenCalledTimes(2);
});

it.each([
  { sharing_mode: "read_only" },
  { sharing_mode: undefined },
  { public_sharing_enabled: undefined },
  { public_sharing_enabled: "false" },
  { needs_setup: true },
  { single_user: true },
  { mobile_companion: undefined },
  { mobile_companion: { ...profile, revision: "broken" } },
])("refuses a newly unsafe raw server response (%j)", async (change) => {
  render(tree());
  transport
    .mockResolvedValueOnce(Response.json({ user_id: viewer }))
    .mockResolvedValueOnce(Response.json({ ...info, ...change }));
  await allow();
  expect(screen.getByRole("alert")).toBeVisible();
  expect(start).not.toHaveBeenCalled();
});

it("ignores an activation that settles after declining, even if the transport ignores abort", async () => {
  render(tree());
  const approval = delayViewerProbe();
  click("Allow for this launch");
  expect(screen.getByRole("button", { name: "Allow for this launch" })).toBeDisabled();
  click("Don’t allow");
  expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await approval(viewer);
  expect(start).not.toHaveBeenCalled();
  expect(mobileChatAllowed()).toBe(false);
});

it("discards a late activation after the viewer changes", async () => {
  const { unmount } = render(tree());
  const approval = delayViewerProbe();
  click("Allow for this launch");
  act(() => {
    viewer = "bob";
    viewerChanged.forEach((notify) => notify());
  });
  await approval("alice");
  expect(start).not.toHaveBeenCalled();
  expect(screen.getByText("b•••")).toBeVisible();
  await allow();
  expect(start).toHaveBeenCalledOnce();
  unmount();
  expect(mobileChatAllowed()).toBe(false);
});

it("cannot resume when a suspended check returns after withdrawal", async () => {
  render(tree());
  await allow();
  const refresh = delayViewerProbe();
  act(() => {
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("focus"));
  });
  expect(transport).toHaveBeenCalledTimes(4);
  expect(mobileChatAllowed()).toBe(false);
  click("Withdraw permission");
  await refresh(viewer);
  expect(screen.getByRole("status")).toHaveTextContent("Your unsent drafts stay here");
  expect(mobileChatAllowed()).toBe(false);
});

it("times out a stalled disclosure even when its transport ignores abort", async () => {
  vi.useFakeTimers();
  render(tree());
  transport
    .mockResolvedValueOnce(Response.json({ user_id: viewer }))
    .mockReturnValueOnce(new Promise(() => {}));
  await allow();
  act(() => {
    vi.advanceTimersByTime(15000);
  });
  expect(screen.getByRole("alert")).toBeVisible();
  expect(transport.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(start).not.toHaveBeenCalled();
});

it("keeps a disabled server paused after a review response until recovery and approval", async () => {
  render(tree());
  await allow();
  server = { ...info, mobile_companion: undefined };
  transport.mockResolvedValueOnce(
    new Response(null, {
      status: 412,
      headers: { "X-Triune-Mobile-Review": "required" },
    }),
  );
  await act(async () => {
    await hostFetch("/api/mobile/reports", { method: "POST" });
  });
  expect(screen.getByRole("alert")).toBeVisible();
  expect(mobileChatAllowed()).toBe(false);
  server = info;
  await act(async () => click("Try again"));
  expect(screen.getByRole("status")).toHaveTextContent("Review");
  expect(mobileChatAllowed()).toBe(false);
  await allow();
  expect(mobileChatAllowed()).toBe(true);
});

it("disarms a stale grant immediately, checks both probes and never retries the rejected send", async () => {
  render(tree());
  await allow();
  server = {
    ...info,
    mobile_companion: { ...profile, recipients: ["Provider C"], revision: "c".repeat(64) },
  };
  transport.mockClear().mockResolvedValueOnce(
    new Response(null, {
      status: 412,
      headers: { "X-Triune-Mobile-Review": "required" },
    }),
  );
  const path = "/v1/sessions/example/events";
  await act(async () => {
    const response = await hostFetch(path, { method: "POST" });
    expect(response.status).toBe(412);
    expect(mobileChatAllowed()).toBe(false);
    await expect(hostFetch(path, { method: "POST" })).rejects.toThrow("permission");
  });
  expect(screen.getByText("Provider C")).toBeVisible();
  expect(transport.mock.calls.map(([url]) => url)).toEqual([path, "/v1/me", "/v1/info"]);
  expect(new Headers(transport.mock.calls[0][1]?.headers).get("X-Triune-Mobile-Disclosure")).toBe(
    profile.revision,
  );
  await allow();
  expect(transport.mock.calls.filter(([url]) => url === path)).toHaveLength(1);
  await hostFetch(path, { method: "POST" });
  expect(
    new Headers(transport.mock.calls.at(-1)?.[1]?.headers).get("X-Triune-Mobile-Disclosure"),
  ).toBe("c".repeat(64));
});

it("invalidates permission and pending reports when the viewer, deployment or disclosure changes", async () => {
  const { rerender } = render(tree());
  await allow();
  click("Report content");
  chooseCategory();
  request.mockImplementationOnce(() => new Promise(() => {}));
  click("Send report");
  const signal = request.mock.calls[0][1]?.signal;
  act(() => {
    viewer = "bob";
    viewerChanged.forEach((notify) => notify());
  });
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByTestId("message-bubble")).toBeNull();
  await allow();
  vi.stubGlobal("__TRIUNE_BASE_PATH__", "/another");
  rerender(tree());
  expect(screen.queryByTestId("message-bubble")).toBeNull();
  await allow();
  rerender(tree({ ...info, mobile_companion: { ...profile, recipients: ["Provider C"] } }));
  expect(screen.getByText("Provider C")).toBeVisible();
  expect(screen.queryByTestId("message-bubble")).toBeNull();
});

it("requires the simulator guest when a demo is advertised", async () => {
  render(tree(demo));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(start).not.toHaveBeenCalled();
});

it("links the simulator guest to the local privacy notice in the same tab", async () => {
  server = demo;
  viewer = "synthetic-guest";
  render(tree(demo));
  const privacy = () => screen.getByRole("link", { name: "Privacy policy" });
  expect(privacy()).toHaveAttribute("href", "/privacy/");
  expect(privacy()).not.toHaveAttribute("target");
  expect(start).not.toHaveBeenCalled();
  await allow();
  expect(privacy()).toHaveAttribute("href", "/privacy/");
  expect(privacy()).not.toHaveAttribute("target");
});

it("simulates a report without claiming delivery or hiding the answer", async () => {
  server = demo;
  viewer = "synthetic-guest";
  render(tree(demo));
  await allow();
  await hostFetch("/v1/sessions", { method: "POST" });
  expect(
    new Headers(transport.mock.calls.at(-1)?.[1]?.headers).has("X-Triune-Mobile-Disclosure"),
  ).toBe(false);
  click("Report");
  expect(screen.getByRole("dialog")).toHaveTextContent("discards your sample report");
  chooseCategory();
  request.mockResolvedValueOnce(Response.json({ receipt: "demo-id" }, { status: 201 }));
  click("Simulate report");
  expect(await screen.findByRole("status")).toHaveTextContent("Simulation complete");
  expect(screen.getByRole("dialog")).not.toHaveTextContent("publisher received");
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({ category: "spam" });
  click("Done");
  expect(screen.getByTestId("message-bubble")).toHaveTextContent("Private answer");
});

it("sends only an authored report once, then hides the answer reversibly", async () => {
  render(tree());
  await allow();
  click("Report");
  chooseCategory();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "  my explanation  " } });
  let confirm!: (response: Response) => void;
  const result = new Promise<Response>((resolve) => {
    confirm = resolve;
  });
  request.mockReturnValueOnce(result);
  click("Send report");
  expect(screen.getByRole("button", { name: "Send report" })).toBeDisabled();
  fireEvent.submit(document.querySelector("form")!);
  expect(request).toHaveBeenCalledOnce();
  const [url, init] = request.mock.calls[0];
  expect(url).toBe("/api/mobile/reports");
  expect(init).toMatchObject({ method: "POST", redirect: "error", referrerPolicy: "no-referrer" });
  expect(JSON.parse(String(init?.body))).toEqual({ category: "spam", comment: "my explanation" });
  confirm(Response.json({ receipt: "safe_Receipt-42" }, { status: 201 }));
  expect(await screen.findByText("safe_Receipt-42")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("The report service confirmed receipt.");
  fireEvent.click(await screen.findByRole("button", { name: "Done" }));
  expect(screen.queryByTestId("message-bubble")).toBeNull();
  click("Show answer");
  expect(screen.getByTestId("message-bubble")).toHaveTextContent("Private answer");
});

it.each([
  () => Response.json({ receipt: "ok" }, { status: 200 }),
  () => Response.json({ receipt: "bad!" }, { status: 201 }),
  () => Response.json({ receipt: "demo-id" }, { status: 201 }),
  () => Response.json({ receipt: "x".repeat(65) }, { status: 201 }),
  () => Response.json({}, { status: 201 }),
  () => new Response("broken", { status: 201, headers: { "content-type": "application/json" } }),
  () => new Response('{"receipt":"ok"}', { status: 201 }),
  () => {
    throw new Error("offline");
  },
])(
  "preserves the report after an uncertain delivery and waits for manual retry (%#)",
  async (failure) => {
    render(tree());
    await allow();
    click("Report content");
    chooseCategory();
    const comment = screen.getByRole("textbox");
    fireEvent.change(comment, { target: { value: "x".repeat(1001) } });
    expect(screen.getByRole("button", { name: "Send report" })).toBeDisabled();
    fireEvent.change(comment, { target: { value: "my comment" } });
    request.mockImplementationOnce(async () => failure());
    click("Send report");
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(comment).toHaveValue("my comment");
    expect(request).toHaveBeenCalledOnce();
    request.mockResolvedValueOnce(Response.json({ receipt: "ok" }, { status: 201 }));
    click("Retry report");
    fireEvent.click(await screen.findByRole("button", { name: "Done" }));
    expect(request).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("message-bubble")).toBeVisible();
  },
);
