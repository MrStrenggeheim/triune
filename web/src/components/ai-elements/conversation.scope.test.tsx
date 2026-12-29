// Modified for Triune.
import { createRef, useContext, useLayoutEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { StickToBottomContext } from "use-stick-to-bottom";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
  ConversationScrollLockContext,
  releaseConversationScrollLock,
  TranscriptConversation,
  type ConversationScrollLock,
} from "./conversation";

afterEach(cleanup);

it("activates once on touch release even when a fling suppresses the click", () => {
  const onLatest = vi.fn();
  render(
    <TranscriptConversation>
      <ConversationContent>Transcript</ConversationContent>
      <ConversationScrollButton hasNewer onClick={onLatest} />
    </TranscriptConversation>,
  );
  const button = screen.getByRole("button", { name: "Jump to latest" });
  const finger = { clientX: 20, clientY: 40 };
  fireEvent.touchStart(button, { touches: [finger] });
  fireEvent.touchEnd(button, { changedTouches: [{ ...finger, clientY: 100 }] });
  expect(onLatest).not.toHaveBeenCalled();
  fireEvent.touchStart(button, { touches: [finger] });
  expect(fireEvent.touchEnd(button, { changedTouches: [finger] })).toBe(false);
  expect(onLatest).toHaveBeenCalledOnce();
  expect(onLatest).toHaveBeenCalledWith();
  fireEvent.click(button, { detail: 0 });
  expect(onLatest).toHaveBeenCalledTimes(2);
});

// TRIUNE-FULL-AUDIT-7f0be9641ae8c9
it.skip("releases only the transcript being navigated when two conversations are mounted", () => {
  const locks = new Map<string, ConversationScrollLock>();
  function Probe({ id }: { id: string }) {
    const lock = useContext(ConversationScrollLockContext);
    useLayoutEffect(() => {
      if (lock) locks.set(id, lock);
    }, [id, lock]);
    return <p>{id}</p>;
  }
  render(
    <>
      <section data-testid="first">
        <Conversation>
          <ConversationContent>
            <Probe id="first" />
          </ConversationContent>
        </Conversation>
      </section>
      <section data-testid="second">
        <Conversation>
          <ConversationContent>
            <Probe id="second" />
          </ConversationContent>
        </Conversation>
      </section>
    </>,
  );
  const first = vi.spyOn(locks.get("first")!, "stopScroll");
  const second = vi.spyOn(locks.get("second")!, "stopScroll");
  act(() => releaseConversationScrollLock(screen.getByTestId("second")));
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledOnce();
  expect(locks.get("second")!.state.escapedFromLock).toBe(true);
});

// TRIUNE-FULL-AUDIT-666087c84332d0
it.skip("routes transcript wheel input and the bottom button through the same scroll lock", async () => {
  const context = createRef<StickToBottomContext>();
  const { getByTestId } = render(
    <TranscriptConversation contextRef={context}>
      <ConversationContent data-testid="content">Live transcript</ConversationContent>
      <ConversationScrollButton aria-label="Jump to bottom" />
    </TranscriptConversation>,
  );
  const content = getByTestId("content");
  const viewport = content.parentElement!;
  let height = 1000;
  Object.defineProperties(viewport, {
    clientHeight: { value: 400 },
    scrollHeight: { get: () => height },
  });
  act(() => {
    context.current!.scrollToBottom("instant");
  });
  expect(viewport.scrollTop).toBe(600);
  fireEvent.wheel(content, { deltaY: -10 });
  expect(context.current!.state.escapedFromLock).toBe(true);
  await act(async () => {
    height += 100;
    content.append("More output");
  });
  expect(viewport.scrollTop).toBe(600);

  fireEvent.click(screen.getByRole("button", { name: "Jump to bottom" }));
  expect(viewport.scrollTop).toBe(700);
  expect(context.current!.state.isAtBottom).toBe(true);
  await act(async () => {
    height += 100;
    content.append("Later output");
  });
  expect(viewport.scrollTop).toBe(800);
});
