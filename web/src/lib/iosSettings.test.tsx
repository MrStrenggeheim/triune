// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/components/theme/ThemeProvider";
import { readCustomTheme, writeCustomTheme } from "@/lib/customTheme";
import { useIOSSettings } from "@/lib/iosSettings";
import { readListDensity, writeListDensity } from "@/lib/listDensityPreferences";
import { type NativeAction, useNativeAvailable, useNativeSurface } from "@/lib/nativeWorkspace";
import { useLocation, useNavigate } from "@/lib/routing";
import { readThemePalette, writeThemePalette } from "@/lib/themePalette";

vi.mock("@/lib/nativeWorkspace", () => ({
  useNativeAvailable: vi.fn(() => true),
  useNativeSurface: vi.fn(() => true),
}));

function mount(path = "/c/chat") {
  return renderHook(
    () => {
      useIOSSettings();
      return { location: useLocation(), navigate: useNavigate() };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <MemoryRouter initialEntries={[path]}>
          <ThemeProvider>{children}</ThemeProvider>
        </MemoryRouter>
      ),
    },
  );
}

function current() {
  const call = vi.mocked(useNativeSurface).mock.lastCall;
  if (!call) throw new Error("Missing native surface");
  const [surface, scope, state, handle] = call;
  expect(surface).toBe("settings");
  return { scope, state, handle };
}

async function send(action: NativeAction) {
  let accepted = false;
  await act(async () => {
    accepted = await current().handle(action);
  });
  return accepted;
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.clear();
  document.documentElement.removeAttribute("data-list-density");
  document.documentElement.classList.remove("dark", "light");
  document.documentElement.style.removeProperty("color-scheme");
});

describe("iOS Settings", () => {
  it("uses the current mode and list preferences without changing a custom palette", async () => {
    const colors = { ...readCustomTheme(), accent: "#345678", contrast: 64 };
    writeCustomTheme(colors);
    writeThemePalette("custom");
    writeListDensity("comfortable");
    mount();
    expect(current().state).toEqual({ open: false, theme: "system", density: "comfortable" });
    expect(await send({ type: "theme", value: "dark" })).toBe(false);
    expect(await send({ type: "open" })).toBe(true);
    expect(await send({ type: "open" })).toBe(false);
    expect(await send({ type: "theme", value: "custom" })).toBe(false);
    expect(await send({ type: "theme", value: "dark" })).toBe(true);
    expect(await send({ type: "density", value: "compact" })).toBe(true);
    expect(current().state).toEqual({ open: true, theme: "dark", density: "compact" });
    expect(localStorage.getItem("web-theme")).toBe("dark");
    expect(readThemePalette()).toBe("custom");
    expect(readCustomTheme()).toEqual(colors);
    expect(readListDensity()).toBe("compact");
    act(() => writeListDensity("comfortable"));
    expect(current().state).toMatchObject({ open: true, density: "comfortable" });
    expect(await send({ type: "dismiss" })).toBe(true);
    expect(current().state).toMatchObject({ open: false });
    expect(await send({ type: "density", value: "compact" })).toBe(false);
    expect(readListDensity()).toBe("comfortable");
  });

  it("rejects unsupported changes and only opens the existing settings directory", async () => {
    localStorage.setItem("web-theme", "unknown");
    const { result } = mount();
    expect(await send({ type: "full" })).toBe(false);
    await send({ type: "open" });
    expect(current().state).toMatchObject({ theme: null });
    expect(await send({ type: "theme", value: "light" })).toBe(false);
    expect(await send({ type: "density", value: "narrow" })).toBe(false);
    expect(await send({ type: "full", value: "https://example.test/" })).toBe(false);
    expect(await send({ type: "full", id: "account" })).toBe(false);
    expect(localStorage.getItem("web-theme")).toBe("unknown");
    expect(result.current.location.pathname).toBe("/c/chat");
    expect(await send({ type: "full" })).toBe(true);
    expect(result.current.location.pathname).toBe("/settings");
    expect(current().state).toBeNull();
    await act(() => result.current.navigate(-1));
    expect(current().state).toMatchObject({ open: false });
  });

  it("does not restore an open sheet when returning to a previous workspace route", async () => {
    const { result } = mount();
    const initial = current().scope;
    await send({ type: "open" });
    await act(() => result.current.navigate("/c/other"));
    expect(current().scope).not.toBe(initial);
    expect(current().state).toMatchObject({ open: false });
    expect(await send({ type: "full" })).toBe(false);
    await act(() => result.current.navigate(-1));
    expect(current().scope).toBe(initial);
    expect(current().state).toMatchObject({ open: false });
  });

  it("drops the sheet when native ownership ends and keeps browser navigation intact", async () => {
    const { result, rerender } = mount();
    await send({ type: "open" });
    vi.mocked(useNativeSurface).mockReturnValue(false);
    rerender();
    expect(current().state).toMatchObject({ open: false });
    vi.mocked(useNativeAvailable).mockReturnValue(false);
    rerender();
    expect(current()).toMatchObject({ state: null, scope: null });
    expect(await send({ type: "open" })).toBe(false);
    await act(() => result.current.navigate("/settings/general"));
    expect(result.current.location.pathname).toBe("/settings/general");
  });
});
