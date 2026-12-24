// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, cleanup, render, screen } from "@testing-library/react";
import { Terminal } from "@xterm/xterm";
import userEvent from "@testing-library/user-event";
import { copyText } from "@/lib/clipboard";
import { showToast } from "@/components/ui/toast";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { TerminalView } from "@/components/blocks/TerminalView";
import { HarnessLogin } from "./HarnessLogin";
import { signInAdapter, signInLines } from "./harnessSignIn";

let view: ComponentProps<typeof TerminalView>;
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/components/ui/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/components/blocks/TerminalView", () => ({
  TerminalView: (props: ComponentProps<typeof TerminalView>) => {
    view = props;
    return <div>Manual terminal</div>;
  },
}));

afterEach(cleanup);

const device = "https://auth.openai.com/codex/device";
const callback = "https://platform.claude.com/oauth/code/callback";
const authorize =
  "https://claude.com/cai/oauth/authorize?" +
  new URLSearchParams({
    client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    response_type: "code",
    redirect_uri: callback,
    code_challenge_method: "S256",
    code_challenge: "example",
    state: "synthetic",
  });

async function write(term: Terminal, output: string) {
  await new Promise<void>((resolve) => {
    term.write(output, resolve);
  });
}

it("recognizes complete wrapped Claude prompts without echoing browser codes", async () => {
  const term = new Terminal({ cols: 32, rows: 8 });
  const parse = signInAdapter("claude")!;
  await write(term, authorize.slice(0, -3));
  expect(parse(signInLines(term))).toBeNull();
  await write(term, authorize.slice(-3) + "\r\nPaste code: FAKE-CODE");
  expect(parse(signInLines(term))).toEqual({ href: authorize });
  term.dispose();
});

it.each([
  { outcome: "accepts", suffix: "" },
  { outcome: "rejects", suffix: "&access_token=SYNTHETIC" },
])("$outcome a long indented Claude URL split into hard rows", async ({ suffix }) => {
  const term = new Terminal({ cols: 24, rows: 8 });
  const parse = signInAdapter("claude")!;
  const long = authorize + "&scope=" + "user%3Aprofile+".repeat(96) + "user%3Ainference";
  const rows = (long + suffix).match(/.{1,20}/g)!;
  await write(term, "  " + rows.join("\r\n  ") + "\r\nPaste code: ");
  expect(parse(signInLines(term))).toEqual(suffix ? null : { href: long });
  term.dispose();
});

it("rejects unexpected Claude fields, including encoded names and nested parameters", () => {
  const parse = signInAdapter("claude")!;
  for (const extra of [
    "access_token=SYNTHETIC",
    "%61ccess_token=SYNTHETIC",
    "code_verifier=SYNTHETIC",
    "client_secret=SYNTHETIC",
    "code=SYNTHETIC",
    "login_hint=SYNTHETIC",
    "unknown=SYNTHETIC",
    "%73tate=duplicate",
    "scope=user%3Aprofile%26token%3DSYNTHETIC",
  ]) {
    expect(parse([authorize + "&" + extra])).toBeNull();
  }
  expect(parse([authorize + "%26access_token%3DSYNTHETIC"])).toBeNull();
});

it("submits a single Claude browser code through the same PTY and waits for exit", async () => {
  const user = userEvent.setup();
  const onExit = vi.fn();
  const { unmount } = render(<HarnessLogin hostId="host" slug="claude" onExit={onExit} />);
  await screen.findByText("Manual terminal");
  const term = new Terminal({ cols: 40 });
  const input = vi.fn();
  term.onData(input);
  await write(term, authorize + "\r\nPaste code:");
  act(() => view.signIn!.onScreen!(term));
  const field = screen.getByLabelText("Code from Claude");
  await user.click(field);
  await user.paste("fake\nsecond");
  expect(screen.getByRole("alert")).toBeVisible();
  expect(input).not.toHaveBeenCalled();
  await user.paste("fake-code#synthetic");
  await user.click(screen.getByRole("button", { name: "Submit code" }));
  expect(input).toHaveBeenCalledExactlyOnceWith("fake-code#synthetic\r");
  expect(field).toHaveValue("");
  // A repaint of the same prompt must not rearm the completed submission.
  act(() => view.signIn!.onScreen!(term));
  await user.click(field);
  await user.paste("duplicate");
  await user.click(screen.getByRole("button", { name: "Submit code" }));
  expect(input).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert")).toBeVisible();
  expect(onExit).not.toHaveBeenCalled();
  unmount();
  act(() => view.onStateChange!({ kind: "closed", code: 1000, reason: "" }));
  expect(onExit).not.toHaveBeenCalled();
  term.dispose();
});

it("removes the Claude link and keeps manual entry when a later prompt fails verification", async () => {
  render(<HarnessLogin hostId="host" slug="claude" onExit={vi.fn()} />);
  const terminal = await screen.findByText("Manual terminal");
  const term = new Terminal({ cols: 40 });
  const valid = authorize + "&code=true&scope=user%3Aprofile+user%3Ainference";
  await write(term, valid + "\r\n");
  act(() => view.signIn!.onScreen!(term));
  expect(screen.getByRole("link")).toHaveAttribute("href", valid);
  await write(term, valid + "&access_token=SYNTHETIC\r\n");
  act(() => view.signIn!.onScreen!(term));
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByLabelText("Code from Claude")).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "Show terminal" }));
  expect(terminal).toBeVisible();
  term.dispose();
});

it("rejects foreign, ambiguous and cross-harness destinations and unrelated codes", () => {
  for (const href of [
    authorize.replace("claude.com", "claude.com.example"),
    authorize.replace("claude.com", "claude.com@example.org"),
    authorize.replace("https:", "http:"),
    authorize.replace(encodeURIComponent(callback), "https://example.org"),
    authorize + "&redirect_uri=https://example.org",
    authorize.replace("client_id=", "other="),
    device,
  ])
    expect(signInAdapter("claude")!([href])).toBeNull();
  for (const href of [authorize, device + "?next=other", device + "/evil", "http://example.org"]) {
    expect(signInAdapter("codex")!([href])).toBeNull();
  }
  expect(signInAdapter("codex")!([device, "Other", "FAKE-CODE"])).toEqual({ href: device });
  expect(signInAdapter("unknown")).toBeUndefined();
});

it("keeps the host terminal mounted and clears prompts on profile change and close", async () => {
  const onComplete = vi.fn();
  const onExit = vi.fn();
  const props = { slug: "codex", hostId: "host", onComplete, onExit };
  const { rerender } = render(<HarnessLogin {...props} accountId="first" />);
  await screen.findByText("Manual terminal");
  expect(view.signIn).toMatchObject({ hostId: "host", harness: "codex", accountId: "first" });
  const term = new Terminal({ cols: 27 });
  await write(
    term,
    "   \x1b[34m" +
      device +
      "\x1b[0m\r\n\r\n2. Enter this one-time code (expires in 15 minutes)\r\n   FAKE-CODE\r\n",
  );
  act(() => view.signIn!.onScreen!(term));
  expect(screen.getByRole("link")).toHaveAttribute("href", device);
  expect(screen.getByRole("link")).toHaveAttribute("rel", "noopener noreferrer");
  expect(screen.getByText("FAKE-CODE")).toBeVisible();
  const user = userEvent.setup();
  expect(view.active).toBe(false);
  await user.click(screen.getByRole("button", { name: "Copy link" }));
  expect(copyText).toHaveBeenLastCalledWith(device);
  expect(screen.getByRole("button", { name: "Copy link" })).toHaveTextContent("Copied");
  await user.click(screen.getByRole("button", { name: "Copy code" }));
  expect(copyText).toHaveBeenLastCalledWith("FAKE-CODE");
  expect(screen.getByRole("button", { name: "Copy code" })).toHaveTextContent("Copied");
  expect(showToast).not.toHaveBeenCalled();
  const terminal = screen.getByText("Manual terminal");
  await user.click(screen.getByRole("button", { name: "Show terminal" }));
  expect(view.active).toBe(true);
  expect(screen.getByText("Manual terminal")).toBe(terminal);
  rerender(<HarnessLogin {...props} accountId="second" />);
  expect(screen.queryByRole("link")).toBeNull();
  expect(onComplete).not.toHaveBeenCalled();
  act(() => view.signIn!.onScreen!(term));
  act(() => {
    view.onStateChange!({ kind: "closed", code: 1006, reason: "" });
    view.signIn!.onScreen!(term);
  });
  expect(screen.queryByText("FAKE-CODE")).toBeNull();
  expect(onComplete).toHaveBeenCalledTimes(1);
  expect(onExit).toHaveBeenCalledWith(false);
  term.dispose();
});
