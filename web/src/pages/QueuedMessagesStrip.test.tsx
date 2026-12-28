// Modified for Triune.
// Tests for QueuedMessagesStrip — the presentational strip above the composer
// listing messages queued while the agent is busy. It's a pure prop-driven
// component (no store access), so we exercise it with plain props.

import { cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import type { QueuedMessage } from "@/store/chatStore";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { serializeReplyDraft, type StoredReplyDraft } from "@/lib/replyDraft";
import {
  QueuedMessagesStrip,
  queuedMessageCollisionDetection,
  restrictToQueuedList,
} from "./QueuedMessagesStrip";

const msg = (queueId: string, text: string): QueuedMessage => ({
  queueId,
  text,
  conversationId: "conv_abc",
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("QueuedMessagesStrip", () => {
  it("distinguishes a missing receipt from a refusal and keeps Retry separate from Send now", async () => {
    const onSteer = vi.fn();
    const message = {
      ...msg("held", "Check the invoice"),
      requiresRetry: true,
      deliveryError: "Receipt pending",
    };
    const strip = (awaitingReceipt: boolean) => (
      <TooltipProvider delayDuration={0}>
        <QueuedMessagesStrip
          messages={[{ ...message, awaitingReceipt }, msg("next", "Next message")]}
          onDelete={vi.fn()}
          onSteer={onSteer}
        />
      </TooltipProvider>
    );
    const { rerender } = render(strip(true));
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(/^Pending$/);
    expect(status).not.toHaveClass("text-destructive");
    const retry = screen.getByRole("button", { name: "Retry queued message" });
    const send = screen.getByRole("button", { name: "Send queued message now" });
    expect(retry.querySelector("svg")).toHaveClass("lucide-rotate-cw");
    expect(send.querySelector("svg")).toHaveClass("lucide-arrow-up");
    fireEvent.pointerMove(retry, { pointerType: "mouse" });
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/receipt before resending/i);
    fireEvent.click(retry);
    expect(onSteer).toHaveBeenCalledExactlyOnceWith("held");
    rerender(strip(false));
    expect(screen.getByRole("status")).toHaveTextContent(/^Send failed$/);
    expect(screen.getByRole("status")).toHaveClass("text-destructive");
  });

  it("offers review and removal for stale targets while ordinary failures can retry", () => {
    const onSteer = vi.fn();
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const messages = [
      {
        ...msg("stale", "Private follow-up"),
        files: [new File(["Notes"], "notes.txt")],
        requiresRetry: true,
        requiresTargetReview: true,
      },
      { ...msg("failed", "Transient failure"), requiresRetry: true },
      msg("ready", "Later message"),
    ];
    const strip = (occupied: boolean) => (
      <TooltipProvider>
        <QueuedMessagesStrip
          messages={messages}
          onDelete={onDelete}
          onEdit={occupied ? undefined : onEdit}
          onSteer={onSteer}
        />
      </TooltipProvider>
    );
    const { rerender } = render(strip(true));
    const review = screen.getByRole("button", { name: /Review queued message/ });
    const row = within(review.closest<HTMLElement>("[role=listitem]")!);
    expect(row.getByRole("status")).toHaveTextContent(/review/i);
    expect(row.getByText("notes.txt")).toBeVisible();
    expect(row.queryByRole("button", { name: /Retry|Send/ })).toBeNull();
    expect(review).toBeDisabled();
    rerender(strip(false));
    fireEvent.click(review);
    expect(onEdit).toHaveBeenCalledExactlyOnceWith("stale");
    fireEvent.click(row.getByRole("button", { name: "Remove queued message" }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith("stale");
    expect(onSteer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry queued message" }));
    fireEvent.click(screen.getByRole("button", { name: "Send queued message now" }));
    expect(onSteer.mock.calls).toEqual([["failed"], ["ready"]]);
  });

  it("says why each message is on the shelf", () => {
    render(
      <TooltipProvider>
        <QueuedMessagesStrip
          messages={[msg("next", "First"), msg("later", "Second")]}
          recoveredMessages={[{ ...msg("unread", "Third"), interrupted: true }]}
          onDelete={vi.fn()}
        />
      </TooltipProvider>,
    );
    const status = (text: string) =>
      within(screen.getByText(text).closest<HTMLElement>("[role=listitem]")!)
        .queryAllByRole("status")
        .map((label) => label.textContent);
    // One message leaves per turn, so only the first can promise the end of this one.
    expect(["First", "Second", "Third"].map(status)).toEqual([
      ["After this turn"],
      [],
      ["Not read"],
    ]);
  });

  it("keeps held follow-ups separate from identical ordinary messages", async () => {
    const onDelete = vi.fn();
    const onSteer = vi.fn();
    render(
      <TooltipProvider>
        <QueuedMessagesStrip
          messages={[msg("ordinary", "same text")]}
          recoveredMessages={[
            { ...msg("held", "same text"), interrupted: true, requiresRetry: true },
          ]}
          onDelete={onDelete}
          onEdit={vi.fn()}
          onReorder={vi.fn()}
          onSteer={onSteer}
        />
      </TooltipProvider>,
    );
    expect(screen.getAllByRole("button", { name: "Reorder queued message" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Send queued message now" }));
    expect(onSteer).toHaveBeenCalledExactlyOnceWith("ordinary");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Unread message actions" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Discard follow-up" }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith("held");
    expect(onSteer).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-46b1b67000abf1
  it.skip("previews only the first quote line and preserves inline source and reply links", async () => {
    const replyDraft: StoredReplyDraft = {
      version: 1,
      quotes: [
        {
          before: "",
          text: "First quote line\nFull quote remains in the draft",
          source: { title: "Source chat", conversationId: "source", itemId: "quoted" },
        },
      ],
      text: "See [Notes](</c/notes>) first.",
    };
    const text = serializeReplyDraft(replyDraft);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <QueuedMessagesStrip
          messages={[{ ...msg("q_1", text), replyDraft }]}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const band = screen.getByRole("link", { name: "Source chat" }).closest("[data-quote-band]");
    expect(band).toHaveTextContent("First quote line…");
    expect(band?.closest("[title]")).toHaveAttribute("title", text);
    expect(screen.queryByText("Full quote remains in the draft")).not.toBeInTheDocument();
    expect(
      (await screen.findByRole("link", { name: "Notes" })).closest("[data-inline-reference-pill]"),
    ).toBeTruthy();
  });
  // TRIUNE-FULL-AUDIT-aad212443a751f
  it.skip("does not retain another conversation's queued text during shelf exit", () => {
    const view = render(
      <QueuedMessagesStrip
        conversationId="conv_abc"
        messages={[msg("q_1", "private queued draft")]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    view.rerender(
      <QueuedMessagesStrip
        conversationId="conv_other"
        messages={[]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    expect(screen.queryByText("private queued draft")).toBeNull();
    expect(view.container).toBeEmptyDOMElement();
  });
  // TRIUNE-FULL-AUDIT-7adaea804f38b9
  it.skip.each([
    ["attachment only, named", "", "Screenshot 2026-09-18 at 11.49.24 AM.png"],
    ["attachment only, unnamed", "", ""],
    ["short text, named", "Hey", "Screenshot 2026-09-18 at 11.49.24 AM.png"],
    ["short text, unnamed", "Hey", ""],
    [
      "long text, named",
      "Compare these screenshots. ".repeat(30).trim(),
      "Screenshot 2026-09-18 at 11.49.24 AM.png",
    ],
    ["long text, unnamed", "Compare these screenshots. ".repeat(30).trim(), ""],
  ])("owns the queued attachment row contract: %s", (_case, text, filename) => {
    const filenames = [filename, "after.png", "notes.txt"];
    const expectedNames = [filename || "image.png", "after.png", "notes.txt"];
    render(
      <QueuedMessagesStrip
        messages={[
          {
            ...msg("q_1", text),
            files: filenames.map(
              (name, index) => new File([], name, { type: index < 2 ? "image/png" : "text/plain" }),
            ),
          },
        ]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
      />,
    );

    const chip = screen.getByTestId("queued-message-attachments");
    expect(chip).toHaveAttribute("title", expectedNames.join("\n"));
    expect(screen.getByText(expectedNames[0]!)).toHaveClass("min-w-0", "truncate");
    expect(screen.getByText("+2")).toBeInTheDocument();
    if (text) {
      const preview = screen.getByText(text);
      expect(preview).toHaveClass("min-w-0", "flex-1", "truncate");
      expect(preview).toHaveAttribute("title", text);
      expect(preview.parentElement).toBe(chip.parentElement);
      expect(chip).toHaveClass(
        "max-w-[min(14rem,calc(100%-1.5rem))]",
        "max-sm:max-w-[min(14rem,calc(100%-1.25rem))]",
      );
    } else {
      expect(chip.parentElement?.children).toHaveLength(1);
    }
    expect(chip.parentElement).toHaveClass("flex-nowrap");
    expect(chip.parentElement).not.toHaveClass("flex-wrap", "max-md:flex-col");
    expect(chip.querySelector("svg")).not.toHaveClass("max-sm:hidden");
  });

  // TRIUNE-FULL-AUDIT-1883db60b57df0
  it.skip("renders nothing when the queue is empty", () => {
    const { container } = render(
      <QueuedMessagesStrip messages={[]} onDelete={vi.fn()} onEdit={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-77086492e8c0b8
  it.skip("renders one row per queued message, in order", () => {
    render(
      <QueuedMessagesStrip
        messages={[msg("q_1", "first"), msg("q_2", "second")]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    expect(screen.getByText("first")).toBeInTheDocument();
    expect(screen.getByText("second")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Queued messages" })).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  // TRIUNE-FULL-AUDIT-c82eb420a7b79e
  it.skip("truncates multiline and unbroken previews while retaining the exact editable text", () => {
    const text = `First line\n${"unbroken".repeat(100)}`;
    render(
      <QueuedMessagesStrip messages={[msg("q_1", text)]} onDelete={vi.fn()} onEdit={vi.fn()} />,
    );
    const preview = screen.getByTitle(text, { normalizer: (value) => value });
    expect(preview).toHaveAttribute("title", text);
    expect(preview.textContent).toBe(text);
    expect(preview).toHaveClass("truncate");
    expect(preview).not.toHaveClass("whitespace-pre-wrap");
  });

  // TRIUNE-FULL-AUDIT-2be58e2fd8722d
  it.skip.each([
    ["screenshot.png", "image/png"],
    ["report.pdf", "application/pdf"],
    ["notes.txt", "text/plain"],
  ])("shows the filename for an attachment-only message: %s", (name, type) => {
    render(
      <QueuedMessagesStrip
        messages={[{ ...msg("q_1", ""), files: [new File([], name, { type })] }]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    expect(screen.getByText(name)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-8cbdb74cf00933
  it.skip.each(["", "Look at these"])(
    "shows one filename and an overflow count with all filenames on hover (text: %j)",
    (text) => {
      const filenames = ["Screenshot before the layout change.png", "after.png", "notes.txt"];
      render(
        <QueuedMessagesStrip
          messages={[{ ...msg("q_1", text), files: filenames.map((name) => new File([], name)) }]}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
        />,
      );
      const chip = screen.getByTestId("queued-message-attachments");
      expect(screen.getByText(filenames[0]!)).toHaveClass("truncate");
      expect(screen.getByText("+2")).toHaveAttribute("aria-hidden", "true");
      expect(chip).toHaveAttribute("title", filenames.join("\n"));
      expect(chip.querySelector(".sr-only")).toHaveTextContent("after.png, notes.txt");
    },
  );

  // TRIUNE-FULL-AUDIT-fe8faf48d64e63
  it.skip("shows filenames when the message text is only whitespace", () => {
    render(
      <QueuedMessagesStrip
        messages={[{ ...msg("q_1", " \n\t "), files: [new File([], "screenshot.png")] }]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    expect(screen.getByText("screenshot.png")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-46b8a1f68ea32a
  it.skip.each(["", "Look at this"])(
    "uses the composer/upload filename for an unnamed attachment (text: %j)",
    (text) => {
      render(
        <QueuedMessagesStrip
          messages={[{ ...msg("q_1", text), files: [new File([], "")] }]}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
        />,
      );
      expect(screen.getByText("image.png")).toBeInTheDocument();
      expect(screen.getByTestId("queued-message-attachments")).toHaveAttribute(
        "title",
        "image.png",
      );
    },
  );

  // TRIUNE-FULL-AUDIT-a3117216eae64a
  it.skip.each([
    ["short", "Look at this"],
    ["long", "Explain the layout in this screenshot. ".repeat(30).trim()],
  ])("truncates %s text beside the attachment preview", (_length, text) => {
    render(
      <QueuedMessagesStrip
        messages={[{ ...msg("q_1", text), files: [new File([], "screenshot.png")] }]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    const textPreview = screen.getByText(text);
    const attachmentPreview = screen.getByText("screenshot.png");
    expect(textPreview).toHaveClass("truncate");
    expect(textPreview).not.toHaveClass("whitespace-pre-wrap");
    expect(textPreview).toHaveAttribute("title", text);
    expect(attachmentPreview).toHaveClass("truncate");
    const chip = screen.getByTestId("queued-message-attachments");
    expect(chip).toHaveAttribute("title", "screenshot.png");
    expect(chip).toHaveClass("shrink-0");
    expect(chip.parentElement).toBe(textPreview.parentElement);
  });

  // TRIUNE-FULL-AUDIT-12574f720f9d9a
  it.skip("does not render an attachment chip for a text-only message", () => {
    render(
      <QueuedMessagesStrip
        messages={[{ ...msg("q_1", "Just text"), files: [] }]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    expect(screen.getByText("Just text")).toBeInTheDocument();
    expect(screen.queryByTestId("queued-message-attachments")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-b3591c63663d81
  it.skip("keeps the filename visible when text is added to an attachment-only queue entry", () => {
    const file = new File([], "screenshot.png", { type: "image/png" });
    const props = { onDelete: vi.fn(), onEdit: vi.fn() };
    const { rerender } = render(
      <QueuedMessagesStrip {...props} messages={[{ ...msg("q_1", ""), files: [file] }]} />,
    );
    expect(screen.getByText(file.name)).toBeInTheDocument();
    rerender(
      <QueuedMessagesStrip {...props} messages={[{ ...msg("q_1", "Hey"), files: [file] }]} />,
    );
    expect(screen.getByText("Hey")).toBeInTheDocument();
    expect(screen.getByText(file.name)).toBeInTheDocument();
    expect(screen.queryByText("+0")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-ae4cd61887baae
  it.skip("calls onDelete with the row's queueId when its remove button is clicked", () => {
    const onDelete = vi.fn();
    render(
      <QueuedMessagesStrip
        messages={[msg("q_1", "first"), msg("q_2", "second")]}
        onDelete={onDelete}
        onEdit={vi.fn()}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: "Remove queued message" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledWith("q_2");
  });

  // TRIUNE-FULL-AUDIT-446434399e95f4
  it.skip("calls onEdit with the row's queueId when its edit button is clicked", () => {
    const onEdit = vi.fn();
    render(
      <QueuedMessagesStrip
        messages={[msg("q_1", "first"), msg("q_2", "second")]}
        onDelete={vi.fn()}
        onEdit={onEdit}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: "Edit queued message" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledWith("q_1");
  });

  // TRIUNE-FULL-AUDIT-5b8fed368a60be
  it.skip("shows no steer button when onSteer is omitted", () => {
    render(
      <QueuedMessagesStrip messages={[msg("q_1", "first")]} onDelete={vi.fn()} onEdit={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: "Send queued message now" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-4b5d8e5b1855f8
  it.skip("calls onSteer with the row's queueId when its steer button is clicked", () => {
    const onSteer = vi.fn();
    render(
      <TooltipProvider>
        <QueuedMessagesStrip
          messages={[msg("q_1", "first"), msg("q_2", "second")]}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onSteer={onSteer}
        />
      </TooltipProvider>,
    );
    const buttons = screen.getAllByRole("button", { name: "Send queued message now" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    expect(onSteer).toHaveBeenCalledTimes(1);
    expect(onSteer).toHaveBeenCalledWith("q_2");
  });

  // TRIUNE-FULL-AUDIT-c4f8efe1d14c0a
  it.skip("marks failed messages and offers an explicit retry", () => {
    const onSteer = vi.fn();
    render(
      <TooltipProvider>
        <QueuedMessagesStrip
          messages={[{ ...msg("q_failed", "Keep this message"), requiresRetry: true }]}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onSteer={onSteer}
        />
      </TooltipProvider>,
    );
    expect(screen.getByText("Send failed")).toBeInTheDocument();
    expect(screen.getByText("Keep this message")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry queued message" }));
    expect(onSteer).toHaveBeenCalledWith("q_failed");
  });

  // TRIUNE-FULL-AUDIT-181cf6a56b7acc
  it.skip("gives every row action a density-aware target with a composer-sized icon", () => {
    render(
      <TooltipProvider>
        <QueuedMessagesStrip
          messages={[msg("q_1", "first")]}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onSteer={vi.fn()}
          onReorder={vi.fn()}
        />
      </TooltipProvider>,
    );
    const actionNames = [
      "Reorder queued message",
      "Edit queued message",
      "Send queued message now",
      "Remove queued message",
    ];
    expect(
      screen.getAllByRole("button").map((button) => button.getAttribute("aria-label")),
    ).toEqual(actionNames);
    for (const name of actionNames) {
      const button = screen.getByRole("button", { name });
      // Density changes the target while the glyph still matches the composer.
      expect(button, name).toHaveClass("composer-queue-action");
      expect(button.querySelector("svg"), name).toHaveClass("max-md:size-4");
    }
  });

  // TRIUNE-FULL-AUDIT-f4675c44939c70
  it.skip("shows a drag handle per row only when onReorder is provided", () => {
    const { rerender } = render(
      <QueuedMessagesStrip messages={[msg("q_1", "first")]} onDelete={vi.fn()} onEdit={vi.fn()} />,
    );
    // No reorder handler → no grip (the row shows the clock icon instead).
    expect(screen.queryByRole("button", { name: "Reorder queued message" })).toBeNull();

    rerender(
      <QueuedMessagesStrip
        messages={[msg("q_1", "first"), msg("q_2", "second")]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
        onReorder={vi.fn()}
      />,
    );
    const handles = screen.getAllByRole("button", { name: "Reorder queued message" });
    expect(handles).toHaveLength(2);
    expect(handles[0]).toHaveAttribute("tabindex", "0");
    expect(handles[0]).toHaveAttribute("aria-describedby");
  });

  // TRIUNE-FULL-AUDIT-a5ce649a935534
  it.skip("does not collide pointer drags abandoned outside queued rows", () => {
    const rowRect = {
      x: 0,
      y: 0,
      top: 0,
      right: 300,
      bottom: 24,
      left: 0,
      width: 300,
      height: 24,
    };
    const args = {
      active: { id: "q_1" },
      collisionRect: rowRect,
      droppableContainers: [{ id: "q_2" }],
      droppableRects: new Map([["q_2", rowRect]]),
      pointerCoordinates: { x: 500, y: 500 },
    } as unknown as Parameters<typeof queuedMessageCollisionDetection>[0];

    expect(queuedMessageCollisionDetection(args)).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-bae96acf4cc95c
  it.skip("keeps the dragged row vertical and inside the queued list", () => {
    const box = (top: number, bottom: number) =>
      ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top }) as const;
    const restrict = (y: number) =>
      restrictToQueuedList({
        transform: { x: 30, y, scaleX: 1, scaleY: 1 },
        draggingNodeRect: box(48, 92),
        scrollableAncestorRects: [box(0, 128)],
      } as unknown as Parameters<typeof restrictToQueuedList>[0]);

    expect(restrict(-20)).toMatchObject({ x: 0, y: -20 });
    expect(restrict(-80)).toMatchObject({ x: 0, y: -48 });
    expect(restrict(80)).toMatchObject({ x: 0, y: 36 });
  });

  // TRIUNE-FULL-AUDIT-36ae8eaa006099
  it.skip("calls onReorder after moving a queued message with the keyboard", async () => {
    const onReorder = vi.fn();
    render(
      <QueuedMessagesStrip
        messages={[msg("q_1", "first"), msg("q_2", "second"), msg("q_3", "third")]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
        onReorder={onReorder}
      />,
    );

    const handles = screen.getAllByRole("button", { name: "Reorder queued message" });
    const rows = screen.getAllByRole("listitem");
    const rect = (top: number, width: number) =>
      ({
        x: 0,
        y: top,
        top,
        right: width,
        bottom: top + 24,
        left: 0,
        width,
        height: 24,
        toJSON: () => ({}),
      }) as DOMRect;
    rows.forEach((row, index) =>
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(rect(index * 32, 300)),
    );
    handles.forEach((handle, index) =>
      vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(rect(index * 32, 24)),
    );
    vi.spyOn(screen.getByRole("list"), "getBoundingClientRect").mockReturnValue({
      ...rect(0, 300),
      bottom: 96,
      height: 96,
    });

    const handle = handles[0]!;
    handle.focus();
    fireEvent.keyDown(handle, { key: " ", code: "Space" });
    await waitFor(() => expect(handle).toHaveAttribute("aria-pressed", "true"));
    fireEvent.keyDown(handle, { key: "ArrowDown", code: "ArrowDown" });
    fireEvent.keyDown(handle, { key: " ", code: "Space" });

    await waitFor(() => expect(onReorder).toHaveBeenCalledWith("q_1", "q_3"));
  });

  // TRIUNE-FULL-AUDIT-20bb2743da724c
  it.skip("reorders on a touch long-press drag and keeps WebKit's long-press UI off the rows", async () => {
    const onReorder = vi.fn();
    render(
      <QueuedMessagesStrip
        messages={[msg("q_1", "first"), msg("q_2", "second")]}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
        onReorder={onReorder}
      />,
    );
    const rows = screen.getAllByRole("listitem");
    const handles = screen.getAllByRole("button", { name: "Reorder queued message" });
    for (const row of rows) {
      expect(row).toHaveClass("select-none", "[-webkit-touch-callout:none]");
    }
    const rect = (top: number) =>
      ({
        x: 0,
        y: top,
        top,
        right: 300,
        bottom: top + 44,
        left: 0,
        width: 300,
        height: 44,
        toJSON: () => ({}),
      }) as DOMRect;
    rows.forEach((row, index) =>
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(rect(index * 48)),
    );
    const list = screen.getByRole("list");
    // jsdom doesn't load Tailwind, so give the list its scroll overflow inline.
    list.style.overflowY = "auto";
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({
      ...rect(0),
      bottom: 100,
      height: 100,
    });

    const touch = (y: number) => ({ clientX: 20, clientY: y });
    fireEvent.touchStart(handles[1]!, { touches: [touch(70)] });
    // Hold past the TouchSensor's 250ms delay before moving.
    await waitFor(() => expect(handles[1]).toHaveAttribute("aria-pressed", "true"), {
      timeout: 1000,
    });
    fireEvent.touchMove(handles[1]!, { touches: [touch(40)] });
    fireEvent.touchMove(handles[1]!, { touches: [touch(20)] });
    // The row follows the finger up but stops at the list's top edge (-48px).
    await waitFor(() => expect(rows[1]!.style.transform).toBe("translate3d(0, -48px, 0)"));
    fireEvent.touchEnd(handles[1]!, { changedTouches: [touch(20)] });

    await waitFor(() => expect(onReorder).toHaveBeenCalledWith("q_2", "q_1"));
    expect(rows[1]!.style.transform).toBe("");
  });

  // TRIUNE-FULL-AUDIT-465f0eac53c4f8
  it.skip("caps and scrolls a long backlog instead of growing the composer stack", () => {
    render(
      <QueuedMessagesStrip
        messages={Array.from({ length: 12 }, (_, index) => msg(`q_${index}`, `queued ${index}`))}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    expect(screen.getByRole("list", { name: "Queued messages" })).toHaveClass(
      "max-h-32",
      "overflow-y-auto",
      "overscroll-contain",
    );
  });
});
