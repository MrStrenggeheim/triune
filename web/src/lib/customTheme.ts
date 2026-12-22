// Modified for Triune.
import {
  DEFAULT_PALETTE,
  isThemePalette,
  PALETTE_TOKEN_CSS_NAMES,
  PALETTES,
  setCustomPaint,
  type PaletteMeta,
  type PaletteSwatch,
  type PaletteTokens,
  type ThemePalette,
} from "./themePalette";
import { getStyleRoot } from "./host";

const STORAGE_KEY = "omnigent:custom-theme";
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const DEFAULT_CANVAS = { light: "#ffffff", dark: "#18181b" };

type ThemeMode = keyof typeof DEFAULT_CANVAS;

export interface CustomTheme {
  basePalette: ThemePalette;
  accent: string;
  darkAccent: string;
  tint: string;
  darkTint: string;
  background: string;
  darkBackground: string;
  contrast: number;
}

export const DEFAULT_CUSTOM_THEME = createCustomThemeFromPalette(
  PALETTES.find(({ id }) => id === DEFAULT_PALETTE)!,
);

interface Rgb {
  r: number;
  g: number;
  b: number;
}

export type DerivedThemeVariant = PaletteTokens;

export interface DerivedCustomTheme {
  light: DerivedThemeVariant;
  dark: DerivedThemeVariant;
}

export function isHexColor(value: unknown): value is string {
  return typeof value === "string" && HEX_COLOR.test(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeTheme(value: unknown): CustomTheme | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<CustomTheme>;
  if (
    !isThemePalette(candidate.basePalette) ||
    !isHexColor(candidate.accent) ||
    !isHexColor(candidate.tint) ||
    typeof candidate.contrast !== "number" ||
    !Number.isFinite(candidate.contrast)
  ) {
    return null;
  }
  const { light, dark } = PALETTES.find(({ id }) => id === candidate.basePalette)!.tokens;
  const legacy = !("background" in candidate || "darkBackground" in candidate);
  const tint = candidate.tint.toLowerCase();
  const darkTint = isHexColor(candidate.darkTint) ? candidate.darkTint.toLowerCase() : null;

  return {
    basePalette: candidate.basePalette,
    accent: candidate.accent.toLowerCase(),
    darkAccent: isHexColor(candidate.darkAccent)
      ? candidate.darkAccent.toLowerCase()
      : dark.primary.toLowerCase(),
    // Legacy tint defaults were the preset canvas colors.
    tint: legacy && tint === light.background.toLowerCase() ? light.primary.toLowerCase() : tint,
    darkTint:
      darkTint === null || (legacy && darkTint === dark.background.toLowerCase())
        ? dark.primary.toLowerCase()
        : darkTint,
    background: normalizeCustomBackground(candidate.background, "light"),
    darkBackground: normalizeCustomBackground(candidate.darkBackground, "dark"),
    contrast: Math.round(clamp(candidate.contrast, 0, 100)),
  };
}

export function readCustomTheme(): CustomTheme {
  if (typeof window === "undefined") return DEFAULT_CUSTOM_THEME;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CUSTOM_THEME;
    return normalizeTheme(JSON.parse(raw)) ?? DEFAULT_CUSTOM_THEME;
  } catch {
    return DEFAULT_CUSTOM_THEME;
  }
}

export function writeCustomTheme(theme: CustomTheme): void {
  if (typeof window === "undefined") return;
  const normalized = normalizeTheme(theme);
  if (!normalized) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // A failed preference write should not interrupt live theme updates.
  }
}

export function createCustomThemeFromPalette(palette: PaletteMeta): CustomTheme {
  return {
    basePalette: palette.id,
    accent: palette.light.accent.toLowerCase(),
    darkAccent: palette.dark.accent.toLowerCase(),
    tint: palette.tokens.light.primary.toLowerCase(),
    darkTint: palette.tokens.dark.primary.toLowerCase(),
    background: DEFAULT_CANVAS.light,
    darkBackground: DEFAULT_CANVAS.dark,
    contrast: 50,
  };
}

function hexToRgb(hex: string): Rgb {
  return {
    r: Number.parseInt(hex.slice(1, 3), 16),
    g: Number.parseInt(hex.slice(3, 5), 16),
    b: Number.parseInt(hex.slice(5, 7), 16),
  };
}

function rgbToHex({ r, g, b }: Rgb): string {
  const channel = (value: number) =>
    Math.round(clamp(value, 0, 255))
      .toString(16)
      .padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

function mix(first: string, second: string, secondWeight: number): string {
  const firstRgb = hexToRgb(first);
  const secondRgb = hexToRgb(second);
  const weight = clamp(secondWeight, 0, 1);
  return rgbToHex({
    r: firstRgb.r * (1 - weight) + secondRgb.r * weight,
    g: firstRgb.g * (1 - weight) + secondRgb.g * weight,
    b: firstRgb.b * (1 - weight) + secondRgb.b * weight,
  });
}

function luminance(hex: string): number {
  const color = hexToRgb(hex);
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return linear(color.r) * 0.2126 + linear(color.g) * 0.7152 + linear(color.b) * 0.0722;
}

function contrastRatio(first: string, second: string): number {
  const firstLuminance = luminance(first);
  const secondLuminance = luminance(second);
  const lighter = Math.max(firstLuminance, secondLuminance);
  const darker = Math.min(firstLuminance, secondLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function ensureContrast(color: string, background: string, toward: string, minimum = 4.5): string {
  const backgroundLuminance = luminance(background) + 0.05;
  const passes = (candidate: string) => {
    const candidateLuminance = luminance(candidate) + 0.05;
    return toward === "#ffffff"
      ? candidateLuminance / backgroundLuminance >= minimum
      : backgroundLuminance / candidateLuminance >= minimum;
  };
  if (passes(color)) return color;
  let lower = 0;
  let upper = 1;
  let result = toward;
  for (let index = 0; index < 12; index += 1) {
    const weight = (lower + upper) / 2;
    const candidate = mix(color, toward, weight);
    if (passes(candidate)) {
      result = candidate;
      upper = weight;
    } else {
      lower = weight;
    }
  }
  return result;
}

export function normalizeCustomBackground(color: unknown, mode: ThemeMode): string {
  if (!isHexColor(color)) return DEFAULT_CANVAS[mode];
  const hex = color.toLowerCase();
  // Keep the canvas in the resolved mode's luminance range.
  return mode === "dark"
    ? ensureContrast(hex, "#ffffff", "#000000", 10.5)
    : ensureContrast(hex, "#000000", "#ffffff", 15);
}

function readableForeground(background: string): string {
  if (contrastRatio("#111318", background) >= 4.5) return "#111318";
  if (contrastRatio("#ffffff", background) >= 4.5) return "#ffffff";
  return "#000000";
}

function withAlpha(hex: string, alpha: number): string {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const violet = PALETTES.find(({ id }) => id === "violet")!;
const violetSettings = createCustomThemeFromPalette(violet);

function deriveVariant(
  mode: ThemeMode,
  background: string,
  primary: string,
  tint: string,
  contrast: number,
): DerivedThemeVariant {
  const dark = mode === "dark";
  const paper = DEFAULT_CANVAS[mode];
  const ink = dark ? "#ffffff" : "#000000";
  const delta = (contrast - 0.5) * 0.1;
  const surface = (weight: number, shade = 0) => mix(mix(paper, ink, shade), tint, weight + delta);
  const card = surface(dark ? 0.12 : 0.06, dark ? 0.04 : 0);
  const sidebar = surface(dark ? 0.14 : 0.1);
  const secondary = surface(dark ? 0.15 : 0.08, 0.02 + contrast * 0.02);
  const muted = surface(dark ? 0.19 : 0.1, 0.03 + contrast * 0.04);
  const codeBackground = surface(dark ? 0.13 : 0.08, 0.02 + contrast * 0.03);

  // The bar has the strongest tint among the passive workspace surfaces.
  const appBar = surface(0.28);
  const readingSurface = [
    background,
    card,
    sidebar,
    secondary,
    muted,
    codeBackground,
    appBar,
  ].reduce((weakest, candidate) =>
    contrastRatio(ink, candidate) < contrastRatio(ink, weakest) ? candidate : weakest,
  );
  // The starting preset supplies initial controls only. Use the same neutral text for all Custom themes.
  const baseText = violet.tokens[mode].foreground;
  const foreground = ensureContrast(mix(baseText, ink, contrast * 0.55), readingSurface, ink);
  const mutedForeground = ensureContrast(
    mix(foreground, paper, 0.35 - contrast * 0.18),
    readingSurface,
    ink,
  );
  const primaryForeground = readableForeground(primary);
  const ring = ensureContrast(primary, readingSurface, ink, 3);
  const accent = mix(paper, ring, 0.12);
  const accentForeground = ensureContrast(foreground, accent, ink);
  const sidebarActive = mix(sidebar, ring, 0.16);
  const selectionTone = ensureContrast(primary, background, ink, dark ? 3 : 2.5);
  // Limit bright dark-mode washes so white text remains readable on tinted chrome.
  const selection = dark ? ensureContrast(selectionTone, "#ffffff", "#000000", 2.6) : selectionTone;
  const selectionAlpha = dark ? 0.28 : 0.24;
  const border = mix(sidebar, ink, 0.06 + contrast * 0.12);

  return {
    background,
    foreground,
    card,
    cardSolid: card,
    cardForeground: foreground,
    tray: card,
    popover: card,
    popoverForeground: foreground,
    primary,
    primaryForeground,
    link: ensureContrast(primary, readingSurface, ink),
    selectionBackground: withAlpha(selection, selectionAlpha),
    selectionForeground: ensureContrast(
      foreground,
      mix(readingSurface, selection, selectionAlpha),
      ink,
      4.6,
    ),
    secondary,
    secondaryForeground: foreground,
    muted,
    mutedForeground,
    codeBackground,
    accent,
    accentForeground,
    border,
    borderStrong: ensureContrast(mix(sidebar, ink, 0.32 + contrast * 0.28), readingSurface, ink, 3),
    buttonBorder: border,
    input: border,
    ring,
    brandAccent: primary,
    sidebar,
    sidebarForeground: foreground,
    sidebarPrimary: primary,
    sidebarPrimaryForeground: primaryForeground,
    sidebarAccent: accent,
    sidebarAccentForeground: accentForeground,
    sidebarBorder: border,
    sidebarRing: ring,
    sidebarActive,
    sidebarActiveForeground: ensureContrast(foreground, sidebarActive, ink),
    sidebarBackground: sidebar,
    shellBackground: background,
  };
}

function customPaint(theme: CustomTheme) {
  const matchesContrast = theme.contrast === violetSettings.contrast;
  return {
    light:
      matchesContrast &&
      theme.accent === violetSettings.accent &&
      theme.tint === violetSettings.tint &&
      theme.background === violetSettings.background
        ? "violet"
        : "custom",
    dark:
      matchesContrast &&
      theme.darkAccent === violetSettings.darkAccent &&
      theme.darkTint === violetSettings.darkTint &&
      theme.darkBackground === violetSettings.darkBackground
        ? "violet"
        : "custom",
  } as const;
}

function deriveVariants(theme: CustomTheme, paint = customPaint(theme)): DerivedCustomTheme {
  const contrast = theme.contrast / 100;
  return {
    light:
      paint.light === "violet"
        ? violet.tokens.light
        : deriveVariant("light", theme.background, theme.accent, theme.tint, contrast),
    dark:
      paint.dark === "violet"
        ? violet.tokens.dark
        : deriveVariant("dark", theme.darkBackground, theme.darkAccent, theme.darkTint, contrast),
  };
}

export function deriveCustomTheme(theme: CustomTheme): DerivedCustomTheme {
  return deriveVariants(normalizeTheme(theme) ?? DEFAULT_CUSTOM_THEME);
}

export function customThemeSwatches(theme: CustomTheme): {
  light: PaletteSwatch;
  dark: PaletteSwatch;
} {
  const variants = deriveCustomTheme(theme);
  const swatch = (variant: DerivedThemeVariant): PaletteSwatch => ({
    bg: variant.background,
    card: variant.card,
    accent: variant.primary,
    border: variant.border,
    text: variant.foreground,
  });
  return { light: swatch(variants.light), dark: swatch(variants.dark) };
}

export function applyCustomTheme(theme: CustomTheme): void {
  const styleRoot = getStyleRoot();
  if (!styleRoot) return;
  const normalized = normalizeTheme(theme) ?? DEFAULT_CUSTOM_THEME;
  const paint = customPaint(normalized);
  const variants = deriveVariants(normalized, paint);
  setCustomPaint(paint);
  const style = styleRoot.style;
  style.setProperty("--custom-light-canvas", normalized.background);
  style.setProperty("--custom-dark-canvas", normalized.darkBackground);
  style.setProperty("--custom-light-tint", normalized.tint);
  style.setProperty("--custom-dark-tint", normalized.darkTint);
  style.setProperty("--custom-contrast", String(normalized.contrast / 100));
  for (const mode of ["light", "dark"] as const) {
    for (const [key, token] of Object.entries(PALETTE_TOKEN_CSS_NAMES) as [
      keyof DerivedThemeVariant,
      (typeof PALETTE_TOKEN_CSS_NAMES)[keyof typeof PALETTE_TOKEN_CSS_NAMES],
    ][]) {
      style.setProperty(`--custom-${mode}-${token}`, variants[mode][key]);
    }
  }
}
