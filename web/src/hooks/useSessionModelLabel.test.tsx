// Modified for Triune.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTriuneServerIdentity } from "@/lib/host";
import { getCurrentUserId, resolveIdentity } from "@/lib/identity";
import {
  getSessionModelLabelCacheKey,
  readSessionModelLabelCache,
  writeSessionModelLabelCache,
  type SessionModelLabelScope,
} from "@/lib/sessionModelLabelCache";
import type { NativeModelOption } from "@/lib/types";
import { SESSION_MODEL_LABEL_WAIT_MS, useSessionModelLabel } from "./useSessionModelLabel";

vi.mock("@/lib/host", () => ({ getTriuneServerIdentity: vi.fn() }));
vi.mock("@/lib/identity", () => ({ getCurrentUserId: vi.fn(), resolveIdentity: vi.fn() }));

const scope: SessionModelLabelScope = {
  sessionId: "session-a",
  hostId: "host-a",
  agentId: "agent-a",
  harness: "claude-native",
};
const model = "provider/model-a";
const catalog: NativeModelOption[] = [
  { id: "alias-a", model, displayName: "Team model (large context)" },
];
interface Props {
  scope: SessionModelLabelScope;
  model: string | null;
  options: readonly NativeModelOption[];
  expectsCatalog: boolean;
  confirmed: boolean;
  hostOptions?: readonly NativeModelOption[];
}
const defaults: Props = { scope, model, options: [], expectsCatalog: true, confirmed: true };
const loading = { label: null, loading: true, unavailable: false };
const named = { label: catalog[0].displayName, loading: false, unavailable: false };

function renderLabel(overrides: Partial<Props> = {}) {
  return renderHook(
    (props: Props) =>
      useSessionModelLabel(
        props.scope,
        props.model,
        props.options,
        props.expectsCatalog,
        props.confirmed,
        props.hostOptions,
      ),
    { initialProps: { ...defaults, ...overrides } },
  );
}
function cacheKey() {
  return getSessionModelLabelCacheKey(scope, model)!;
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.mocked(getTriuneServerIdentity).mockReturnValue("server-a");
  vi.mocked(getCurrentUserId).mockReturnValue("user-a");
  vi.mocked(resolveIdentity).mockResolvedValue("user-a");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe("useSessionModelLabel", () => {
  // TRIUNE-FULL-AUDIT-836679e1ee8617
  it.skip.each(["alias-a", model])("uses an exact host id or wire-model match: %s", (reported) => {
    const { result } = renderLabel({ model: reported, hostOptions: catalog });
    expect(result.current).toEqual(named);
    expect(vi.getTimerCount()).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-4d4e832dee0e5b
  it.skip.each(["codex-native", "codex", "native-codex"])(
    "names an offline %s session's Unity Catalog model from the host catalog",
    (harness) => {
      const codexScope = { ...scope, harness };
      const reported = "system.ai.gpt-5-6-sol";
      const codexProps = { ...defaults, scope: codexScope, model: reported };
      const key = getSessionModelLabelCacheKey(codexScope, reported);
      expect(readSessionModelLabelCache(key)).toBeNull();

      // An offline runner supplies no session catalog; the host probe arrives later.
      const { result, rerender } = renderLabel(codexProps);
      expect(result.current).toEqual(loading);
      rerender({
        ...codexProps,
        hostOptions: [{ id: "gpt-5.6-sol", model: "gpt-5.6-sol", displayName: "GPT-5.6-Sol" }],
      });
      const expected = { label: "GPT-5.6-Sol", loading: false, unavailable: false };
      expect.soft(result.current).toEqual(expected);

      act(() => vi.advanceTimersByTime(SESSION_MODEL_LABEL_WAIT_MS));
      expect.soft(result.current).toEqual(expected);
      expect(readSessionModelLabelCache(key)).toBeNull();
    },
  );

  // TRIUNE-FULL-AUDIT-59e7fa6c4e76c7
  it.skip("prefers an exact Codex host match over an equivalent spelling", () => {
    const { result } = renderLabel({
      scope: { ...scope, harness: "codex-native" },
      model: "system.ai.gpt-5-6-sol",
      hostOptions: [
        { id: "gpt-5.6-sol", displayName: "Codex name" },
        { id: "system.ai.gpt-5-6-sol", displayName: "Exact name" },
      ],
    });
    expect(result.current).toEqual({ label: "Exact name", loading: false, unavailable: false });
  });

  // TRIUNE-FULL-AUDIT-391b2b5d2434bb
  it.skip.each([
    ["codex-native", "system.ai.gpt-5-6-luna"],
    ["codex-native", "system.ai.gpt-5-5-sol"],
    ["claude-native", "system.ai.gpt-5-6-sol"],
  ])("does not borrow a host name for %s reporting %s", (harness, reported) => {
    const { result } = renderLabel({
      scope: { ...scope, harness },
      model: reported,
      hostOptions: [{ id: "gpt-5.6-sol", displayName: "GPT-5.6-Sol" }],
    });
    act(() => vi.advanceTimersByTime(SESSION_MODEL_LABEL_WAIT_MS));
    expect(result.current).toEqual({ label: null, loading: false, unavailable: true });
  });

  // TRIUNE-FULL-AUDIT-2dc54efb8535cf
  it.skip("does not retain a host name after the model changes or the host catalog disappears", () => {
    const { result, rerender } = renderLabel({ hostOptions: catalog });
    expect(result.current).toEqual(named);
    rerender({ ...defaults, model: "another-model", hostOptions: catalog });
    expect(result.current).toEqual(loading);
    rerender({ ...defaults, hostOptions: catalog });
    expect(result.current).toEqual(named);
    rerender(defaults);
    expect(result.current).toEqual(loading);
    act(() => vi.advanceTimersByTime(SESSION_MODEL_LABEL_WAIT_MS));
    expect(result.current).toEqual({ label: null, loading: false, unavailable: true });
    expect(readSessionModelLabelCache(cacheKey())).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-323ecaab579f18
  it.skip("uses a host entry's wire model when it has no display name", () => {
    const { result } = renderLabel({
      model: "alias-a",
      hostOptions: [{ id: "alias-a", model }],
    });
    expect(result.current).toEqual({ label: model, loading: false, unavailable: false });
  });

  // TRIUNE-FULL-AUDIT-c9f6752e5767fa
  it.skip("recovers from timeout with a host name without caching it, then prefers the session catalog", () => {
    const { result, rerender } = renderLabel();
    act(() => vi.advanceTimersByTime(SESSION_MODEL_LABEL_WAIT_MS));
    expect(result.current.unavailable).toBe(true);
    const hostOptions = [{ ...catalog[0], displayName: "Host name" }];
    rerender({ ...defaults, hostOptions });
    expect(result.current).toEqual({ label: "Host name", loading: false, unavailable: false });
    expect(readSessionModelLabelCache(cacheKey())).toBeNull();
    rerender({ ...defaults, hostOptions, options: catalog });
    expect(result.current).toEqual(named);
    expect(readSessionModelLabelCache(cacheKey())).toBe(named.label);
    rerender({ ...defaults, hostOptions });
    expect(result.current).toEqual(named);
  });

  // TRIUNE-FULL-AUDIT-138024bed401ca
  it.skip("does not borrow a host name for a different model or override a populated session catalog", () => {
    const hostOptions = [{ ...catalog[0], displayName: "Host name" }];
    const { result, rerender } = renderLabel({ model: `${model}[1m]`, hostOptions });
    expect(result.current).toEqual(loading);
    act(() => vi.advanceTimersByTime(SESSION_MODEL_LABEL_WAIT_MS));
    expect(result.current.unavailable).toBe(true);
    rerender({ ...defaults, hostOptions, options: [{ id: "another-model" }] });
    expect(result.current).toEqual({ label: model, loading: false, unavailable: false });
  });

  // TRIUNE-FULL-AUDIT-797fc36ef721cb
  it.skip("waits on a cold catalog, then renders and caches its exact display name", () => {
    const { result, rerender } = renderLabel();
    expect(result.current).toEqual(loading);
    rerender({ ...defaults, options: catalog });
    expect(result.current).toEqual(named);
    expect(readSessionModelLabelCache(cacheKey())).toBe(named.label);
  });

  // TRIUNE-FULL-AUDIT-77257e0acd29eb
  it.skip("renders synchronously from storage after a remount with no catalog", () => {
    const first = renderLabel({ options: catalog });
    first.unmount();
    const second = renderLabel();
    expect(second.result.current).toEqual(named);
    act(() => vi.advanceTimersByTime(0));
    expect(vi.getTimerCount()).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-8977bcb3a2531d
  it.skip.each([
    ["codex-native", "system.ai.gpt-6-astra", "system.ai.gpt-6-astra"],
    ["pi-native", "triune-openai/system.ai.gpt-6-astra", "system.ai.gpt-6-astra"],
    ["claude-native", "opus", "system.ai.claude-opus-5"],
  ])("keeps %s labels formatted across catalog loss and reload", (harness, id, wireModel) => {
    const props = { ...defaults, scope: { ...scope, harness }, model: id };
    const expected = wireModel.slice("system.ai.".length);
    const first = renderLabel({
      ...props,
      options: [{ id, model: harness === "pi-native" ? id : wireModel, displayName: wireModel }],
    });
    expect(first.result.current.label).toBe(expected);
    first.rerender(props);
    expect(first.result.current).toEqual({ label: expected, loading: false, unavailable: false });
    first.unmount();
    expect(renderLabel(props).result.current.label).toBe(expected);
  });

  // TRIUNE-FULL-AUDIT-737944ec6fb788
  it.skip.each(["system.ai.gpt-6-astra", "triune-openai/system.ai.gpt-6-astra"])(
    "formats an existing raw cached label for %s before metadata arrives",
    (reported) => {
      const key = getSessionModelLabelCacheKey(scope, reported);
      writeSessionModelLabelCache(key, "system.ai.gpt-6-astra");
      const { result } = renderLabel({ model: reported });
      expect(result.current).toEqual({
        label: "gpt-6-astra",
        loading: false,
        unavailable: false,
      });
    },
  );

  // TRIUNE-FULL-AUDIT-981bafe96e3c50
  it.skip("preserves deliberate cached display names with catalog prefixes", () => {
    const reported = "triune-openai/system.ai.gpt-6-astra";
    const label = "system.ai.gpt-6-astra (team)";
    writeSessionModelLabelCache(getSessionModelLabelCacheKey(scope, reported), label);
    expect(renderLabel({ model: reported }).result.current.label).toBe(label);
  });

  // TRIUNE-FULL-AUDIT-95bc388c5a43ce
  it.skip("discovers a warm cache as soon as delayed identity resolves, without an external rerender", async () => {
    writeSessionModelLabelCache(cacheKey(), named.label!);
    vi.mocked(getCurrentUserId).mockReturnValue(null);
    let resolve!: (user: string) => void;
    const identity = new Promise<string>((done) => {
      resolve = done;
    });
    vi.mocked(resolveIdentity).mockReturnValue(identity);
    const { result } = renderLabel();
    expect(result.current).toEqual(loading);
    await act(async () => {
      vi.mocked(getCurrentUserId).mockReturnValue("user-a");
      resolve("user-a");
      await identity;
    });
    expect(result.current).toEqual(named);
  });

  // TRIUNE-FULL-AUDIT-3e1a9a96b3b4ad
  it.skip("does not restart a cache-miss deadline when delayed identity becomes known", async () => {
    vi.mocked(getCurrentUserId).mockReturnValue(null);
    let resolve!: (user: string) => void;
    const identity = new Promise<string>((done) => {
      resolve = done;
    });
    vi.mocked(resolveIdentity).mockReturnValue(identity);
    const { result } = renderLabel();
    act(() => vi.advanceTimersByTime(SESSION_MODEL_LABEL_WAIT_MS - 1));
    await act(async () => {
      vi.mocked(getCurrentUserId).mockReturnValue("user-a");
      resolve("user-a");
      await identity;
    });
    expect(result.current).toEqual(loading);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toEqual({ label: null, loading: false, unavailable: true });
  });

  // TRIUNE-FULL-AUDIT-c19a94c4d45d0e
  it.skip("replaces a cached name with the live catalog's new display name", () => {
    writeSessionModelLabelCache(cacheKey(), "Old advertised name");
    const { result, rerender } = renderLabel();
    expect(result.current.label).toBe("Old advertised name");
    rerender({ ...defaults, options: catalog });
    expect(result.current).toEqual(named);
    rerender(defaults);
    expect(result.current).toEqual(named);
  });

  // TRIUNE-FULL-AUDIT-ef89cc36a2eb29
  it.skip.each([
    { options: [{ id: "alias-a", model }] },
    { options: [{ id: "another-model", displayName: "Other model" }] },
  ])(
    "a settled catalog without a matching display name invalidates the cache: %j",
    ({ options }) => {
      writeSessionModelLabelCache(cacheKey(), "Old advertised name");
      const { result, rerender } = renderLabel({ options });
      expect(result.current).toEqual({ label: model, loading: false, unavailable: false });
      expect(readSessionModelLabelCache(cacheKey())).toBeNull();
      rerender(defaults);
      expect(result.current).toEqual(loading);
    },
  );

  // TRIUNE-FULL-AUDIT-c70207ab3af68c
  it.skip.each(["alias-a", model])("resolves an exact catalog id or wire model: %s", (reported) => {
    const { result } = renderLabel({ model: reported, options: catalog });
    expect(result.current).toEqual(named);
  });

  // TRIUNE-FULL-AUDIT-0832a0718101f5
  it.skip("honors a displayName that is itself the raw id without inventing a prettier name", () => {
    const first = renderLabel({ options: [{ ...catalog[0], displayName: model }] });
    expect(first.result.current.label).toBe(model);
    first.unmount();
    expect(renderLabel().result.current).toEqual({
      label: model,
      loading: false,
      unavailable: false,
    });
  });

  // TRIUNE-FULL-AUDIT-1e18016dbcb286
  it.skip("does not reuse the previous model's name or normalize model families", () => {
    const { result, rerender } = renderLabel({ options: catalog });
    rerender({ ...defaults, model: "provider/model-a[1m]" });
    expect(result.current).toEqual(loading);
  });

  // TRIUNE-FULL-AUDIT-dbed30772bf87c
  it.skip.each(["sessionId", "hostId", "agentId", "harness"] as const)(
    "does not borrow mounted labels after a %s change",
    (field) => {
      const { result, rerender } = renderLabel({ options: catalog });
      rerender({ ...defaults, scope: { ...scope, [field]: "another" } });
      expect(result.current).toEqual(loading);
    },
  );

  // TRIUNE-FULL-AUDIT-6d73c3f0a7aff5
  it.skip("does not borrow mounted labels across accounts or servers", () => {
    const { result, rerender } = renderLabel({ options: catalog });
    vi.mocked(getCurrentUserId).mockReturnValue("user-b");
    rerender(defaults);
    expect(result.current).toEqual(loading);
    vi.mocked(getCurrentUserId).mockReturnValue("user-a");
    vi.mocked(getTriuneServerIdentity).mockReturnValue("server-b");
    rerender(defaults);
    expect(result.current).toEqual(loading);
  });

  // TRIUNE-FULL-AUDIT-4af95c817e913b
  it.skip("never persists an unconfirmed seed or request as a session label", () => {
    const { result, rerender } = renderLabel({ options: catalog, confirmed: false });
    expect(result.current).toEqual(named);
    expect(readSessionModelLabelCache(cacheKey())).toBeNull();
    rerender({ ...defaults, confirmed: false });
    expect(result.current).toEqual(loading);
    rerender({ ...defaults, options: catalog });
    expect(readSessionModelLabelCache(cacheKey())).toBe(named.label);
  });

  // TRIUNE-FULL-AUDIT-37b947dcc2a22e
  it.skip("does not wait for an absent model or a non-catalog harness", () => {
    const { result, rerender } = renderLabel({ model: null });
    expect(result.current).toEqual({ label: null, loading: false, unavailable: false });
    rerender({ ...defaults, expectsCatalog: false });
    expect(result.current).toEqual({ label: model, loading: false, unavailable: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-19e62290b0a799
  it.skip("bounds the spinner despite rerenders and fresh empty arrays, then recovers late metadata", () => {
    const { result, rerender } = renderLabel();
    act(() => vi.advanceTimersByTime(SESSION_MODEL_LABEL_WAIT_MS - 1));
    rerender({ ...defaults, options: [] });
    expect(result.current).toEqual(loading);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toEqual({ label: null, loading: false, unavailable: true });
    rerender({ ...defaults, options: catalog });
    expect(result.current).toEqual(named);
    act(() => vi.advanceTimersByTime(0));
    expect(vi.getTimerCount()).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-19bde8331c7387
  it.skip("gives a newly reported model its own loading grace and cleans up on unmount", () => {
    const { result, rerender, unmount } = renderLabel();
    act(() => vi.advanceTimersByTime(SESSION_MODEL_LABEL_WAIT_MS));
    rerender({ ...defaults, model: "another-model" });
    expect(result.current).toEqual(loading);
    act(() => vi.advanceTimersByTime(SESSION_MODEL_LABEL_WAIT_MS - 1));
    expect(result.current).toEqual(loading);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-0fd33362da8ddc
  it.skip("keeps the mounted live name if storage fails, without retaining invalidated labels", () => {
    writeSessionModelLabelCache(cacheKey(), "Stale name");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const { result, rerender } = renderLabel({ options: catalog });
    rerender(defaults);
    expect(result.current).toEqual(named);
    rerender({ ...defaults, options: [{ id: "other" }] });
    rerender({ ...defaults, options: [] });
    expect(result.current).toEqual(loading);
  });
});
