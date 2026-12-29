// Modified for Triune.
// The slash-completion menu mechanics shared by the landing and in-session
// composers: when the draft reads as a lone command token, the hook derives
// the open menu's query/matches/highlight and consumes the keys that
// navigate or complete it. Surface differences (mobile Enter, Escape
// clearing) are explicit options, not harmonized defaults.

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useSlashCompletion } from "./useSlashCompletion";

const COMMANDS: Record<string, string> = {
  "/compact": "Compact conversation context",
  "/context": "Show context window usage",
  "/review-pr": "Review a pull request",
  "/cross-review": "Cross-vendor review",
};

type Options = Parameters<typeof useSlashCompletion>[0];

function setup(overrides: Partial<Options> = {}) {
  const onSelect = vi.fn();
  const clearText = vi.fn();
  const props: Options = {
    text: "/",
    commands: COMMANDS,
    skills: { "/review-pr": "Review", "/cross-review": "Cross review" },
    prefix: "/",
    status: null,
    mobile: false,
    mobileEnterCompletes: true,
    escapeClearsOnlyWithContent: false,
    allowOpen: true,
    onSelect,
    clearText,
    ...overrides,
  };
  const view = renderHook((p: Options) => useSlashCompletion(p), { initialProps: props });
  return { view, props, onSelect, clearText };
}

/** A minimal key event shaped like the textarea's React keydown. */
function keyEvent(key: string, { shiftKey = false }: { shiftKey?: boolean } = {}) {
  return { key, shiftKey, preventDefault: vi.fn() };
}

const NO_PREFERENCE = { shouldPreferSendOverCompletion: false };
const PREFER_SEND = { shouldPreferSendOverCompletion: true };

describe("useSlashCompletion open condition", () => {
  // TRIUNE-FULL-AUDIT-0940c322bef514
  it.skip("opens on the lone prefix with every command ranked and the first pre-selected", () => {
    const { view } = setup({ text: "/" });
    expect(view.result.current.open).toBe(true);
    expect(view.result.current.query).toBe("");
    // Built-ins rank ahead of skills; insertion order breaks ties.
    expect(view.result.current.matches).toEqual([
      "/compact",
      "/context",
      "/review-pr",
      "/cross-review",
    ]);
    expect(view.result.current.index).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-899b43086f9ad8
  it.skip("opens on a command token with leading whitespace trimmed", () => {
    const { view } = setup({ text: "  /rev" });
    expect(view.result.current.open).toBe(true);
    expect(view.result.current.query).toBe("rev");
  });

  // TRIUNE-FULL-AUDIT-2c5fd63179d8ee
  it.skip("ranks prefix matches ahead of mid-string matches", () => {
    const { view } = setup({ text: "/rev" });
    expect(view.result.current.matches).toEqual(["/review-pr", "/cross-review"]);
  });

  // TRIUNE-FULL-AUDIT-d6e2e06832c201
  it.skip("stays closed for plain text", () => {
    const { view } = setup({ text: "hello" });
    expect(view.result.current.open).toBe(false);
    expect(view.result.current.query).toBe("");
    expect(view.result.current.matches).toEqual([]);
    expect(view.result.current.index).toBe(-1);
  });

  // TRIUNE-FULL-AUDIT-d96e8cf0ca26c3
  it.skip("stays closed for file paths (a slash after the prefix)", () => {
    const { view } = setup({ text: "/Users/foo" });
    expect(view.result.current.open).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-296c811a9ccecf
  it.skip("closes once the command name is complete (a space starts the arguments)", () => {
    const { view } = setup({ text: "/review-pr 123" });
    expect(view.result.current.open).toBe(false);
    expect(view.result.current.matches).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-49d9c49f6c464f
  it.skip("stays closed while allowOpen is false, ignoring every key", () => {
    const { view, onSelect, clearText } = setup({ text: "/rev", allowOpen: false });
    expect(view.result.current.open).toBe(false);
    expect(view.result.current.query).toBe("");
    expect(view.result.current.matches).toEqual([]);
    for (const key of ["Escape", "Tab", "Enter", "ArrowDown", "ArrowUp"]) {
      expect(view.result.current.handleKey(keyEvent(key), NO_PREFERENCE)).toBe(false);
    }
    expect(onSelect).not.toHaveBeenCalled();
    expect(clearText).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-d113083a91eb51
  it.skip.each(["/", "$"] as const)(
    "opens on the surface prefix even with an empty inventory",
    (prefix) => {
      // Discovery is still in flight: the menu opens on the prefix so the
      // loading state can render, before any command exists.
      const { view } = setup({ text: `${prefix}rev`, commands: {}, prefix, status: "loading" });
      expect(view.result.current.open).toBe(true);
      expect(view.result.current.matches).toEqual([]);
      expect(view.result.current.pendingCompletion).toBe(true);
    },
  );

  // TRIUNE-FULL-AUDIT-f4b03b25558785
  it.skip("opens on both / and a $ surface prefix", () => {
    // A codex-native surface prefixes skills with "$"; both "$" and "/"
    // open the menu there.
    const commands = { "/help": "Show available commands", $review: "Review the change" };
    const dollar = setup({ text: "$rev", commands, prefix: "$" });
    expect(dollar.view.result.current.open).toBe(true);
    expect(dollar.view.result.current.matches).toEqual(["$review"]);
    const slash = setup({ text: "/rev", commands, prefix: "$" });
    expect(slash.view.result.current.open).toBe(true);
    expect(slash.view.result.current.matches).toEqual(["$review"]);
  });

  // TRIUNE-FULL-AUDIT-cdcfbb8ebb855f
  it.skip("does not open on a prefix the surface does not use", () => {
    // A slash-only surface keeps "$" inert.
    const { view } = setup({ text: "$rev" });
    expect(view.result.current.open).toBe(false);
    expect(view.result.current.matches).toEqual([]);
  });
});

describe("useSlashCompletion highlight retention", () => {
  // TRIUNE-FULL-AUDIT-447564ffeda3e7
  it.skip("pre-selects the first match for a new query", () => {
    const { view, props } = setup({ text: "/" });
    act(() => {
      view.result.current.handleKey(keyEvent("ArrowDown"), NO_PREFERENCE);
    });
    expect(view.result.current.index).toBe(1);
    view.rerender({ ...props, text: "/rev" });
    expect(view.result.current.index).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-db0488f64e2ea9
  it.skip("resets to -1 when the query has no matches", () => {
    const { view } = setup({ text: "/zzz" });
    expect(view.result.current.open).toBe(true);
    expect(view.result.current.matches).toEqual([]);
    expect(view.result.current.index).toBe(-1);
  });

  // TRIUNE-FULL-AUDIT-f58a571912baab
  it.skip("retains the highlighted name when commands arrive asynchronously", () => {
    const { view, props } = setup({
      text: "/",
      commands: { "/alpha": "a", "/beta": "b" },
    });
    act(() => {
      view.result.current.handleKey(keyEvent("ArrowDown"), NO_PREFERENCE);
    });
    expect(view.result.current.index).toBe(1);

    // Discovery lands later with a reordered, longer list: the highlight
    // follows the selected NAME to its new position.
    view.rerender({
      ...props,
      commands: { "/zebra": "z", "/alpha": "a", "/beta": "b" },
    });
    expect(view.result.current.matches).toEqual(["/zebra", "/alpha", "/beta"]);
    expect(view.result.current.index).toBe(2);
  });

  // TRIUNE-FULL-AUDIT-7068af8cf4d28d
  it.skip("drops the retained highlight when the arrival removes the selected name", () => {
    const { view, props } = setup({
      text: "/",
      commands: { "/alpha": "a", "/beta": "b" },
    });
    act(() => {
      view.result.current.handleKey(keyEvent("ArrowDown"), NO_PREFERENCE);
    });
    view.rerender({
      ...props,
      commands: { "/gamma": "g", "/alpha": "a" },
    });
    expect(view.result.current.index).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-433c6956da2c36
  it.skip("resets the highlight to the first match when the menu reopens", () => {
    const { view, props } = setup({ text: "/rev" });
    act(() => {
      view.result.current.handleKey(keyEvent("ArrowDown"), NO_PREFERENCE);
    });
    expect(view.result.current.index).toBe(1);
    view.rerender({ ...props, text: "hello" });
    expect(view.result.current.open).toBe(false);
    view.rerender({ ...props, text: "/rev" });
    expect(view.result.current.index).toBe(0);
  });
});

describe("useSlashCompletion arrow navigation", () => {
  // TRIUNE-FULL-AUDIT-3801763912e12a
  it.skip("wraps ArrowDown from the last match to the first", () => {
    const { view } = setup({ text: "/rev" });
    act(() => {
      view.result.current.handleKey(keyEvent("ArrowDown"), NO_PREFERENCE);
    });
    expect(view.result.current.index).toBe(1);
    const event = keyEvent("ArrowDown");
    let consumed = false;
    act(() => {
      consumed = view.result.current.handleKey(event, NO_PREFERENCE);
    });
    expect(consumed).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(view.result.current.index).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-d6f38aed863cb0
  it.skip("wraps ArrowUp from the first match to the last", () => {
    const { view } = setup({ text: "/rev" });
    const event = keyEvent("ArrowUp");
    let consumed = false;
    act(() => {
      consumed = view.result.current.handleKey(event, NO_PREFERENCE);
    });
    expect(consumed).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(view.result.current.index).toBe(1);
  });

  // TRIUNE-FULL-AUDIT-0c390905f041ba
  it.skip("ignores arrows when the menu has no matches", () => {
    const { view } = setup({ text: "/zzz" });
    expect(view.result.current.handleKey(keyEvent("ArrowDown"), NO_PREFERENCE)).toBe(false);
    expect(view.result.current.handleKey(keyEvent("ArrowUp"), NO_PREFERENCE)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-7d1d8832b22377
  it.skip("navigates even when the send chord is preferred over completion", () => {
    const { view } = setup({ text: "/rev" });
    act(() => {
      expect(view.result.current.handleKey(keyEvent("ArrowDown"), PREFER_SEND)).toBe(true);
    });
    expect(view.result.current.index).toBe(1);
  });
});

describe("useSlashCompletion Tab/Enter completion", () => {
  // TRIUNE-FULL-AUDIT-ebe21f0b83b43d
  it.skip("uses the completion-only callback for Tab while Enter still selects", () => {
    const onTabComplete = vi.fn();
    const { view, onSelect } = setup({ text: "/comp", onTabComplete });
    expect(view.result.current.handleKey(keyEvent("Tab"), NO_PREFERENCE)).toBe(true);
    expect(onTabComplete).toHaveBeenCalledExactlyOnceWith("/compact");
    expect(onSelect).not.toHaveBeenCalled();

    expect(view.result.current.handleKey(keyEvent("Enter"), NO_PREFERENCE)).toBe(true);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("/compact");
  });

  // TRIUNE-FULL-AUDIT-a99ba3513df29c
  it.skip("completes the highlighted match with Tab", () => {
    const { view, onSelect } = setup({ text: "/rev" });
    const event = keyEvent("Tab");
    expect(view.result.current.handleKey(event, NO_PREFERENCE)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("/review-pr");
  });

  // TRIUNE-FULL-AUDIT-896123971d84d5
  it.skip("completes the highlighted match with Enter on desktop", () => {
    const { view, onSelect } = setup({ text: "/rev" });
    act(() => {
      view.result.current.handleKey(keyEvent("ArrowDown"), NO_PREFERENCE);
    });
    expect(view.result.current.handleKey(keyEvent("Enter"), NO_PREFERENCE)).toBe(true);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("/cross-review");
  });

  // TRIUNE-FULL-AUDIT-a80841a1dc49ce
  it.skip("ignores Shift+Enter (a newline, not a completion)", () => {
    const { view, onSelect } = setup({ text: "/rev" });
    expect(
      view.result.current.handleKey(keyEvent("Enter", { shiftKey: true }), NO_PREFERENCE),
    ).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-9affeb690ae916
  it.skip("does not complete without a highlighted match", () => {
    const { view, onSelect } = setup({ text: "/zzz" });
    expect(view.result.current.handleKey(keyEvent("Tab"), NO_PREFERENCE)).toBe(false);
    expect(view.result.current.handleKey(keyEvent("Enter"), NO_PREFERENCE)).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-7f4995e0000c5b
  it.skip("yields Tab and Enter to submission when the send chord is preferred", () => {
    const { view, onSelect } = setup({ text: "/rev" });
    const tab = keyEvent("Tab");
    expect(view.result.current.handleKey(tab, PREFER_SEND)).toBe(false);
    expect(tab.preventDefault).not.toHaveBeenCalled();
    expect(view.result.current.handleKey(keyEvent("Enter"), PREFER_SEND)).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-6c8cfb866de193
  it.skip("completes with Enter on mobile when the surface opts in", () => {
    const { view, onSelect } = setup({ text: "/rev", mobile: true, mobileEnterCompletes: true });
    expect(view.result.current.handleKey(keyEvent("Enter"), NO_PREFERENCE)).toBe(true);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("/review-pr");
  });

  // TRIUNE-FULL-AUDIT-136679badf471a
  it.skip("ignores Enter on mobile when the surface reserves it for newline", () => {
    const { view, onSelect } = setup({ text: "/rev", mobile: true, mobileEnterCompletes: false });
    expect(view.result.current.handleKey(keyEvent("Enter"), NO_PREFERENCE)).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
    // Tab completion is unaffected by the mobile Enter policy.
    expect(view.result.current.handleKey(keyEvent("Tab"), NO_PREFERENCE)).toBe(true);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("/review-pr");
  });
});

describe("useSlashCompletion loading swallow", () => {
  // TRIUNE-FULL-AUDIT-67c181b6a9a842
  it.skip("reports pendingCompletion for a lone command token while loading and matchless", () => {
    const { view, props } = setup({ text: "/review", commands: {}, status: "loading" });
    expect(view.result.current.pendingCompletion).toBe(true);
    view.rerender({ ...props, status: "ready" });
    expect(view.result.current.pendingCompletion).toBe(false);
    view.rerender({ ...props, status: "loading", commands: COMMANDS });
    expect(view.result.current.matches.length).toBeGreaterThan(0);
    expect(view.result.current.pendingCompletion).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-90f32da84a03ee
  it.skip("keeps reporting pendingCompletion while allowOpen closes the menu", () => {
    // Submit blocking keys off pendingCompletion even when the composer is
    // not focused, so it must not flip with the menu's open state.
    const { view, props } = setup({ text: "/review", commands: {}, status: "loading" });
    expect(view.result.current.pendingCompletion).toBe(true);
    view.rerender({ ...props, allowOpen: false });
    expect(view.result.current.open).toBe(false);
    expect(view.result.current.matches).toEqual([]);
    expect(view.result.current.pendingCompletion).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-52adbe7d06cd66
  it.skip.each(["Tab", "Enter"])("swallows %s while skills load with no completion yet", (key) => {
    const { view, onSelect } = setup({ text: "/review", commands: {}, status: "loading" });
    const event = keyEvent(key);
    expect(view.result.current.handleKey(event, NO_PREFERENCE)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-03595e7dd8aa02
  it.skip("does not swallow Enter on mobile (the wrapper never routes it here)", () => {
    const { view } = setup({
      text: "/review",
      commands: {},
      status: "loading",
      mobile: true,
    });
    expect(view.result.current.handleKey(keyEvent("Enter"), NO_PREFERENCE)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-82655132728bb0
  it.skip("does not swallow Shift+Enter or a send-preferred chord", () => {
    const { view } = setup({ text: "/review", commands: {}, status: "loading" });
    expect(
      view.result.current.handleKey(keyEvent("Enter", { shiftKey: true }), NO_PREFERENCE),
    ).toBe(false);
    expect(view.result.current.handleKey(keyEvent("Tab"), PREFER_SEND)).toBe(false);
    expect(view.result.current.handleKey(keyEvent("Enter"), PREFER_SEND)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-b01bf4fe73000c
  it.skip("completes instead of swallowing once matches exist", () => {
    const { view, onSelect } = setup({ text: "/rev", status: "loading" });
    expect(view.result.current.pendingCompletion).toBe(false);
    expect(view.result.current.handleKey(keyEvent("Enter"), NO_PREFERENCE)).toBe(true);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("/review-pr");
  });
});

describe("useSlashCompletion Escape", () => {
  // TRIUNE-FULL-AUDIT-702715402caeab
  it.skip("clears whenever the menu is open for a clear-on-escape surface", () => {
    const { view, clearText } = setup({
      text: "/zzz",
      escapeClearsOnlyWithContent: false,
    });
    const event = keyEvent("Escape");
    expect(view.result.current.handleKey(event, NO_PREFERENCE)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(clearText).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-edf9897a720d23
  it.skip("ignores Escape on a content-gated surface with no matches and no status", () => {
    const { view, clearText } = setup({
      text: "/zzz",
      escapeClearsOnlyWithContent: true,
      status: null,
    });
    expect(view.result.current.handleKey(keyEvent("Escape"), NO_PREFERENCE)).toBe(false);
    expect(clearText).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-27b4baaadc5a5d
  it.skip("clears a content-gated surface while discovery is in flight", () => {
    const { view, clearText } = setup({
      text: "/zzz",
      escapeClearsOnlyWithContent: true,
      status: "loading",
    });
    expect(view.result.current.handleKey(keyEvent("Escape"), NO_PREFERENCE)).toBe(true);
    expect(clearText).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-0b6d1e058ee25c
  it.skip("clears a content-gated surface when matches exist", () => {
    const { view, clearText } = setup({
      text: "/rev",
      escapeClearsOnlyWithContent: true,
    });
    let consumed = false;
    act(() => {
      consumed = view.result.current.handleKey(keyEvent("Escape"), NO_PREFERENCE);
    });
    expect(consumed).toBe(true);
    expect(clearText).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-fb05e8d48f05bf
  it.skip("ignores Escape while the menu is closed", () => {
    const { view, clearText } = setup({ text: "hello" });
    expect(view.result.current.handleKey(keyEvent("Escape"), NO_PREFERENCE)).toBe(false);
    expect(clearText).not.toHaveBeenCalled();
  });
});

describe("useSlashCompletion key fallthrough", () => {
  // TRIUNE-FULL-AUDIT-c513b729445bdb
  it.skip("leaves unrelated keys to the adapter", () => {
    const { view } = setup({ text: "/rev" });
    expect(view.result.current.handleKey(keyEvent("a"), NO_PREFERENCE)).toBe(false);
    expect(view.result.current.handleKey(keyEvent("Backspace"), NO_PREFERENCE)).toBe(false);
  });
});

describe("inline skill completion", () => {
  // TRIUNE-FULL-AUDIT-5064c4482f5cbe
  it.skip.each(["please /rev", "please\n/rev", "please\t/rev"])("finds skills in %j", (text) => {
    const { view } = setup({ text });
    expect(view.result.current.open).toBe(true);
    expect(view.result.current.query).toBe("rev");
    expect(view.result.current.matches).toEqual(["/review-pr", "/cross-review"]);
  });

  // TRIUNE-FULL-AUDIT-b16ec6dfbd11e7
  it.skip("preserves skills that share built-in names and ranks them as skills", () => {
    const skills = { "/review": "Review", "/context": "A context skill", "/help": "A help skill" };
    const { view } = setup({
      text: "please /",
      commands: { "/compact": "Compact", ...skills },
      skills,
    });
    expect(view.result.current.matches).toEqual(["/review", "/context", "/help"]);
    expect([...view.result.current.builtinNames]).toEqual(["/compact"]);
  });

  // TRIUNE-FULL-AUDIT-99a00ef99bb8c6
  it.skip("keeps Escape dismissal while moving within the same unchanged token", () => {
    const text = "please /review";
    const { view } = setup({ text });
    act(() => view.result.current.handleKey(keyEvent("Escape"), NO_PREFERENCE));
    const element = document.createElement("textarea");
    element.value = text;
    for (const position of [13, 11, 14]) {
      element.setSelectionRange(position, position);
      act(() => view.result.current.onSelectionChange(element));
      expect(view.result.current.open).toBe(false);
    }
  });

  // TRIUNE-FULL-AUDIT-9054cd4f87ece2
  it.skip("does not restore a completion caret after the draft has been replaced", () => {
    const element = document.createElement("textarea");
    element.value = "please /rev";
    const { view, props } = setup({ text: element.value, textareaRef: { current: element } });
    act(() => {
      view.result.current.complete("/review-pr");
    });
    element.value = "different prompt";
    element.setSelectionRange(2, 2);
    view.rerender({ ...props, text: element.value });
    expect(element.selectionStart).toBe(2);
  });

  // TRIUNE-FULL-AUDIT-a34ae1a7e4a59c
  it.skip("shows only skills after text", () => {
    const { view } = setup({ text: "please /" });
    expect(view.result.current.matches).toEqual(["/review-pr", "/cross-review"]);
    expect(view.result.current.commands).not.toHaveProperty("/compact");
  });

  // TRIUNE-FULL-AUDIT-a0cd3a64c22877
  it.skip.each(["see https://example.com/rev", "see /tmp/rev", "see abc/rev", "please /rev\n"])(
    "ignores paths, URLs, and finished tokens in %j",
    (text) => {
      expect(setup({ text }).view.result.current.open).toBe(false);
    },
  );

  // TRIUNE-FULL-AUDIT-d09f0835ece4b1
  it.skip("replaces the whole token at the caret while preserving surrounding text", () => {
    const text = "please /rev old suffix";
    const { view } = setup({ text });
    const element = document.createElement("textarea");
    element.value = text;
    element.setSelectionRange(9, 9);
    act(() => view.result.current.onSelectionChange(element));
    expect(view.result.current.query).toBe("r");
    act(() => {
      expect(view.result.current.complete("/review-pr")).toEqual({
        text: "please /review-pr old suffix",
        caret: 18,
      });
    });
    element.setSelectionRange(7, 11);
    act(() => view.result.current.onSelectionChange(element));
    expect(view.result.current.open).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-883c038376b3ac
  it.skip("preserves adjacent text that is not a command continuation", () => {
    const text = "please /revthis change";
    const { view } = setup({ text });
    const element = document.createElement("textarea");
    element.value = text;
    element.setSelectionRange(11, 11);
    act(() => view.result.current.onSelectionChange(element));

    act(() => {
      expect(view.result.current.complete("/review-pr")).toEqual({
        text: "please /review-pr this change",
        caret: 18,
      });
    });
  });

  // TRIUNE-FULL-AUDIT-1d8d536405f2b3
  it.skip.each(["please /rev", "please $rev"])("uses the native skill prefix in %j", (text) => {
    const { view } = setup({
      text,
      prefix: "$",
      commands: { $review: "Review" },
      skills: { $review: "Review" },
    });
    expect(view.result.current.matches).toEqual(["$review"]);
    act(() => {
      expect(view.result.current.complete("$review").text).toBe("please $review ");
    });
  });

  // TRIUNE-FULL-AUDIT-f52f776b12b785
  it.skip("compares command bodies case-insensitively across native prefix conversion", () => {
    const text = "please /rEvIeW this change";
    const { view } = setup({
      text,
      prefix: "$",
      commands: { $Review: "Review" },
      skills: { $Review: "Review" },
    });
    const element = document.createElement("textarea");
    element.value = text;
    element.setSelectionRange(11, 11);
    act(() => view.result.current.onSelectionChange(element));

    act(() => {
      expect(view.result.current.complete("$Review")).toEqual({
        text: "please $Review this change",
        caret: 15,
      });
    });
  });

  // TRIUNE-FULL-AUDIT-94414630c34e99
  it.skip.each(["\n", "\t"])("keeps the caret before an existing %j separator", (separator) => {
    const text = `please /rev${separator}keep this`;
    const { view, props } = setup({ text });
    const element = document.createElement("textarea");
    element.value = text;
    element.setSelectionRange(11, 11);
    act(() => view.result.current.onSelectionChange(element));
    let completion!: ReturnType<typeof view.result.current.complete>;
    act(() => {
      completion = view.result.current.complete("/review-pr");
    });
    expect(completion).toEqual({ text: `please /review-pr${separator}keep this`, caret: 17 });
    view.rerender({ ...props, text: completion.text });
    expect(view.result.current.open).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-f8e2a50eae032f
  it.skip("keeps the completed caret when a later token also matches skills", () => {
    const text = "please /rev then /cross";
    const { view, props } = setup({ text });
    const element = document.createElement("textarea");
    element.value = text;
    element.setSelectionRange(11, 11);
    act(() => view.result.current.onSelectionChange(element));
    let completion!: ReturnType<typeof view.result.current.complete>;
    act(() => {
      completion = view.result.current.complete("/review-pr");
    });
    view.rerender({ ...props, text: completion.text });
    expect(view.result.current.open).toBe(false);
    expect(view.result.current.handleKey(keyEvent("Tab"), NO_PREFERENCE)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-1226381c0e50c7
  it.skip.each(["/review.md", "/review/file", "/review-pr.tsx"])(
    "does not complete inside the path %s",
    (path) => {
      const text = `please ${path}`;
      const { view } = setup({ text });
      const element = document.createElement("textarea");
      element.value = text;
      element.setSelectionRange(11, 11);
      act(() => view.result.current.onSelectionChange(element));
      expect(view.result.current.open).toBe(false);
    },
  );

  // TRIUNE-FULL-AUDIT-bf0d06987f523e
  it.skip("reopens a previously dismissed query after editing away and back", () => {
    const { view, props } = setup({ text: "please /rev" });
    act(() => view.result.current.handleKey(keyEvent("Escape"), NO_PREFERENCE));
    view.rerender({ ...props, text: "please /re" });
    expect(view.result.current.open).toBe(true);
    view.rerender({ ...props, text: "please /rev" });
    expect(view.result.current.open).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-61c579e2d4d3b6
  it.skip("keeps inline loading suggestions from blocking explicit submission", () => {
    const { view, clearText } = setup({
      text: "please /rev",
      commands: {},
      skills: {},
      status: "loading",
    });
    expect(view.result.current.open).toBe(true);
    expect(view.result.current.pendingCompletion).toBe(false);
    expect(view.result.current.handleKey(keyEvent("Tab"), NO_PREFERENCE)).toBe(true);
    expect(view.result.current.handleKey(keyEvent("Enter"), NO_PREFERENCE)).toBe(true);
    expect(view.result.current.handleKey(keyEvent("Enter"), PREFER_SEND)).toBe(false);
    act(() => view.result.current.handleKey(keyEvent("Escape"), NO_PREFERENCE));
    expect(view.result.current.open).toBe(false);
    expect(view.result.current.pendingCompletion).toBe(false);
    expect(clearText).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-886db802b06b94
  it.skip("dismisses inline suggestions without clearing text and reopens after editing", () => {
    const { view, props, clearText } = setup({ text: "please /rev" });
    act(() => view.result.current.handleKey(keyEvent("Escape"), NO_PREFERENCE));
    expect(clearText).not.toHaveBeenCalled();
    expect(view.result.current.open).toBe(false);
    view.rerender({ ...props, text: "please /revi" });
    expect(view.result.current.open).toBe(true);
  });
});
