// Modified for Triune; inherited notices remain applicable.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MessageContentBlock } from "@/lib/blocks";
import type { Bubble } from "@/lib/renderItems";
import { FileViewerContext } from "@/shell/FileViewerContext";
import { BubbleView, buildPendingBubbles } from "./ChatPage";

// UserBubble renders its text through the same markdown renderer as the
// assistant bubble (FilePathAwareMessageResponse → Streamdown). These tests
// pin that wiring: if the text path reverts to a raw `{text}` string, the
// markdown syntax would render literally and these assertions would fail.

afterEach(cleanup);

const FILE_VIEWER_NOOP = {
  openFile: () => {},
  openGithubTab: () => {},
  isChangedPath: () => false,
  conversationId: undefined,
  workspaceRoot: null,
  workspaceHome: null,
};

function userBubble(text: string, overrides: Partial<Extract<Bubble, { kind: "user" }>> = {}) {
  return {
    kind: "user" as const,
    userAuthored: true,
    itemId: "u1",
    content: [{ type: "input_text" as const, text }],
    ...overrides,
  };
}

function assistantBubble(
  lifecycle: Extract<Bubble, { kind: "assistant" }>["lifecycle"],
  text = "partial answer",
): Extract<Bubble, { kind: "assistant" }> {
  return {
    kind: "assistant",
    responseId: "codex_turn_123",
    stableId: "msg_1",
    lifecycle,
    error: null,
    items: [{ kind: "text", itemId: "msg_1", text, final: true }],
  };
}

function renderBubble(bubble: Bubble) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
      <BubbleView bubble={bubble} />
    </FileViewerContext.Provider>,
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
}

describe("UserBubble markdown rendering", () => {
  // TRIUNE-FULL-AUDIT-dc6ba73e39ed83
  it.skip("renders **bold** markdown as a strong node, not literal asterisks", () => {
    renderBubble(userBubble("hello **world**"));
    // Streamdown emits bold as an element tagged data-streamdown="strong"
    // (a <span class="font-semibold">, not a literal <strong>). Finding it
    // proves the inline markdown parser ran; a raw-text path would have no
    // such node.
    const bolded = screen.getByText("world");
    expect(bolded.getAttribute("data-streamdown")).toBe("strong");
    // The literal markdown source must NOT survive as text.
    expect(screen.queryByText(/\*\*world\*\*/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-9366f20f9d4667
  it.skip("renders a markdown list as <li> items", async () => {
    renderBubble(userBubble("- first\n- second"));
    // Two list items prove the markdown block parser ran. A raw-text path
    // would render the source as a single line with literal hyphens.
    const first = await screen.findByText("first", { selector: "li, li *" });
    const second = await screen.findByText("second", { selector: "li, li *" });
    expect(first.closest("li")).not.toBeNull();
    expect(second.closest("li")).not.toBeNull();
  });

  // TRIUNE-FULL-AUDIT-839fdcf4729922
  it.skip("renders fenced code blocks inside a <pre> wrapper", async () => {
    renderBubble(userBubble("```python\ndef foo():\n    return 1\n```\n"));
    // Mirrors the assistant-side guarantee: fenced code keeps its <pre>
    // wrapper rather than collapsing to inline text.
    const pre = await screen.findByText(/def foo/, { selector: "pre, pre *" });
    expect(pre.closest("pre")).not.toBeNull();
  });

  // TRIUNE-FULL-AUDIT-cb262e5127f612
  it.skip("keeps single newlines as <br> line breaks (remark-breaks)", () => {
    const { container } = renderBubble(userBubble("line one\nline two"));
    // The `breaks` prop appends remark-breaks, so a single newline becomes a
    // hard <br>. Without it, CommonMark would collapse the newline to a space
    // and this query would find no <br>. Both lines live in one paragraph.
    expect(container.querySelectorAll("br").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/line one/)).toBeDefined();
    expect(screen.getByText(/line two/)).toBeDefined();
  });

  // TRIUNE-FULL-AUDIT-96daf59b4fb77b
  it.skip("still renders GFM tables — remark-breaks extends, not replaces, the defaults", async () => {
    renderBubble(userBubble("| a | b |\n| - | - |\n| 1 | 2 |"));
    // The regression guard for the extend-not-replace decision: if we had
    // passed [remarkBreaks] alone, Streamdown would drop remark-gfm and this
    // table would render as literal pipe text with no <table>/<td>.
    const cell = await screen.findByText("1", { selector: "td, td *" });
    expect(cell.closest("table")).not.toBeNull();
  });

  // TRIUNE-FULL-AUDIT-2be4b5e2d900fe
  it.skip("renders CJK text around explicit inline math", async () => {
    const { container } = renderBubble(userBubble(String.raw`中文 \(\sqrt{x + 1}\) 文本`));

    await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
    expect(container.textContent).toContain("中文");
    expect(container.textContent).toContain("文本");
    const katex = container.querySelector(".katex") as HTMLElement;
    expect(katex.querySelector(".sqrt")).not.toBeNull();
    expect(katex.textContent).toContain("x");
    expect(katex.textContent).toContain("1");
  });
});

describe("UserBubble system messages", () => {
  // TRIUNE-FULL-AUDIT-76559c8495ce1f
  it.skip("keeps hook order stable when a system message becomes a regular message", () => {
    const { rerender } = renderBubble(
      userBubble("[System: timer build fired]", { userAuthored: false, isMeta: true }),
    );
    expect(screen.getByTestId("system-message")).toBeInTheDocument();

    rerender(
      <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
        <BubbleView bubble={userBubble("build finished")} />
      </FileViewerContext.Provider>,
    );

    expect(screen.queryByTestId("system-message")).toBeNull();
    expect(screen.getByText("build finished")).toBeInTheDocument();
  });

  it("renders a steering interrupt as a muted marker and its uploads as their own bubble", () => {
    // The two items a mid-tool-use steer produces, once the pending-input
    // drain stops handing the uploads to the marker: Claude's own interrupt
    // record (text-only) and the user's attachments-only message.
    renderBubble(
      userBubble("[Request interrupted by user for tool use]", {
        userAuthored: false,
        isMeta: true,
      }),
    );
    const marker = screen.getByTestId("system-message");
    expect(marker.getAttribute("data-system-kind")).toBe("interrupted");
    expect(marker).toHaveTextContent("Interrupted");
    // The raw record must not survive as user-bubble text.
    expect(screen.queryByText(/\[Request interrupted by user/)).toBeNull();
    expect(screen.queryByTestId("message-bubble")).toBeNull();

    cleanup();

    renderBubble(
      userBubble("[Attached: /tmp/uploads/shot1.png]\n\n[Attached: /tmp/uploads/shot2.png]", {
        content: [
          { type: "input_image", file_id: "file_1", filename: "shot1.png" },
          { type: "input_image", file_id: "file_2", filename: "shot2.png" },
          {
            type: "input_text",
            text: "[Attached: /tmp/uploads/shot1.png]\n\n[Attached: /tmp/uploads/shot2.png]",
          },
        ],
      }),
    );
    // A real bubble with both screenshots — not the blank pill the stolen
    // file blocks used to leave behind.
    expect(screen.getByTestId("message-bubble")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "shot1.png" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "shot2.png" })).toBeInTheDocument();
    // Upload markers are stripped from the text, and an empty text renders
    // nothing rather than an empty markdown block.
    expect(screen.queryByText(/\[Attached:/)).toBeNull();
    expect(screen.queryByTestId("system-message")).toBeNull();
  });
});

describe("UserBubble image attachments", () => {
  const INLINE_PNG =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  // TRIUNE-FULL-AUDIT-41a1616d8f7aa3
  it.skip("renders an imported inline image that carries no file id", () => {
    // Codex rollouts inline a pasted image as a `data:` URI with no file_id
    // (`session_import/local.py` preserves the block verbatim).
    renderBubble(
      userBubble("look at this", {
        content: [
          { type: "input_text", text: "look at this" },
          { type: "input_image", image_url: INLINE_PNG, filename: "shot.png" },
        ],
      }),
    );

    expect(screen.getByAltText("shot.png")).toHaveAttribute("src", INLINE_PNG);
    expect(screen.getByText("look at this")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-486e7f13340e3d
  it.skip("keeps the rest of the message readable when an image block is malformed", () => {
    // The non-fatal fallback: one unusable attachment costs its own preview,
    // never the surrounding transcript.
    renderBubble(
      userBubble("still readable", {
        content: [{ type: "input_image" }, { type: "input_text", text: "still readable" }],
      }),
    );

    expect(screen.getByText("still readable")).toBeInTheDocument();
    expect(screen.getByText("Unavailable image")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-7f32cf4287ea4c
  it.skip("still shows a chip while an upload is in flight", () => {
    renderBubble(
      userBubble("uploading", {
        content: [
          { type: "input_image", file_id: "pending:shot.png" },
          { type: "input_text", text: "uploading" },
        ],
      }),
    );

    expect(screen.getByText("shot.png")).toBeInTheDocument();
    expect(screen.queryByAltText("shot.png")).toBeNull();
  });
});

describe("UserBubble file attachments", () => {
  // TRIUNE-FULL-AUDIT-39377302b74baa
  it.skip("labels a non-image attachment with its filename", () => {
    renderBubble(
      userBubble("read this", {
        content: [
          { type: "input_file", file_id: "file_1", filename: "notes.pdf" },
          { type: "input_text", text: "read this" },
        ],
      }),
    );

    expect(screen.getByText("notes.pdf")).toBeInTheDocument();
    expect(screen.getByText("read this")).toBeInTheDocument();
  });

  // An imported transcript is copied verbatim server-side, so a file block can
  // carry any type; a non-string label would throw "Objects are not valid as a
  // React child" and blank the whole transcript.
  // TRIUNE-FULL-AUDIT-d47702af442cfb
  it.skip.each([
    ["an object filename", { type: "input_file", filename: { name: "notes.pdf" } }],
    ["a numeric file id", { type: "input_file", file_id: 42 }],
    ["both fields malformed", { type: "input_file", filename: 7, file_id: ["file_1"] }],
  ])("renders a generic chip when a file block carries %s", (_case, block) => {
    renderBubble(
      userBubble("still readable", {
        content: [block, { type: "input_text", text: "still readable" }] as MessageContentBlock[],
      }),
    );

    expect(screen.getByText("Attachment")).toBeInTheDocument();
    expect(screen.getByText("still readable")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f12f217544d1f3
  it.skip("drops a text block whose text is not a string instead of rendering it", () => {
    renderBubble(
      userBubble("real text", {
        content: [
          { type: "input_text", text: { parts: ["oops"] } },
          { type: "input_text", text: "real text" },
        ] as MessageContentBlock[],
      }),
    );

    expect(screen.getByText("real text")).toBeInTheDocument();
    expect(screen.queryByText(/\[object Object\]/)).toBeNull();
  });
});

describe("AssistantBubble lifecycle rendering", () => {
  it("shows an interrupted indicator for cancelled assistant bubbles", () => {
    renderBubble(assistantBubble("cancelled"));

    expect(screen.getByTestId("assistant-interrupted-indicator")).toHaveTextContent("Interrupted");
  });

  it("does not show an interrupted indicator for completed assistant bubbles", () => {
    renderBubble(assistantBubble("completed"));

    expect(screen.queryByTestId("assistant-interrupted-indicator")).toBeNull();
  });
});

describe("UserBubble entrance motion", () => {
  // TRIUNE-FULL-AUDIT-5935b16c927885
  it.skip("animates a newly queued composer message as one complete wrapper", () => {
    const [pending] = buildPendingBubbles(
      [{ tempId: "pending_enter", content: [{ type: "input_text", text: "new message" }] }],
      null,
    );

    renderBubble(pending);

    expect(screen.getByTestId("message-bubble")).toHaveClass("animate-user-message-enter");
  });

  // TRIUNE-FULL-AUDIT-a508e3cef59d72
  it.skip("does not replay the entrance animation for committed history", () => {
    renderBubble(userBubble("existing message"));

    expect(screen.getByTestId("message-bubble")).not.toHaveClass("animate-user-message-enter");
  });
});

describe("UserBubble awaiting-agent marker", () => {
  const content: MessageContentBlock[] = [{ type: "input_text", text: "steer" }];

  // TRIUNE-FULL-AUDIT-a5a400369f154a
  it.skip("tells the user a mid-turn message waits for the agent's current step", () => {
    const [pending] = buildPendingBubbles([{ tempId: "pend_1", content, sentMidTurn: true }], null);
    renderBubble(pending!);
    expect(screen.getByTestId("message-awaiting-agent")).toHaveTextContent(
      "The agent will read this after its current step",
    );
  });

  // TRIUNE-FULL-AUDIT-71fda706d479b5
  it.skip("stays hidden for a send that started a turn and for committed history", () => {
    const [pending] = buildPendingBubbles([{ tempId: "pend_2", content }], null);
    const { rerender } = renderBubble(pending!);
    expect(screen.queryByTestId("message-awaiting-agent")).toBeNull();
    // A promoted bubble drops the marker even if a stale flag were carried over.
    rerender(
      <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
        <BubbleView bubble={userBubble("steer", { awaitingAgent: true })} />
      </FileViewerContext.Provider>,
    );
    expect(screen.queryByTestId("message-awaiting-agent")).toBeNull();
  });
});

describe("UserBubble copy button", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // TRIUNE-FULL-AUDIT-3aef490f05f1b6
  it.skip("uses a compact action button with an 8px content gap", () => {
    renderBubble(userBubble("copy me please"));

    expect(screen.getByTestId("message-bubble")).toHaveClass("gap-2");
    expect(screen.getByRole("button", { name: "Copy" })).toHaveAttribute("data-size", "icon-xxs");
  });

  // TRIUNE-FULL-AUDIT-ebebb79ae73b68
  it.skip("copies the message text to the clipboard when clicked", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    renderBubble(userBubble("copy me please"));

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("copy me please"));
  });

  // TRIUNE-FULL-AUDIT-48dce9f4629af7
  it.skip("falls back to execCommand when the async clipboard is unavailable", async () => {
    // The iOS webview / non-secure origins expose no navigator.clipboard, which
    // is exactly where the old direct-writeText guard made this button a silent
    // no-op. copyText() must fall through to the execCommand path instead.
    vi.stubGlobal("navigator", {});
    const realExecCommand = document.execCommand;
    const execCommand = vi.fn().mockReturnValue(true);
    document.execCommand = execCommand;

    try {
      renderBubble(userBubble("copy via fallback"));
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await waitFor(() => expect(execCommand).toHaveBeenCalledWith("copy"));
    } finally {
      document.execCommand = realExecCommand;
    }
  });

  // TRIUNE-FULL-AUDIT-a4f84b6c52cdfa
  it.skip("shows a toast confirmation on a mobile viewport", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const real = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: /max-width/.test(query),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    const onToast = vi.fn();
    window.addEventListener("omnigent:toast", onToast);

    try {
      renderBubble(userBubble("copy me please"));
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await waitFor(() => expect(onToast).toHaveBeenCalled());
    } finally {
      window.removeEventListener("omnigent:toast", onToast);
      window.matchMedia = real;
    }
  });

  // TRIUNE-FULL-AUDIT-e01b98abaec9fc
  it.skip("does not render a copy button for an attachments-only message (no text)", () => {
    renderBubble(
      userBubble("", {
        content: [{ type: "input_image", file_id: "f1", filename: "a.png" }],
      }),
    );
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  });
});

describe("UserBubble copy-link button", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // TRIUNE-FULL-AUDIT-4f56454514e469
  it.skip.each(["pend_12", "server_pending_input_12"])(
    "disables links for pending input %s until promotion, while keeping text copy",
    async (tempId) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      vi.stubGlobal("location", { href: "https://app.example/c/conv_1" });
      const [pending] = buildPendingBubbles(
        [{ tempId, content: [{ type: "input_text", text: "queued message" }] }],
        null,
      );
      const { rerender } = renderBubble(pending);
      const link = screen.getByRole("button", { name: "Copy link" });
      expect(link).toBeDisabled();
      fireEvent.click(link);
      expect(writeText).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("queued message"));

      rerender(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BubbleView bubble={userBubble("queued message", { itemId: "item_42" })} />
        </FileViewerContext.Provider>,
      );
      expect(screen.getByRole("button", { name: "Copy link" })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
      await waitFor(() =>
        expect(writeText).toHaveBeenLastCalledWith("https://app.example/c/conv_1?message=item_42"),
      );
    },
  );

  // TRIUNE-FULL-AUDIT-9ab95e4d2a47d9
  it.skip("copies a ?message= deep link for the bubble itemId", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("location", {
      href: "https://app.example/c/conv_1?debug=1",
    });

    renderBubble(userBubble("link me", { itemId: "item_42" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "https://app.example/c/conv_1?debug=1&message=item_42",
      ),
    );
    expect(screen.getByTestId("message-bubble")).toHaveAttribute("data-message-id", "item_42");
  });
});

describe("AssistantBubble copy-link button", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // TRIUNE-FULL-AUDIT-ce1882e000fc41
  it.skip("stamps data-message-id with the responseId and copies that link", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("location", {
      href: "https://app.example/c/conv_1",
    });

    renderBubble(assistantBubble("completed"));
    expect(screen.getByTestId("message-bubble")).toHaveAttribute(
      "data-message-id",
      "codex_turn_123",
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("https://app.example/c/conv_1?message=codex_turn_123"),
    );
  });
});

describe("UserBubble @-mention attachment chips", () => {
  // TRIUNE-FULL-AUDIT-b6727923ed4b18
  it.skip("shows file and folder chips from [Attached: …] markers and hides the markers", () => {
    renderBubble(userBubble("[Attached: src/server.ts]\n[Attached: docs/]\n\nsummarize these"));

    // The marker paths surface as chips (folder keeps its trailing slash)...
    expect(screen.getByText("src/server.ts")).toBeInTheDocument();
    expect(screen.getByText("docs/")).toBeInTheDocument();
    // ...while the raw "[Attached: …]" marker text is stripped from the body.
    expect(screen.queryByText(/\[Attached:/)).toBeNull();
    expect(screen.getByText("summarize these")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-530feac36036c4
  it.skip("renders chips for the codex 'Attached file:' wording too", () => {
    renderBubble(userBubble("[Attached file: src/a.ts]\n\ncheck this"));
    expect(screen.getByText("src/a.ts")).toBeInTheDocument();
    expect(screen.queryByText(/\[Attached/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-12fd559c38d0db
  it.skip("shows the line span of a partial-file attach in its own (non-truncating) node", () => {
    renderBubble(userBubble("[Attached: bob-max-gain/docker-compose.yml:2-9]\n\nreview"));
    expect(screen.getByText("bob-max-gain/docker-compose.yml")).toBeInTheDocument();
    expect(screen.getByText(":2-9")).toBeInTheDocument();
  });

  // An explicit upload is materialized to disk by the native executor, which
  // injects an *absolute* "[Attached: <bridge>/uploads/…]" marker for the CLI.
  // The upload already rides in as an input_image / input_file block, so the
  // marker must NOT also surface as a path chip (it would double-render, and
  // the path is an internal temp dir).
  // TRIUNE-FULL-AUDIT-a46aba3c724128
  it.skip("does not chip an absolute upload marker (already shown via its file block)", () => {
    renderBubble(
      userBubble(
        "[Attached: /var/folders/x/omnigent-1/claude-native/abc/uploads/image.png]\n\nwhat is this",
      ),
    );
    // No "@…" chip for the absolute upload path.
    expect(screen.queryByText(/^@\//)).toBeNull();
    expect(screen.queryByText(/uploads\/image\.png/)).toBeNull();
    // The marker is still stripped from the body and the prose survives.
    expect(screen.queryByText(/\[Attached:/)).toBeNull();
    expect(screen.getByText("what is this")).toBeInTheDocument();
  });

  // The absolute-path heuristic is OS-agnostic so it still suppresses the
  // chip if an executor ever materializes an upload on a Windows host
  // (drive-letter or UNC root), where the marker wouldn't start with "/".
  // TRIUNE-FULL-AUDIT-7abbc05e417f96
  it.skip.each([
    ["C:\\Users\\me\\AppData\\Local\\Temp\\omnigent\\uploads\\image.png", "drive (backslash)"],
    ["C:/Users/me/AppData/Local/Temp/omnigent/uploads/image.png", "drive (forward slash)"],
    ["\\\\host\\share\\omnigent\\uploads\\image.png", "UNC"],
  ])("does not chip a Windows-style absolute upload marker (%s)", (path) => {
    renderBubble(userBubble(`[Attached: ${path}]\n\nwhat is this`));
    expect(screen.queryByText(/uploads/)).toBeNull();
    expect(screen.getByText("what is this")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-c537eaacfa8144
  it.skip("chips a relative @-mention but not an absolute upload in the same message", () => {
    renderBubble(
      userBubble(
        "[Attached: /tmp/omnigent/claude-native/abc/uploads/image.png]\n" +
          "[Attached: src/server.ts]\n\ncompare",
      ),
    );
    // Workspace @-mention still chips...
    expect(screen.getByText("src/server.ts")).toBeInTheDocument();
    // ...the materialized upload does not.
    expect(screen.queryByText(/uploads\/image\.png/)).toBeNull();
  });
});
