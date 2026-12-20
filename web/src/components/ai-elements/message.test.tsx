// Modified for Triune.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setEmbedRoot } from "@/lib/host";
import { MermaidPreview } from "@/shell/MermaidPreview";
import { Reasoning, ReasoningContent } from "./reasoning";
import { Message, MessageAction, MessageActions, MessageContent, MessageResponse } from "./message";

const clipboardDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
const execCommandDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "execCommand");

afterEach(() => {
  setEmbedRoot(null);
  vi.unstubAllGlobals();
  cleanup();
  vi.restoreAllMocks();
  if (clipboardDescriptor) {
    Object.defineProperty(Navigator.prototype, "clipboard", clipboardDescriptor);
  } else {
    delete (Navigator.prototype as { clipboard?: unknown }).clipboard;
  }

  if (execCommandDescriptor) {
    Object.defineProperty(Document.prototype, "execCommand", execCommandDescriptor);
  } else {
    delete (Document.prototype as { execCommand?: unknown }).execCommand;
  }
});

describe("MessageContent", () => {
  // TRIUNE-FULL-AUDIT-565929d9b161d6
  it.skip("uses the settings-driven interface text token", () => {
    render(<MessageContent>Message text</MessageContent>);

    const content = screen.getByText("Message text");
    expect(content).toHaveClass("text-ui", "group-[.is-user]:px-3", "group-[.is-user]:py-2");
    expect(content).not.toHaveClass("text-[0.8125rem]", "leading-[1.125rem]");
    expect(content).not.toHaveClass("group-[.is-user]:px-4", "group-[.is-user]:py-3");
  });
});

describe("Message", () => {
  // TRIUNE-FULL-AUDIT-32c7fa714a35ea
  it.skip("keeps the message shrinkable", () => {
    render(<Message data-testid="message" from="assistant" />);

    expect(screen.getByTestId("message")).toHaveClass("min-w-0");
  });

  // TRIUNE-FULL-AUDIT-76f0ef1cc0ab47
  it.skip("keeps a caller's width override alongside min-w-0", () => {
    render(<Message className="max-w-3xl" data-testid="message" from="assistant" />);

    const message = screen.getByTestId("message");
    expect(message).toHaveClass("min-w-0", "max-w-3xl");
  });
});

describe("MessageAction", () => {
  // TRIUNE-FULL-AUDIT-008e04b80a3f21
  it.skip("uses muted color by default and foreground color on hover", () => {
    render(
      <MessageAction label="Copy">
        <svg aria-hidden />
      </MessageAction>,
    );

    expect(screen.getByRole("button", { name: "Copy" })).toHaveClass(
      "text-muted-foreground",
      "hover:text-foreground",
    );
  });
});

describe("MessageActions", () => {
  // TRIUNE-FULL-AUDIT-f526cc18c91836
  it.skip("uses 12px spacing between actions", () => {
    render(<MessageActions data-testid="message-actions">Actions</MessageActions>);

    expect(screen.getByTestId("message-actions")).toHaveClass("gap-3");
  });
});

// Streamdown renders a diagram only once an IntersectionObserver reports it
// visible; report every observed element visible so diagrams render in jsdom.
class VisibleIntersectionObserver {
  private readonly callback: IntersectionObserverCallback;
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element) {
    this.callback(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

describe("MessageResponse", () => {
  // TRIUNE-FULL-AUDIT-bf35f891662169
  it.skip("blocks external image markdown and renders a placeholder", async () => {
    render(<MessageResponse>{"![leak](https://attacker.example/pixel.png)"}</MessageResponse>);

    expect(document.querySelector('img[src^="https://attacker.example"]')).toBeNull();
    expect(await screen.findByText("[Image blocked: leak]")).toBeTruthy();
  });

  describe("allowGitHubAttachmentImages", () => {
    const asset = "https://github.com/user-attachments/assets/381e47c8-e3f1-4c3e-9b3d-aac5cfb3557b";

    // TRIUNE-FULL-AUDIT-aeaad8d52d96c4
    it.skip("shows GitHub attachment images without a referrer", async () => {
      render(<MessageResponse allowGitHubAttachmentImages>{`![shot](${asset})`}</MessageResponse>);

      const image = await screen.findByRole("img", { name: "shot" });
      expect(image).toHaveAttribute("src", asset);
      expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
    });

    // TRIUNE-FULL-AUDIT-6cc5e5681dab1a
    it.skip.each([
      ["another host", "https://attacker.example/pixel.png?q=secret"],
      ["a path escaping the assets", "https://github.com/user-attachments/assets/../../x/y.png"],
      ["a query string", `${asset}?q=secret`],
      ["another GitHub path", "https://github.com/attacker/repo/raw/main/pixel.png"],
      ["plain http", asset.replace("https:", "http:")],
      ["a fragment", `${asset}#x`],
      ["a trailing slash", `${asset}/`],
      ["a lookalike host", asset.replace("github.com", "github.com.evil.example")],
      ["userinfo", asset.replace("https://", "https://github.com@evil.example/")],
      ["an id that isn't a UUID", "https://github.com/user-attachments/assets/deadbeef"],
    ])("still blocks %s", async (_case, url) => {
      render(<MessageResponse allowGitHubAttachmentImages>{`![leak](${url})`}</MessageResponse>);

      expect(await screen.findByText("[Image blocked: leak]")).toBeTruthy();
      expect(document.querySelector("img")).toBeNull();
    });

    // TRIUNE-FULL-AUDIT-e4fd4b5baf50cf
    it.skip("drops every other attribute a raw-HTML GitHub image carries", async () => {
      render(
        <MessageResponse allowGitHubAttachmentImages>
          {`<img src="${asset}" alt="shot" srcset="https://evil.example/x.png 1x">`}
        </MessageResponse>,
      );

      const image = await screen.findByRole("img", { name: "shot" });
      expect(image).toHaveAttribute("src", asset);
      expect(image).not.toHaveAttribute("srcset");
    });

    it("doesn't treat a raw parked-image tag as a GitHub image", async () => {
      render(
        <MessageResponse allowGitHubAttachmentImages>
          {
            'before <omnigent-github-image src="https://evil.example/x.png"></omnigent-github-image>'
          }
        </MessageResponse>,
      );

      await screen.findByText(/before/);
      expect(document.querySelector("img")).toBeNull();
    });

    // TRIUNE-FULL-AUDIT-a85fa4d07cab61
    it.skip("leaves GitHub attachment images blocked without the option", async () => {
      render(<MessageResponse>{`![shot](${asset})`}</MessageResponse>);

      expect(await screen.findByText("[Image blocked: shot]")).toBeTruthy();
    });

    // TRIUNE-FULL-AUDIT-785855d61dddbc
    it.skip("leaves links as the default renderer treats them", async () => {
      render(
        <MessageResponse allowGitHubAttachmentImages>
          {"[docs](docs/x.md) [root](/README.md)"}
        </MessageResponse>,
      );

      expect(await screen.findByText(/\[blocked\]/)).toHaveTextContent("docs [blocked]");
      expect(screen.getByRole("link", { name: "root" })).toHaveAttribute("href", "/README.md");
    });
  });

  // TRIUNE-FULL-AUDIT-2aa89dcbd1e542
  it.skip("re-renders when rendering props change even if the text is unchanged", async () => {
    const { container, rerender } = render(
      <MessageResponse className="math-config-a">same text</MessageResponse>,
    );

    expect(container.firstElementChild).toHaveClass("math-config-a");

    rerender(<MessageResponse className="math-config-b">same text</MessageResponse>);

    await waitFor(() => {
      expect(container.firstElementChild).toHaveClass("math-config-b");
    });
  });

  // TRIUNE-FULL-AUDIT-054f770a44bf6d
  it.skip("explains an invalid mermaid fence instead of dumping the parser error", async () => {
    vi.stubGlobal("IntersectionObserver", VisibleIntersectionObserver);
    render(
      <MessageResponse>
        {
          "```mermaid\nsequenceDiagram\n    A->>B: hi\n    Note over A,B: once; twice\n    A=>B: again\n```"
        }
      </MessageResponse>,
    );

    const card = await screen.findByTestId("mermaid-error", {}, { timeout: 10_000 });
    expect(card.textContent).toContain("Mermaid couldn't parse line 3");
    expect(card.querySelector("code")?.textContent).toBe("Note over A,B: once; twice");
    expect(card.textContent).toContain("#59;");
  }, 15_000);

  // TRIUNE-FULL-AUDIT-cc46f78ed1b680
  it.skip("gives prose a break opportunity for an unbroken run (OMNI-2900)", () => {
    const { container } = render(<MessageResponse>same text</MessageResponse>);

    expect(container.firstElementChild).toHaveClass("wrap-anywhere");
  });

  // TRIUNE-FULL-AUDIT-6570d42eae8098
  it.skip("keeps wrap-anywhere alongside a caller-supplied className", () => {
    const { container } = render(
      <MessageResponse className="math-config-a">same text</MessageResponse>,
    );

    expect(container.firstElementChild).toHaveClass("wrap-anywhere", "math-config-a");
  });
});

describe("Fenced source actions", () => {
  const body = "sequenceDiagram\n  %% Keep `ticks` & spaces\n  A->>B: once; twice  ";
  const markdown = "```mermaid\n" + body + "\n```";
  const plain = '  <span title="raw">&amp;</span>  \n\n';

  it.each([
    ["chat", <MessageResponse>{markdown}</MessageResponse>, body + "\n", "diagram.mmd"],
    [
      "reasoning",
      <Reasoning open>
        <ReasoningContent>{markdown}</ReasoningContent>
      </Reasoning>,
      body + "\n",
      "diagram.mmd",
    ],
    ["file preview", <MermaidPreview source={body + "\n\n"} />, body + "\n\n", "diagram.mmd"],
    ["editor", <MermaidPreview source={body} />, body, "diagram.mmd"],
    [
      "CRLF chat",
      <MessageResponse>{markdown.replaceAll("\n", "\r\n")}</MessageResponse>,
      body.replaceAll("\n", "\r\n") + "\r\n",
      "diagram.mmd",
    ],
    ["plaintext", <MessageResponse>{"```\n" + plain + "```"}</MessageResponse>, plain, "file.txt"],
    [
      "mixed endings",
      <MessageResponse>{"Intro\n\n~~~text\r\nA\r\nB\nC\r\n~~~\n\nEnd"}</MessageResponse>,
      "A\r\nB\nC\r\n",
      "file.txt",
    ],
    ["HTML", <MessageResponse>{"```html\n" + plain + "```"}</MessageResponse>, plain, "file.html"],
  ] as const)("preserves %s copy and download", async (_, content, source, filename) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(Navigator.prototype, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const createObjectURL = vi.fn((_blob: Blob) => "blob:source");
    vi.stubGlobal(
      "URL",
      Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }),
    );
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download);
    });

    render(content);
    const copy = await screen.findByRole("button", { name: "Copy Code" });
    await act(async () => {
      fireEvent.click(copy);
    });
    if (filename === "diagram.mmd") {
      fireEvent.click(screen.getByRole("button", { name: "Download diagram" }));
      fireEvent.click(screen.getByRole("button", { name: "MMD" }));
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Download file" }));
    }

    expect(downloads).toEqual([filename]);
    expect(await createObjectURL.mock.calls[0][0].text()).toBe(source);
    expect(writeText).toHaveBeenCalledWith(source);
  });
});

describe.each([true, false])("Mermaid fullscreen (embedded=%s)", (embedded) => {
  const source = "flowchart LR\n  Alpha --> Beta";
  const markdown = `\`\`\`mermaid\n${source}\n\`\`\``;

  // TRIUNE-FULL-AUDIT-1ea412db51f310
  it.skip.each([
    ["chat", () => <MessageResponse>{markdown}</MessageResponse>],
    ["preview/editor", () => <MermaidPreview source={source} />],
    [
      "reasoning",
      () => (
        <Reasoning open>
          <ReasoningContent>{markdown}</ReasoningContent>
        </Reasoning>
      ),
    ],
  ])(
    "opens and dismisses the diagram from %s",
    async (_surface, content) => {
      vi.stubGlobal("IntersectionObserver", VisibleIntersectionObserver);
      // jsdom has no SVG layout; keep the real Mermaid renderer and supply its measurements.
      const originalGetBBox = Object.getOwnPropertyDescriptor(SVGElement.prototype, "getBBox");
      const originalGetScreenCTM = Object.getOwnPropertyDescriptor(
        SVGElement.prototype,
        "getScreenCTM",
      );
      const identity = { inverse: () => identity };
      Object.defineProperty(SVGElement.prototype, "getScreenCTM", {
        configurable: true,
        value: () => identity,
      });
      vi.stubGlobal(
        "DOMPoint",
        class {
          x: number;
          y: number;
          constructor(x: number, y: number) {
            this.x = x;
            this.y = y;
          }
          matrixTransform() {
            return this;
          }
        },
      );
      Object.defineProperty(SVGElement.prototype, "getBBox", {
        configurable: true,
        value: () => ({ x: 0, y: 0, width: 100, height: 40 }),
      });
      const root = document.createElement("div");
      root.className = "omnigent-app";
      document.body.appendChild(root);
      setEmbedRoot(embedded ? root : null);
      try {
        const { container } = render(content(), { container: root });
        await waitFor(
          () => {
            expect(container.querySelector('svg[id^="mermaid-"]')).not.toBeNull();
          },
          { timeout: 10_000 },
        );
        const svg = container.querySelector('svg[id^="mermaid-"]')!;
        expect(svg.textContent).toContain("Alpha");
        const preview = container.querySelector<HTMLElement>(".chat-mermaid")!;
        expect(Boolean(preview.style.maxHeight)).toBe(_surface !== "preview/editor");
        const scroller = within(preview).getByRole("region", { name: "Diagram preview" });
        expect(scroller).toHaveAttribute("tabindex", "0");
        scroller.scrollTop = 35;
        expect(screen.getAllByRole("button", { name: "View fullscreen" })).toHaveLength(1);
        fireEvent.click(screen.getByRole("button", { name: "View fullscreen" }));
        const exit = screen.getByRole("button", { name: "Exit fullscreen" });
        const overlay = exit.parentElement!;
        expect(overlay.parentElement).toBe(embedded ? root : document.body);
        expect(overlay.querySelector('svg[id^="mermaid-"]')?.outerHTML).toBe(svg.outerHTML);
        expect(overlay.closest(".chat-mermaid")).toBeNull();
        fireEvent.click(exit);
        expect(scroller.scrollTop).toBe(35);
        expect(preview.querySelector('svg[id^="mermaid-"]')).toBe(svg);
        expect(screen.queryByRole("button", { name: "Exit fullscreen" })).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "View fullscreen" }));
        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByRole("button", { name: "Exit fullscreen" })).toBeNull();
      } finally {
        cleanup();
        root.remove();
        if (originalGetBBox)
          Object.defineProperty(SVGElement.prototype, "getBBox", originalGetBBox);
        else delete (SVGElement.prototype as { getBBox?: unknown }).getBBox;
        if (originalGetScreenCTM)
          Object.defineProperty(SVGElement.prototype, "getScreenCTM", originalGetScreenCTM);
        else delete (SVGElement.prototype as { getScreenCTM?: unknown }).getScreenCTM;
      }
    },
    15_000,
  );
});

// TRIUNE-FULL-AUDIT-912f115250c085
it.skip("preserves ordinary code fences in reasoning", () => {
  const { container } = render(
    <Reasoning open>
      <ReasoningContent>{"```text\nplain code\n```"}</ReasoningContent>
    </Reasoning>,
  );
  expect(container.querySelector('[data-streamdown="code-block"]')).toHaveTextContent("plain code");
  expect(screen.queryByRole("button", { name: "View fullscreen" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Toggle word wrap" })).toBeNull();
});

describe("MessageResponse table fullscreen", () => {
  // TRIUNE-FULL-AUDIT-e2ffa57d24c28f
  it.skip.each(["static", "streaming"] as const)(
    "renders bold punctuation in %s tables and after finalization",
    (mode) => {
      const markdown =
        "| Punctuation | Meaning |\n| --- | --- |\n| **,** | comma |\n| **:** | colon |";
      const view = render(<MessageResponse mode={mode}>{markdown}</MessageResponse>);
      expect(screen.getByRole("table")).toHaveTextContent(",");
      expect(screen.getByRole("table")).not.toHaveTextContent("**");
      expect(
        view.container.querySelectorAll('[data-streamdown="strong"], strong').length,
      ).toBeGreaterThanOrEqual(2);
      view.rerender(<MessageResponse mode="static">{markdown}</MessageResponse>);
      expect(screen.getByRole("table")).not.toHaveTextContent("**");
    },
  );
  const tableMarkdown = "| Name | Value |\n| --- | --- |\n| Alpha | One |";

  // TRIUNE-FULL-AUDIT-277cac0ca09a1a
  it.skip("opens inside the embed root and closes from the fullscreen control", async () => {
    const embedRoot = document.createElement("div");
    document.body.appendChild(embedRoot);
    setEmbedRoot(embedRoot);
    render(<MessageResponse>{tableMarkdown}</MessageResponse>);

    fireEvent.click(await screen.findByRole("button", { name: "View fullscreen" }));

    const dialog = within(embedRoot).getByRole("dialog", { name: "View fullscreen" });
    expect(within(dialog).getByRole("cell", { name: "Alpha" })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Exit fullscreen" }));
    expect(within(embedRoot).queryByRole("dialog", { name: "View fullscreen" })).toBeNull();
    embedRoot.remove();
  });

  // TRIUNE-FULL-AUDIT-24732490253bed
  it.skip("closes the fullscreen table with Escape", async () => {
    render(<MessageResponse>{tableMarkdown}</MessageResponse>);
    fireEvent.click(await screen.findByRole("button", { name: "View fullscreen" }));

    expect(screen.getByRole("dialog", { name: "View fullscreen" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "View fullscreen" })).toBeNull();
  });
});

describe("MessageResponse code-block copy", () => {
  // TRIUNE-FULL-AUDIT-23a1a816f8ddb0
  it.skip("wraps code by default and exposes the wrap state through the toggle", async () => {
    const { container } = render(
      <MessageResponse>{"```ts\nconst value = 'horizontalScrolling';\n```"}</MessageResponse>,
    );

    const toggle = await screen.findByRole("button", { name: "Toggle word wrap" });
    const block = container.querySelector(".chat-code-block");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(block).toHaveClass("chat-code-wrap");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(block).not.toHaveClass("chat-code-wrap");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(block).toHaveClass("chat-code-wrap");
  });

  // TRIUNE-FULL-AUDIT-f57a8707ab06e2
  it.skip("copies the exact fenced code text through the fallback path", async () => {
    const copiedText: string[] = [];
    Object.defineProperty(Navigator.prototype, "clipboard", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(Document.prototype, "execCommand", {
      configurable: true,
      value: vi.fn((command: string) => {
        expect(command).toBe("copy");
        const event = new Event("copy", {
          bubbles: true,
          cancelable: true,
        }) as ClipboardEvent;
        Object.defineProperty(event, "clipboardData", {
          configurable: true,
          value: {
            setData: (type: string, value: string) => {
              expect(type).toBe("text/plain");
              copiedText.push(value);
            },
          },
        });
        document.dispatchEvent(event);
        return true;
      }),
    });

    render(
      <MessageResponse>{"```ts\nconst value = 1;\nconsole.log(value);\n```"}</MessageResponse>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Copy Code" }));

    await waitFor(() => {
      expect(copiedText).toEqual(["const value = 1;\nconsole.log(value);\n"]);
    });
    expect(screen.getByRole("button", { name: "Download file" })).toBeInTheDocument();
  });
});
