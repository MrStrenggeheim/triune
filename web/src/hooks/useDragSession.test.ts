import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useDragSession } from "./useDragSession";

it("hands off the destination and ignores late feedback from the previous owner", () => {
  const first = renderHook(() => useDragSession<string>());
  const next = renderHook(() => useDragSession<string>());
  act(() => {
    first.result.current.begin();
    first.result.current.preview("root");
    next.result.current.begin();
    next.result.current.preview("pane");
    first.result.current.preview("stale folder");
    first.result.current.clear();
  });
  expect(first.result.current.active).toBe(false);
  expect(next.result.current.destination).toBe("pane");
  act(() => next.result.current.preview(null));
  expect(next.result.current.active).toBe(true);
  expect(next.result.current.destination).toBeNull();
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(next.result.current.active).toBe(false);
});

it("can cancel before the first active render", () => {
  const session = renderHook(() => useDragSession<string>());
  act(() => {
    session.result.current.begin();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    session.result.current.preview("late");
    expect(session.result.current.owns()).toBe(false);
  });
  expect(session.result.current.destination).toBeNull();
  expect(session.result.current.active).toBe(false);
});

it("keeps ownership when a menu loses focus and clears it when the window loses focus", () => {
  const session = renderHook(() => useDragSession<string>());
  const control = document.body.appendChild(document.createElement("button"));
  try {
    act(() => {
      session.result.current.begin();
      control.dispatchEvent(new FocusEvent("blur"));
    });
    expect(session.result.current.owns()).toBe(true);
    act(() => {
      window.dispatchEvent(new FocusEvent("blur"));
    });
    expect(session.result.current.owns()).toBe(false);
  } finally {
    control.remove();
  }
});
