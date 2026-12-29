// Modified for Triune.
import { afterEach, describe, expect, it } from "vitest";
import {
  applyCustomTheme,
  createCustomThemeFromPalette,
  customThemeSwatches,
  DEFAULT_CUSTOM_THEME,
  deriveCustomTheme,
  normalizeCustomBackground,
  readCustomTheme,
  writeCustomTheme,
} from "./customTheme";
import {
  applyThemePalette,
  DEFAULT_PALETTE,
  PALETTES,
  readThemePalette,
  writeThemePalette,
} from "./themePalette";
import { setEmbedRoot, setEmbedScopeRoot } from "./host";

const STORAGE_KEY = "triune:custom-theme";

function contrastRatio(first: string, second: string): number {
  const channel = (hex: string, offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (hex: string) =>
    channel(hex, 1) * 0.2126 + channel(hex, 3) * 0.7152 + channel(hex, 5) * 0.0722;
  const values = [luminance(first), luminance(second)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

afterEach(() => {
  applyThemePalette("triune");
  document.documentElement.classList.remove("dark");
  localStorage.clear();
  setEmbedScopeRoot(null);
  setEmbedRoot(null);
  for (const property of Array.from(document.documentElement.style)) {
    if (property.startsWith("--custom-")) {
      document.documentElement.style.removeProperty(property);
    }
  }
});

describe("customTheme", () => {
  it.each([0, 50, 51, 100])("uses only Custom controls at contrast %i", (contrast) => {
    const presets = structuredClone(PALETTES);
    for (const settings of [
      { ...DEFAULT_CUSTOM_THEME, contrast },
      {
        ...DEFAULT_CUSTOM_THEME,
        accent: "#2563eb",
        darkAccent: "#93c5fd",
        tint: "#ddaa77",
        darkTint: "#504060",
        background: "#fffaf0",
        darkBackground: "#101820",
        contrast,
      },
    ]) {
      const expected = deriveCustomTheme({ ...settings, basePalette: "violet" });
      for (const { id } of PALETTES) {
        const theme = { ...settings, basePalette: id };
        expect(deriveCustomTheme(theme), id).toEqual(expected);
        applyCustomTheme(theme);
        applyThemePalette(id);
        expect(document.documentElement.dataset.theme).toBe(id === "triune" ? undefined : id);
      }
    }
    expect(PALETTES).toEqual(presets);
  });

  it.each(PALETTES)("renders violet independently of the saved $label base", (base) => {
    const theme = { ...DEFAULT_CUSTOM_THEME, basePalette: base.id };
    writeCustomTheme(theme);
    writeThemePalette("custom");
    applyCustomTheme(readCustomTheme());
    applyThemePalette(readThemePalette());
    const violet = PALETTES.find(({ id }) => id === "violet")!;
    expect(deriveCustomTheme(theme)).toEqual(violet.tokens);
    expect(document.documentElement.dataset.theme).toBe("violet");
    for (const patch of [
      { contrast: 51 },
      { accent: "#68518c" },
      { tint: "#68518c" },
      { background: "#fffffe" },
    ]) {
      applyCustomTheme({ ...theme, ...patch });
      expect(document.documentElement.dataset.theme).toBe("custom");
      applyCustomTheme(theme);
      expect(document.documentElement.dataset.theme).toBe("violet");
    }
    expect(readThemePalette()).toBe("custom");
    expect(readCustomTheme()).toEqual(theme);
  });

  it("resolves mixed modes on both embed roots and stops tracking after a preset switch", async () => {
    const scope = document.createElement("div");
    const inner = document.createElement("div");
    setEmbedScopeRoot(scope);
    setEmbedRoot(inner);
    applyThemePalette("custom");
    applyCustomTheme({ ...DEFAULT_CUSTOM_THEME, darkBackground: "#18181c" });
    const paint = () => [scope.dataset.theme, inner.dataset.theme];
    expect(paint()).toEqual(["violet", "violet"]);
    inner.classList.add("dark");
    await Promise.resolve();
    expect(paint()).toEqual(["custom", "custom"]);
    applyCustomTheme({ ...DEFAULT_CUSTOM_THEME, background: "#fffffe" });
    expect(paint()).toEqual(["violet", "violet"]);
    inner.classList.remove("dark");
    await Promise.resolve();
    expect(paint()).toEqual(["custom", "custom"]);
    applyThemePalette("github");
    inner.classList.add("dark");
    await Promise.resolve();
    expect(paint()).toEqual(["github", "github"]);
  });

  it("seeds an empty profile from the default palette in both modes", () => {
    const palette = PALETTES.find(({ id }) => id === DEFAULT_PALETTE)!;
    const theme = readCustomTheme();
    expect(theme.basePalette).toBe(DEFAULT_PALETTE);
    expect(theme.contrast).toBe(50);

    applyCustomTheme(theme);
    const style = document.documentElement.style;
    for (const mode of ["light", "dark"] as const) {
      expect(style.getPropertyValue(`--custom-${mode}-primary`)).toBe(palette[mode].accent);
      expect(style.getPropertyValue(`--custom-${mode}-tint`)).toBe(palette.tokens[mode].primary);
    }
    expect(style.getPropertyValue("--custom-light-canvas")).toBe("#ffffff");
    expect(style.getPropertyValue("--custom-dark-canvas")).toBe("#18181b");
    expect(style.getPropertyValue("--custom-contrast")).toBe("0.5");
  });

  it("keeps explicitly saved legacy Triune colors in both modes", () => {
    const saved = {
      basePalette: "triune",
      accent: "#11171c",
      darkAccent: "#e8ecf0",
      tint: "#dce8f7",
      darkTint: "#160e24",
      contrast: 75,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    const restored = readCustomTheme();
    expect(restored).toMatchObject(saved);

    applyCustomTheme(restored);
    const style = document.documentElement.style;
    expect(style.getPropertyValue("--custom-light-primary")).toBe(saved.accent);
    expect(style.getPropertyValue("--custom-dark-primary")).toBe(saved.darkAccent);
    expect(style.getPropertyValue("--custom-light-tint")).toBe(saved.tint);
    expect(style.getPropertyValue("--custom-dark-tint")).toBe(saved.darkTint);
  });

  it("migrates explicit legacy colors and uses palette tint defaults for untouched modes", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        basePalette: "github",
        accent: "#1267D6",
        darkAccent: "#F59E0B",
        tint: "#DCE8F7",
        darkTint: "#0D1117",
        contrast: 72,
        translucentSidebar: true,
      }),
    );

    const restored = readCustomTheme();
    expect(restored).toEqual({
      basePalette: "github",
      accent: "#1267d6",
      darkAccent: "#f59e0b",
      tint: "#dce8f7",
      darkTint: "#238636",
      background: "#ffffff",
      darkBackground: "#18181b",
      contrast: 72,
    });
    writeCustomTheme(restored);
    expect(readCustomTheme()).toEqual(restored);
  });

  it("preserves independent mode colors and publishes their normalized properties", () => {
    const theme = {
      ...DEFAULT_CUSTOM_THEME,
      tint: "#f6f8fa",
      darkTint: "#0d1117",
      background: "#edf5ff",
      darkBackground: "#292219",
      contrast: 20,
    };
    writeCustomTheme(theme);
    expect(readCustomTheme()).toEqual(theme);

    applyCustomTheme(readCustomTheme());
    const style = document.documentElement.style;
    expect(style.getPropertyValue("--custom-light-canvas")).toBe(theme.background);
    expect(style.getPropertyValue("--custom-dark-canvas")).toBe(theme.darkBackground);
    expect(style.getPropertyValue("--custom-light-tint")).toBe(theme.tint);
    expect(style.getPropertyValue("--custom-dark-tint")).toBe(theme.darkTint);
    expect(style.getPropertyValue("--custom-contrast")).toBe("0.2");
    expect(customThemeSwatches(theme).dark.bg).toBe(theme.darkBackground);
  });

  it("uses the same background guard for the picker, storage, and rendering", () => {
    const theme = { ...DEFAULT_CUSTOM_THEME, background: "#090050", darkBackground: "#ffeecc" };
    const light = normalizeCustomBackground(theme.background, "light");
    const dark = normalizeCustomBackground(theme.darkBackground, "dark");
    expect(light).not.toBe(theme.background);
    expect(dark).not.toBe(theme.darkBackground);

    writeCustomTheme(theme);
    expect(readCustomTheme()).toEqual({ ...theme, background: light, darkBackground: dark });
    expect(deriveCustomTheme(theme).light.background).toBe(light);
    expect(deriveCustomTheme(theme).dark.background).toBe(dark);
  });

  it.each(PALETTES)(
    "keeps $label's custom accent, passive tint, and canvas independent",
    (palette) => {
      // Exercise independent edits within Custom, away from the exact preset match.
      const theme = { ...createCustomThemeFromPalette(palette), contrast: 49 };
      const baseline = deriveCustomTheme(theme);
      const accented = deriveCustomTheme({ ...theme, accent: "#b30d19", darkAccent: "#b30d19" });
      const tinted = deriveCustomTheme({ ...theme, tint: "#e94f00", darkTint: "#e94f00" });
      const background = deriveCustomTheme({ ...theme, background: "#fff6e6" });
      const stronger = deriveCustomTheme({ ...theme, contrast: 100 });

      for (const mode of ["light", "dark"] as const) {
        const original = baseline[mode];
        expect(original.primary).toBe(palette[mode].accent);
        expect(customThemeSwatches(theme)[mode].accent).toBe(original.primary);
        expect(accented[mode].primary).toBe("#b30d19");
        expect(accented[mode].selectionBackground).not.toBe(original.selectionBackground);
        expect(accented[mode].sidebarActive).not.toBe(original.sidebarActive);
        for (const token of [
          "background",
          "sidebar",
          "card",
          "secondary",
          "muted",
          "border",
        ] as const) {
          expect(accented[mode][token]).toBe(original[token]);
        }
        expect(tinted[mode].secondary).not.toBe(original.secondary);
        expect(tinted[mode].primary).toBe(original.primary);
        expect(tinted[mode].background).toBe(original.background);
        expect(stronger[mode].foreground).not.toBe(original.foreground);
        expect(stronger[mode].border).not.toBe(original.border);
        expect(stronger[mode].background).toBe(original.background);
      }
      expect(background.light.background).toBe("#fff6e6");
      expect(background.light.sidebar).toBe(baseline.light.sidebar);
      expect(background.dark).toEqual(baseline.dark);
    },
  );

  it.each([0, 50, 100])("keeps text and focus legible at contrast %i", (contrast) => {
    for (const palette of PALETTES) {
      const variants = deriveCustomTheme({
        ...createCustomThemeFromPalette(palette),
        accent: "#777777",
        darkAccent: "#777777",
        tint: "#000000",
        darkTint: "#ffffff",
        background: "#000000",
        darkBackground: "#ffffff",
        contrast,
      });
      for (const variant of Object.values(variants)) {
        for (const surface of [variant.background, variant.card, variant.muted, variant.sidebar]) {
          expect(contrastRatio(variant.foreground, surface)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(variant.mutedForeground, surface)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(variant.link, surface)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(variant.ring, surface)).toBeGreaterThanOrEqual(3);
        }
        expect(contrastRatio(variant.primaryForeground, variant.primary)).toBeGreaterThanOrEqual(
          4.5,
        );
      }
    }
  });

  it("keeps a canvas-colored accent's focus ring visible against tinted chrome", () => {
    const { dark } = deriveCustomTheme({
      ...DEFAULT_CUSTOM_THEME,
      darkAccent: "#000000",
      darkTint: "#ffffff",
      darkBackground: "#000000",
      contrast: 100,
    });
    expect(dark.primary).toBe("#000000");
    expect(contrastRatio(dark.ring, dark.background)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(dark.ring, dark.sidebar)).toBeGreaterThanOrEqual(3);
  });

  it("keeps selected text readable on dark surfaces with a bright accent and tint", () => {
    const { dark } = deriveCustomTheme({
      ...DEFAULT_CUSTOM_THEME,
      darkAccent: "#ffffff",
      darkTint: "#ffffff",
      contrast: 100,
    });
    const [red, green, blue, alpha] = dark.selectionBackground.slice(5, -1).split(", ").map(Number);
    for (const surface of [dark.background, dark.cardSolid, dark.muted, dark.sidebar]) {
      const channels = [red, green, blue].map((highlight, index) => {
        const offset = index * 2 + 1;
        const base = Number.parseInt(surface.slice(offset, offset + 2), 16);
        return Math.round(base * (1 - alpha) + highlight * alpha)
          .toString(16)
          .padStart(2, "0");
      });
      expect(
        contrastRatio(dark.selectionForeground, `#${channels.join("")}`),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps saved colors and contrast while retiring sidebar translucency", () => {
    const theme = { ...DEFAULT_CUSTOM_THEME, accent: "#2563eb", contrast: 68 };
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...theme, translucentSidebar: true }));

    const restored = readCustomTheme();
    expect(restored).toEqual(theme);
    applyCustomTheme(restored);
    expect(document.documentElement).not.toHaveAttribute("data-custom-translucent-sidebar");
    expect(document.documentElement.style.getPropertyValue("--custom-light-sidebar")).toBe(
      deriveCustomTheme(theme).light.sidebar,
    );
    writeCustomTheme(restored);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null")).toEqual(theme);
    expect(readCustomTheme()).toEqual(theme);
  });

  // TRIUNE-FULL-AUDIT-e3bd30566dac35
  it.skip("returns a safe default when no valid preference is stored", () => {
    expect(readCustomTheme()).toEqual(DEFAULT_CUSTOM_THEME);

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ accent: "red" }));
    expect(readCustomTheme()).toEqual(DEFAULT_CUSTOM_THEME);
  });

  // TRIUNE-FULL-AUDIT-77c9bb2cb7460f
  it.skip("round-trips a valid shared custom-theme configuration", () => {
    const theme = {
      basePalette: "github" as const,
      accent: "#1267d6",
      darkAccent: "#238636",
      tint: "#dce8f7",
      darkTint: "#0d1117",
      background: "#fff6e6",
      darkBackground: "#101f31",
      contrast: 72,
    };

    writeCustomTheme(theme);

    expect(readCustomTheme()).toEqual(theme);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null")).toEqual(theme);
  });

  // TRIUNE-FULL-AUDIT-60f12334012070
  it.skip("uses the preset dark primary for a legacy theme with no dark tint", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        basePalette: "github",
        accent: "#1f883d",
        tint: "#f6f8fa",
        contrast: 51,
        translucentSidebar: false,
      }),
    );

    expect(readCustomTheme().darkTint).toBe("#238636");
  });

  // TRIUNE-FULL-AUDIT-07eba86bd907af
  it.skip("restores the dark accent for legacy saved themes", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        basePalette: "github",
        accent: "#1f883d",
        tint: "#f6f8fa",
        darkTint: "#0d1117",
        contrast: 51,
        translucentSidebar: false,
      }),
    );

    expect(readCustomTheme().darkAccent).toBe("#238636");
  });

  // TRIUNE-FULL-AUDIT-05962fe70eecd6
  it.skip("creates one editable configuration from a built-in palette", () => {
    const github = PALETTES.find((palette) => palette.id === "github");
    expect(github).toBeDefined();

    expect(createCustomThemeFromPalette(github!)).toEqual({
      basePalette: "github",
      accent: "#1f883d",
      darkAccent: "#238636",
      tint: "#1f883d",
      darkTint: "#238636",
      background: "#ffffff",
      darkBackground: "#18181b",
      contrast: 50,
    });
  });

  // TRIUNE-FULL-AUDIT-bec4cd8152cd95
  it.skip.each(PALETTES)("uses the $label accent when starting a custom theme", (palette) => {
    const theme = createCustomThemeFromPalette(palette);
    const variants = deriveCustomTheme(theme);

    expect(variants.light.primary).toBe(palette.light.accent);
    expect(variants.dark.primary).toBe(palette.dark.accent);
  });

  // TRIUNE-FULL-AUDIT-553c0a4c89a0c9
  it.skip.each(PALETTES)("restores $label's custom tokens after changing contrast", (palette) => {
    const theme = createCustomThemeFromPalette(palette);
    const midpoint = deriveCustomTheme(theme);

    const adjusted = deriveCustomTheme({ ...theme, contrast: 68 });

    expect(adjusted.light).not.toEqual(midpoint.light);
    expect(adjusted.dark).not.toEqual(midpoint.dark);
    expect(deriveCustomTheme({ ...theme, contrast: 50 })).toEqual(midpoint);
  });

  // TRIUNE-FULL-AUDIT-b7906871fcca8d
  it.skip.each(PALETTES)("tints $label's selection with a custom accent", (palette) => {
    for (const accent of ["#2563eb", "#777777", "#f59e0b"]) {
      const variants = deriveCustomTheme({
        ...createCustomThemeFromPalette(palette),
        accent,
        darkAccent: accent,
        contrast: 100,
      });
      for (const mode of ["light", "dark"] as const) {
        expect(variants[mode].selectionBackground).not.toBe(
          deriveCustomTheme(createCustomThemeFromPalette(palette))[mode].selectionBackground,
        );
      }
    }
  });

  // TRIUNE-FULL-AUDIT-4f21611fe60bd2
  it.skip("keeps Triune's selection tint after contrast changes", () => {
    const theme = createCustomThemeFromPalette(
      PALETTES.find((palette) => palette.id === "triune")!,
    );
    const variants = deriveCustomTheme({ ...theme, contrast: 53 });

    expect(variants.light.selectionBackground).toBe("rgba(223, 60, 133, 0.24)");
    expect(variants.dark.selectionBackground).toBe("rgba(223, 60, 133, 0.28)");
  });

  // TRIUNE-FULL-AUDIT-923924bb06b035
  it.skip("tints the text selection with a custom accent, like the sidebar's active row", () => {
    const theme = createCustomThemeFromPalette(
      PALETTES.find((palette) => palette.id === "triune")!,
    );
    const variants = deriveCustomTheme({ ...theme, accent: "#2563eb", darkAccent: "#f59e0b" });

    expect(variants.light.selectionBackground).toBe("rgba(37, 99, 235, 0.24)");
    expect(variants.dark.selectionBackground).not.toBe(variants.light.selectionBackground);
  });

  // TRIUNE-FULL-AUDIT-b5fe4812b066fa
  it.skip("keeps Triune's primary color after contrast changes", () => {
    const theme = createCustomThemeFromPalette(
      PALETTES.find((palette) => palette.id === "triune")!,
    );
    const variants = deriveCustomTheme({ ...theme, contrast: 53 });

    expect(variants.light.sidebarPrimary).toBe(theme.accent);
    expect(variants.dark.sidebarPrimary).toBe(theme.darkAccent);
  });

  // TRIUNE-FULL-AUDIT-568169b9473e52
  it.skip("tints the sidebar active highlight with a custom accent", () => {
    const theme = createCustomThemeFromPalette(
      PALETTES.find((palette) => palette.id === "triune")!,
    );
    const variants = deriveCustomTheme({
      ...theme,
      accent: "#2563eb",
      darkAccent: "#f59e0b",
    });

    const original = deriveCustomTheme(theme);
    expect(variants.light.sidebarActive).not.toBe(original.light.sidebarActive);
    expect(variants.dark.sidebarActive).not.toBe(original.dark.sidebarActive);
    expect(variants.light.sidebarActiveForeground).toBe(variants.light.sidebarForeground);
    expect(variants.dark.sidebarActiveForeground).toBe(variants.dark.sidebarForeground);
  });

  // TRIUNE-FULL-AUDIT-78d0c1737c2a66
  it.skip.each(PALETTES)("previews the actual $label custom tokens", (palette) => {
    const theme = createCustomThemeFromPalette(palette);
    const swatches = customThemeSwatches(theme);
    const variants = deriveCustomTheme(theme);
    for (const mode of ["light", "dark"] as const) {
      expect(swatches[mode]).toEqual({
        bg: variants[mode].background,
        card: variants[mode].card,
        accent: variants[mode].primary,
        border: variants[mode].border,
        text: variants[mode].foreground,
      });
    }
  });

  // TRIUNE-FULL-AUDIT-9f92838929965d
  it.skip("shows explicitly customized accents in the preview", () => {
    const palette = PALETTES.find((candidate) => candidate.id === "triune")!;
    const theme = createCustomThemeFromPalette(palette);
    const swatches = customThemeSwatches({
      ...theme,
      accent: "#2563eb",
      darkAccent: "#2563eb",
    });

    expect(swatches.light.accent).toBe("#2563eb");
    expect(swatches.dark.accent).toBe("#2563eb");
  });

  // TRIUNE-FULL-AUDIT-843ccbfa755802
  it.skip("derives readable light and dark variants from the same configuration", () => {
    const variants = deriveCustomTheme({
      ...DEFAULT_CUSTOM_THEME,
      basePalette: "triune",
      accent: "#2563eb",
      darkAccent: "#2563eb",
      tint: "#dbeafe",
      darkTint: "#160e24",
      background: "#edf5ff",
      darkBackground: "#160e24",
      contrast: 60,
    });

    expect(variants.light.background).not.toBe(
      PALETTES.find((palette) => palette.id === "triune")!.tokens.light.background,
    );
    expect(variants.dark.background).toBe("#160e24");
    expect(variants.light.primary).toBe("#2563eb");
    expect(variants.dark.primary).toBe("#2563eb");
    expect(variants.light.primaryForeground).toBe("#ffffff");
    expect(variants.dark.primaryForeground).toBe("#ffffff");
    expect(variants.light.foreground).not.toBe(variants.dark.foreground);
    expect(variants.light.shellBackground).toBe(variants.light.background);
    expect(variants.dark.shellBackground).toBe(variants.dark.background);
  });

  // TRIUNE-FULL-AUDIT-9826cd3b9bd1cd
  it.skip("keeps helper text and links readable across custom contrast settings", () => {
    for (const contrast of [0, 50, 100]) {
      const variants = deriveCustomTheme({
        ...DEFAULT_CUSTOM_THEME,
        basePalette: "github",
        accent: "#777777",
        darkAccent: "#777777",
        tint: "#ffffff",
        darkTint: "#0d1117",
        contrast,
      });
      for (const surface of [
        variants.light.background,
        variants.light.cardSolid,
        variants.light.muted,
      ]) {
        expect(contrastRatio(variants.light.mutedForeground, surface)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(variants.light.link, surface)).toBeGreaterThanOrEqual(4.5);
      }
      for (const surface of [
        variants.dark.background,
        variants.dark.cardSolid,
        variants.dark.muted,
      ]) {
        expect(contrastRatio(variants.dark.mutedForeground, surface)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(variants.dark.link, surface)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  // TRIUNE-FULL-AUDIT-e35e7093022d31
  it.skip("applies both mode variants as document-level custom properties", () => {
    applyCustomTheme({
      ...DEFAULT_CUSTOM_THEME,
      basePalette: "triune",
      accent: "#2563eb",
      darkAccent: "#2563eb",
      tint: "#dbeafe",
      darkTint: "#160e24",
      darkBackground: "#160e24",
      contrast: 60,
    });

    const style = document.documentElement.style;
    expect(style.getPropertyValue("--custom-light-background")).not.toBe("");
    expect(style.getPropertyValue("--custom-dark-background")).toBe("#160e24");
    expect(style.getPropertyValue("--custom-light-sidebar")).not.toBe("");
    expect(style.getPropertyValue("--custom-dark-sidebar")).not.toBe("");
  });

  // TRIUNE-FULL-AUDIT-5f27648dc1117d
  it.skip("sets custom properties on the scope root when embedded", () => {
    const scope = document.createElement("div");
    const inner = document.createElement("div");
    setEmbedScopeRoot(scope);
    setEmbedRoot(inner);
    applyCustomTheme({
      ...DEFAULT_CUSTOM_THEME,
      basePalette: "triune",
      accent: "#2563eb",
      darkAccent: "#2563eb",
      tint: "#dbeafe",
      darkTint: "#160e24",
      darkBackground: "#160e24",
      contrast: 60,
    });
    expect(scope.style.getPropertyValue("--custom-dark-background")).toBe("#160e24");
    expect(document.documentElement.style.getPropertyValue("--custom-dark-background")).toBe("");
  });
});
