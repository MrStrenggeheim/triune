# Modified for Triune.
"""Exercise persisted palette and custom theme settings in the built SPA.

The strict browser contract supplies synthetic session and transcript data.
"""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
from typing import Literal

import pytest
from PIL import Image, ImageChops
from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item


def _data_theme(page: Page) -> str | None:
    """The palette applied to ``<html>`` via ``data-theme``, or None when unset."""
    return page.evaluate("() => document.documentElement.getAttribute('data-theme')")


def _stored_palette(page: Page) -> str | None:
    """The persisted palette preference (raw JSON), or None when unset (default)."""
    return page.evaluate("() => window.localStorage.getItem('omnigent:ui-theme-palette')")


def _stored_custom_theme(page: Page) -> dict[str, object] | None:
    """The persisted custom-theme configuration, decoded from localStorage."""
    raw = page.evaluate("() => window.localStorage.getItem('omnigent:custom-theme')")
    return json.loads(raw) if raw else None


def _html_has_dark(page: Page) -> bool:
    """True when the ``dark`` mode class is applied to ``<html>`` (next-themes)."""
    return page.evaluate("() => document.documentElement.classList.contains('dark')")


def _computed_theme_tokens(page: Page) -> dict[str, str]:
    names = [
        "background",
        "card",
        "sidebar",
        "border",
        "ring",
        "brand-accent",
        "link",
        "workspace-appbar",
        "workspace-chrome",
        "workspace-selected",
        "workspace-content",
        "sidebar-active",
        "sidebar-active-foreground",
        "foreground",
        "card-solid",
        "card-foreground",
        "tray",
        "popover",
        "popover-foreground",
        "primary",
        "primary-foreground",
        "selection-background",
        "selection-foreground",
        "secondary",
        "secondary-foreground",
        "muted",
        "muted-foreground",
        "code-bg",
        "accent",
        "accent-foreground",
        "border-strong",
        "button-border",
        "input",
        "sidebar-foreground",
        "sidebar-primary",
        "sidebar-primary-foreground",
        "sidebar-accent",
        "sidebar-accent-foreground",
        "sidebar-border",
        "sidebar-ring",
    ]
    colors = page.evaluate(
        "names => { const probe = document.createElement('div'); "
        "const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; "
        "const context = canvas.getContext('2d'); document.body.append(probe); "
        "const values = Object.fromEntries(names.map(name => { "
        "probe.style.color = `var(--${name})`; context.clearRect(0, 0, 1, 1); "
        "context.fillStyle = getComputedStyle(probe).color; context.fillRect(0, 0, 1, 1); "
        "return [name, Array.from(context.getImageData(0, 0, 1, 1).data).join(',')]; "
        "})); probe.remove(); return values; }",
        names,
    )
    backgrounds = page.evaluate(
        "() => Object.fromEntries([['shell', document.querySelector('.app-shell')], "
        "['conversation-sidebar', document.querySelector('.conversations-sidebar')]]"
        ".map(([name, element]) => { const style = getComputedStyle(element); "
        "return [name, `${style.backgroundColor}|${style.backgroundImage}`]; }))"
    )
    return {**colors, **backgrounds}


def _assert_rounded_track(capture: Path) -> None:
    # Isolate each end from the thumb and any subpixel padding in the crop.
    track = Image.open(capture).convert("RGB")
    background = track.getpixel((0, 0))
    for side in (track, track.transpose(Image.Transpose.FLIP_LEFT_RIGHT)):
        end = side.crop((0, 0, side.width // 4, side.height))
        bounds = ImageChops.difference(end, Image.new("RGB", end.size, background)).getbbox()
        assert bounds
        left, top, right, bottom = bounds
        interior = end.getpixel((right - 1, top))
        corner = end.getpixel((left, top))
        middle = end.getpixel((left, (top + bottom) // 2))
        assert math.dist(corner, background) < math.dist(corner, interior)
        assert math.dist(middle, interior) < math.dist(middle, background)


def _set_contrast(page: Page, value: int) -> None:
    page.get_by_test_id("custom-theme-contrast").evaluate(
        "(element, next) => { "
        "const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; "
        "setter.call(element, String(next)); "
        "element.dispatchEvent(new Event('input', { bubbles: true })); "
        "}",
        value,
    )


def _text_selection_contrast(page: Page) -> list[dict[str, str | float]]:
    """Measure selected text on every chat surface as it is actually painted.

    Each result reports the contrast between the selected text and the
    highlight composited over the surface, and the CIE76 colour difference
    between that highlight and the bare surface (~2 is just noticeable, 8+ is
    clearly distinct). Compositing keeps translucent tints and opaque pairs on
    the same footing.
    """
    return page.evaluate(
        """() => {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            const context = canvas.getContext('2d');
            const probe = document.createElement('div');
            document.body.append(probe);
            const paint = (...layers) => {
                context.clearRect(0, 0, 1, 1);
                for (const layer of layers) {
                    context.fillStyle = layer;
                    context.fillRect(0, 0, 1, 1);
                }
                return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
            };
            const linear = (channel) => {
                const value = channel / 255;
                return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
            };
            const luminance = ([r, g, b]) =>
                0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
            const ratio = (first, second) => {
                const [high, low] = [luminance(first), luminance(second)].sort((a, b) => b - a);
                return (high + 0.05) / (low + 0.05);
            };
            const lab = ([r, g, b]) => {
                const [lr, lg, lb] = [r, g, b].map(linear);
                const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
                const x = f((lr * 0.4124 + lg * 0.3576 + lb * 0.1805) / 0.95047);
                const y = f(lr * 0.2126 + lg * 0.7152 + lb * 0.0722);
                const z = f((lr * 0.0193 + lg * 0.1192 + lb * 0.9505) / 1.08883);
                return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
            };
            const deltaE = (first, second) => {
                const [l1, a1, b1] = lab(first);
                const [l2, a2, b2] = lab(second);
                return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
            };
            probe.style.backgroundColor = 'var(--background)';
            const background = getComputedStyle(probe).backgroundColor;
            try {
                return ['background', 'card', 'card-solid', 'muted', 'code-bg', 'sidebar']
                    .flatMap(surface => {
                        probe.style.backgroundColor = `var(--${surface})`;
                        const surfaceCss = getComputedStyle(probe).backgroundColor;
                        const surfaceColor = paint(background, surfaceCss);
                        return ['span', 'a', 'code', 'textarea'].map(tag => {
                            const text = document.createElement(tag);
                            text.textContent = 'Select this text';
                            text.style.color = 'var(--primary)';
                            probe.append(text);
                            const selection = window.getSelection();
                            if (tag === 'textarea') {
                                text.focus();
                                text.select();
                            } else {
                                const range = document.createRange();
                                range.selectNodeContents(text);
                                selection.removeAllRanges();
                                selection.addRange(range);
                            }
                            const style = getComputedStyle(text, '::selection');
                            const highlight = paint(background, surfaceCss, style.backgroundColor);
                            const result = {
                                surface: `${surface}/${tag}`,
                                textContrast: ratio(paint(style.color), highlight),
                                highlightDeltaE: deltaE(highlight, surfaceColor),
                            };
                            text.remove();
                            return result;
                        });
                    });
            } finally {
                window.getSelection().removeAllRanges();
                probe.remove();
            }
        }"""
    )


def _theme_radiogroup(page: Page) -> Locator:
    """The appearance-mode radiogroup ("Mode"). Matched exactly so it can't also
    resolve the "Color theme" / "Terminal theme" radiogroups, whose cards reuse
    the Light/Dark labels."""
    return page.get_by_role("radiogroup", name="Mode", exact=True)


def _color_theme_select(page: Page) -> Locator:
    """The color-theme dropdown trigger."""
    return page.get_by_test_id("color-theme-select")


def _pick_palette(page: Page, name: str) -> None:
    """Open the color-theme dropdown and choose the option with the given name."""
    _color_theme_select(page).click()
    page.get_by_role("option", name=name).click()


def _preset_palette_names(page: Page) -> list[str]:
    _color_theme_select(page).click()
    options = page.locator('[data-testid^="palette-"]:not([data-testid="palette-custom"])')
    expect(options.first).to_be_visible()
    names = [name.strip() for name in options.all_inner_texts()]
    page.keyboard.press("Escape")
    return names


def _open_appearance(page: Page, base_url: str) -> None:
    """Navigate to the Settings Appearance section, wait for the color-theme dropdown."""
    page.goto(f"{base_url}/settings/appearance")
    expect(_color_theme_select(page)).to_be_visible(timeout=30_000)


@pytest.mark.parametrize(
    ("width", "height", "trigger_top", "side"),
    [(1100, 900, 400, None), (390, 350, 54, "bottom"), (390, 350, 262, "top")],
    ids=["aligned", "below-top-chrome", "above-bottom-chrome"],
)
def test_color_palette_select_stays_inside_native_chrome(
    page: Page,
    chat_session_contract: ChatSessionContract,
    width: int,
    height: int,
    trigger_top: int,
    side: str | None,
) -> None:
    page.set_viewport_size({"width": width, "height": height})
    page.emulate_media(reduced_motion="reduce")
    _open_appearance(page, chat_session_contract.base_url)
    _pick_palette(page, "GitHub")
    trigger = _color_theme_select(page)
    trigger.evaluate(
        """(element, top) => {
          const root = document.documentElement.style;
          root.setProperty('--omnigent-safe-top', '44px');
          root.setProperty('--omnigent-inset-bottom', '44px');
          Object.assign(element.style, {
            position: 'fixed', top: `${top}px`, left: '70px', width: '200px',
          });
        }""",
        trigger_top,
    )
    trigger.press("Enter")
    popup = page.get_by_role("listbox")
    selected = popup.get_by_role("option", name="GitHub")
    expect(popup).to_have_attribute("data-align-trigger", "false" if side else "true")
    if side:
        expect(popup).to_have_attribute("data-side", side)
    expect(selected).to_be_focused()
    expect(selected).to_be_in_viewport()

    bounds = popup.bounding_box()
    anchor = trigger.bounding_box()
    assert bounds is not None and anchor is not None
    assert bounds["y"] >= 44 and bounds["y"] + bounds["height"] <= height - 44
    if side == "bottom":
        assert bounds["y"] >= anchor["y"] + anchor["height"]
    elif side == "top":
        assert bounds["y"] + bounds["height"] <= anchor["y"]
    else:
        option = selected.bounding_box()
        assert option is not None
        assert abs(option["y"] + option["height"] / 2 - (anchor["y"] + anchor["height"] / 2)) <= 2

    page.keyboard.press("ArrowDown")
    expect(popup.get_by_role("option", name="Catppuccin")).to_be_focused()
    page.keyboard.press("End")
    last_option = popup.get_by_role("option").last
    expect(last_option).to_be_focused()
    expect(last_option).to_be_in_viewport()
    if side:
        assert (
            popup.locator("[data-slot=select-viewport]").evaluate("element => element.scrollTop")
            > 0
        )
    page.keyboard.press("Escape")
    expect(popup).to_be_hidden()
    expect(trigger).to_be_focused()
    expect(trigger).to_contain_text("GitHub")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5ead085769bc50"
)
def test_color_palette_applies_persists_and_resets(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    """GitHub survives reload and returning to Muted violet clears the saved key."""
    base_url = chat_session_contract.base_url
    _open_appearance(page, base_url)

    expect(_color_theme_select(page)).to_contain_text("Muted violet")
    assert _data_theme(page) == "violet"
    assert _stored_palette(page) is None, "expected no persisted palette on a fresh load"

    # → GitHub: the data-theme attribute lands on <html> and the choice persists.
    _pick_palette(page, "GitHub")
    expect(_color_theme_select(page)).to_contain_text("GitHub")
    assert _data_theme(page) == "github", "data-theme=github not set after selecting GitHub"
    assert _stored_palette(page) == '"github"'

    # Reload: the saved palette is re-applied before first paint (main.tsx), so
    # <html> still carries data-theme=github and the trigger stays on GitHub.
    page.reload()
    expect(_color_theme_select(page)).to_be_visible(timeout=30_000)
    assert _data_theme(page) == "github", "saved palette not re-applied after reload"
    expect(_color_theme_select(page)).to_contain_text("GitHub")

    _pick_palette(page, "Muted violet")
    expect(_color_theme_select(page)).to_contain_text("Muted violet")
    assert _data_theme(page) == "violet"
    assert _stored_palette(page) is None, "the palette key was not cleared for the default"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-423e3f305dd894"
)
def test_color_palette_composes_with_dark_mode(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    """The palette (``data-theme``) and light/dark mode (``dark`` class) coexist.

    They are independent axes, so a palette + Dark mode leaves <html> carrying
    both the ``data-theme`` attribute and the ``dark`` class at once.
    """
    # Pin a light OS so Dark is an explicit, observable change.
    page.emulate_media(color_scheme="light")

    base_url = chat_session_contract.base_url
    _open_appearance(page, base_url)

    # Pick a palette (dropdown), then Dark mode (radiogroup) — independent axes.
    _pick_palette(page, "Catppuccin")

    dark = _theme_radiogroup(page).get_by_role("radio", name="Dark")
    dark.click()
    expect(dark).to_have_attribute("aria-checked", "true")

    # Both axes are live on <html> simultaneously.
    assert _data_theme(page) == "catppuccin", "palette override lost when switching to Dark"
    assert _html_has_dark(page), "dark class missing — the palette should compose with dark mode"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-da723166fbf7b1"
)
def test_solarized_dark_uses_canonical_canvas(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    """Solarized is selectable and applies its canonical dark surface colors."""
    page.emulate_media(color_scheme="light")
    base_url = chat_session_contract.base_url
    _open_appearance(page, base_url)

    _pick_palette(page, "Solarized")
    dark = _theme_radiogroup(page).get_by_role("radio", name="Dark")
    dark.click()
    expect(dark).to_have_attribute("aria-checked", "true")

    assert _data_theme(page) == "solarized"
    assert _stored_palette(page) == '"solarized"'
    tokens = page.evaluate(
        "() => { const style = getComputedStyle(document.documentElement); "
        "return Object.fromEntries(['background', 'card', 'primary'].map(name => "
        "[name, style.getPropertyValue(`--${name}`).trim()])); }"
    )
    assert tokens == {
        "background": "#002b36",
        "card": "#073642",
        "primary": "#268bd2",
    }

    page.reload()
    expect(_color_theme_select(page)).to_contain_text("Solarized")
    assert _data_theme(page) == "solarized"
    assert _html_has_dark(page)


@pytest.mark.parametrize(("mode", "width"), [("light", 1280), ("dark", 390)])
def test_palette_icons_preview_the_applied_accent(
    page: Page,
    chat_session_contract: ChatSessionContract,
    mode: Literal["light", "dark"],
    width: int,
) -> None:
    page.set_viewport_size({"width": width, "height": 844})
    page.emulate_media(color_scheme=mode)
    _open_appearance(page, chat_session_contract.base_url)
    trigger = _color_theme_select(page)
    chip = "span[aria-hidden] > span"
    for name in [*_preset_palette_names(page), "Custom"]:
        trigger.press("Enter")
        option = page.get_by_role("option", name=name, exact=True)
        expect(option.locator(chip)).to_be_visible()
        preview = option.locator(chip).evaluate("dot => getComputedStyle(dot).backgroundColor")
        option.click()
        expect(trigger).to_contain_text(name)
        expect(trigger.locator(chip)).to_have_css("background-color", preview)
        accent = page.get_by_test_id("custom-theme-accent-trigger").locator("span[aria-hidden]")
        expect(accent).to_have_css("background-color", preview)
        applied = page.evaluate("""() => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--brand-accent)';
            document.body.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
        }""")
        assert preview == applied, f"{mode} {name}"
    expect(page.get_by_role("switch", name="Translucent sidebars")).to_have_count(0)


def _edit_theme_color(page: Page, role: str, value: str) -> None:
    page.get_by_test_id(f"custom-theme-{role}-trigger").click()
    page.get_by_test_id(f"custom-theme-{role}-input").fill(value)
    page.keyboard.press("Escape")
    expect(page.get_by_test_id(f"custom-theme-{role}-trigger")).to_contain_text(value.upper())


def _surface_paint(surface: Locator) -> dict:
    """Resolve computed colors through the browser, including mixed-color shadows."""
    return surface.evaluate(
        r"""async el => {
            const s = getComputedStyle(el);
            for (const animation of el.getAnimations()) await animation.finished;
            const pixel = document.createElement('canvas').getContext('2d');
            const paint = color => {
                pixel.clearRect(0, 0, 1, 1);
                pixel.fillStyle = color;
                pixel.fillRect(0, 0, 1, 1);
                return Array.from(pixel.getImageData(0, 0, 1, 1).data);
            };
            const layers = [];
            const geometry = s.boxShadow.replace(/[a-z]+\([^)]+\)/gi, color => {
                const rgba = paint(color);
                if (rgba[3]) layers.push(rgba);
                return 'color';
            });
            return {
                layers, geometry, border: paint(s.borderTopColor), fill: paint(s.backgroundColor),
                // Custom can adjust the chosen accent for contrast against the reading surface.
                focusColor: paint(getComputedStyle(document.documentElement)
                    .getPropertyValue('--focus-color')),
                outline: s.outlineStyle === 'none' ? null : {
                    width: parseFloat(s.outlineWidth), offset: parseFloat(s.outlineOffset),
                    color: paint(s.outlineColor), solid: s.outlineStyle === 'solid',
                },
            };
        }"""
    )


def _assert_stronger_shadow(soft: dict, strong: dict) -> None:
    assert soft["geometry"] == strong["geometry"]
    assert soft["layers"] and strong["layers"]
    for low, high in zip(soft["layers"], strong["layers"], strict=True):
        assert high[3] > low[3], (low, high)


@pytest.mark.parametrize("mode", ["light", "dark"])
def test_custom_matches_muted_violet(
    page: Page,
    chat_session_contract: ChatSessionContract,
    mode: Literal["light", "dark"],
) -> None:
    """Both bases reproduce violet at 50 and the same Custom colors at 51."""
    chat = chat_session_contract
    page.emulate_media(color_scheme=mode, reduced_motion="reduce")
    _open_appearance(page, chat.base_url)
    roles = {
        role: page.get_by_test_id(f"custom-theme-{role}-trigger")
        for role in ("accent", "tint", "background")
    }
    colors = {role: trigger.inner_text().strip() for role, trigger in roles.items()}
    contrast = page.get_by_test_id("custom-theme-contrast")
    midpoint = int(contrast.input_value())

    def paint() -> dict:
        trigger = _color_theme_select(page)
        trigger.press("Shift+Tab")
        page.keyboard.press("Tab")
        expect(trigger).to_be_focused()
        outline = _surface_paint(trigger)["outline"]
        assert outline
        page.goto(chat.url)
        sidebar = page.locator("aside.conversations-sidebar:visible")
        expect(sidebar).to_be_visible()
        return {
            **_computed_theme_tokens(page),
            "keyboard-focus": outline["color"],
            "visible-sidebar": _surface_paint(sidebar)["fill"],
            "app-bar": _surface_paint(page.locator(".workbench-app-bar"))["fill"],
        }

    assert _data_theme(page) == "violet"
    assert _html_has_dark(page) == (mode == "dark")
    reference = paint()
    assert midpoint == 50
    at_51 = {}
    for base, palette_id in (("Muted violet", "violet"), ("GitHub", "github")):
        _open_appearance(page, chat.base_url)
        _pick_palette(page, base)
        _set_contrast(page, 51)
        for role, value in colors.items():
            if roles[role].inner_text().strip() != value:
                _edit_theme_color(page, role, value)
        expect(_color_theme_select(page)).to_contain_text("Custom")
        expect(contrast).to_have_value("51")
        for role, value in colors.items():
            expect(roles[role]).to_have_text(value)
        at_51[base] = paint()
        assert _data_theme(page) == "custom"
        saved = _stored_custom_theme(page)
        assert saved and saved["basePalette"] == palette_id

        _open_appearance(page, chat.base_url)
        _set_contrast(page, midpoint)
        expect(_color_theme_select(page)).to_contain_text("Custom")
        expect(contrast).to_have_value(str(midpoint))
        assert paint() == reference
        assert _stored_palette(page) == '"custom"'
    assert at_51["Muted violet"] == at_51["GitHub"]


@pytest.mark.parametrize("mode", ["light", "dark"])
def test_settings_keyboard_focus(
    page: Page, chat_session_contract: ChatSessionContract, mode: Literal["light", "dark"]
) -> None:
    """Tab to the hue rail and ordinary controls without adding a second focus cue."""
    page.emulate_media(color_scheme=mode, reduced_motion="reduce")
    _open_appearance(page, chat_session_contract.base_url)
    _edit_theme_color(page, "accent", "#2563eb")

    def check_tab(control: Locator, *, switch: bool = False) -> None:
        control.focus()
        page.keyboard.press("Shift+Tab")
        expect(control).not_to_be_focused()
        rest = _surface_paint(control)
        page.keyboard.press("Tab")
        expect(control).to_be_focused()
        focused = _surface_paint(control)
        ring = focused["outline"]
        assert ring and ring["solid"] and (ring["width"], ring["offset"]) == (2, -2)
        red, green, blue, alpha = ring["color"]
        assert alpha == pytest.approx(204, abs=1)
        if switch:
            # The inset overlaps the track. Measure the translucent ink against that fill.
            def luminance(rgb: list[float]) -> float:
                total = 0.0
                for channel, weight in zip(rgb, (0.2126, 0.7152, 0.0722), strict=True):
                    c = channel / 255
                    total += weight * (c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
                return total

            track = focused["fill"][:3]
            edge = [
                base + (ink - base) * alpha / 255
                for ink, base in zip((red, green, blue), track, strict=True)
            ]
            low, high = sorted((luminance(track), luminance(edge)))
            assert (high + 0.05) / (low + 0.05) >= 3, (track, edge)
        else:
            assert [red, green, blue] == pytest.approx(rest["focusColor"][:3], abs=1)
        assert focused["layers"] == rest["layers"]
        assert focused["border"] == rest["border"]

    check_tab(page.get_by_test_id("settings-nav-appearance"))
    toggle = page.get_by_test_id("hide-unconfigured-harnesses-toggle")
    expect(toggle).not_to_be_checked()
    check_tab(toggle, switch=True)
    page.keyboard.press("Space")
    expect(toggle).to_be_checked()
    check_tab(toggle, switch=True)
    check_tab(page.get_by_test_id("custom-theme-contrast"))
    check_tab(_color_theme_select(page))
    trigger = page.get_by_test_id("custom-theme-accent-trigger")
    check_tab(trigger)
    page.keyboard.press("Enter")
    check_tab(page.get_by_test_id("custom-theme-accent-hue"))
    page.keyboard.press("Escape")
    expect(trigger).to_be_focused()


@pytest.mark.parametrize("mode", ["light", "dark"])
def test_settings_input_focus_and_dialog_elevation(
    page: Page, chat_session_contract: ChatSessionContract, mode: Literal["light", "dark"]
) -> None:
    """Editing lights the whole stepper once. Contrast scales halo and dialog strength."""
    page.emulate_media(color_scheme=mode, reduced_motion="reduce")
    _open_appearance(page, chat_session_contract.base_url)
    _edit_theme_color(page, "accent", "#2563eb")
    stepper = page.get_by_role("group", name="Interface font size", exact=True)
    number = page.get_by_test_id("ui-font-size-input")
    font = page.get_by_test_id("ui-font-family-input")
    reset = page.get_by_test_id("reset-appearance-button")
    halos, elevations = [], []
    for key in ("Home", "End"):
        page.get_by_test_id("custom-theme-contrast").press(key)
        rest = _surface_paint(stepper)
        page.get_by_test_id("ui-font-size-dec").press("Tab")
        expect(number).to_be_focused()
        editing = _surface_paint(stepper)
        inner = _surface_paint(number)
        assert not inner["outline"] and not inner["layers"]
        assert not editing["outline"]
        assert editing["border"] == rest["focusColor"] != rest["border"]
        (halo,) = editing["layers"]
        assert (min(halo[:3]) > 128) if mode == "dark" else (max(halo[:3]) < 128)
        halos.append(editing)
        page.keyboard.press("Tab")
        increase = page.get_by_test_id("ui-font-size-inc")
        expect(increase).to_be_focused()
        assert _surface_paint(increase)["outline"]
        assert _surface_paint(stepper) == rest

        font.focus()
        page.keyboard.press("Shift+Tab")
        page.keyboard.press("Tab")
        expect(font).to_be_focused()
        field = _surface_paint(font)
        assert not field["outline"] and field["border"] == editing["border"]
        assert field["layers"] == editing["layers"]

        reset.press("Enter")
        dialog = page.get_by_role("dialog")
        expect(dialog).to_be_visible()
        elevation = _surface_paint(dialog)
        assert any(layer[:3] == [0, 0, 0] for layer in elevation["layers"])
        assert any(min(layer[:3]) > 128 for layer in elevation["layers"]) == (mode == "dark")
        elevations.append(elevation)
        page.keyboard.press("Escape")
        expect(reset).to_be_focused()
    _assert_stronger_shadow(*halos)
    _assert_stronger_shadow(*elevations)


def _chat_theme_paint(page: Page, url: str, capture: Path | None = None) -> dict:
    page.goto(url, wait_until="domcontentloaded")
    prompt = page.get_by_test_id("message-bubble").filter(has_text="Which train works?")
    expect(prompt).to_be_visible(timeout=30_000)
    draft = page.get_by_label("Message the agent", exact=True)
    draft.fill("Add a stop.")
    expect(draft).to_be_focused()
    send = page.get_by_role("button", name="Send", exact=True)
    expect(send).to_be_enabled()
    toolbar = page.locator(".workbench-app-bar")
    shelf = page.get_by_test_id("composer-attention-shelf")
    composer = page.locator("[data-composer-card]:visible")
    for surface in (toolbar, shelf, composer):
        expect(surface).to_be_visible()
    expect(composer).not_to_have_css("box-shadow", "none")

    shadow = _surface_paint(composer)
    paint = prompt.evaluate(
        """async bubble => {
            const read = selector => getComputedStyle(document.querySelector(selector));
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            const pixel = canvas.getContext('2d');
            const paint = (...colors) => {
                pixel.clearRect(0, 0, 1, 1);
                for (const color of colors) {
                    pixel.fillStyle = color;
                    pixel.fillRect(0, 0, 1, 1);
                }
                return Array.from(pixel.getImageData(0, 0, 1, 1).data);
            };
            const luminance = ([r, g, b]) => [r, g, b].reduce((sum, channel, index) => {
                const value = channel / 255;
                const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
                return sum + linear * [0.2126, 0.7152, 0.0722][index];
            }, 0);
            const contrast = (foreground, background) => {
                const [high, low] = [foreground, background].map(luminance).sort((a, b) => b - a);
                return (high + 0.05) / (low + 0.05);
            };
            const composer = document.querySelector('[data-composer-card]');
            for (const animation of composer.getAnimations()) await animation.finished;
            const composerStyle = getComputedStyle(composer);
            const {width, height} = composer.getBoundingClientRect();
            const focusedFill = paint(composerStyle.backgroundColor);
            const focusedStroke = paint(composerStyle.borderTopColor);
            composer.querySelector('textarea').blur();
            for (const animation of composer.getAnimations()) await animation.finished;
            const shelf = document.querySelector('[data-testid=composer-attention-shelf]')
                .closest('.composer-shelf-content');
            const content = bubble.querySelector('[data-slot=message-content]');
            const text = content.querySelector('p') ?? content;
            const bubbleColor = getComputedStyle(content).backgroundColor;
            const range = document.createRange();
            range.selectNodeContents(text);
            window.getSelection().removeAllRanges();
            window.getSelection().addRange(range);
            const selection = getComputedStyle(text, '::selection');
            const highlight = paint(bubbleColor, selection.backgroundColor);
            const canvasSurface = getComputedStyle(bubble.closest('[role=tabpanel]'));
            return {
                canvas: paint(canvasSurface.backgroundColor),
                canvasImage: canvasSurface.backgroundImage,
                appbar: paint(read('.workbench-app-bar').backgroundColor),
                shelf: paint(getComputedStyle(shelf).backgroundColor),
                bubble: paint(bubbleColor),
                primary: paint(read('button[aria-label="Send"]').backgroundColor),
                activeTab: read('.dock-tab-group:has([role=tab][aria-selected=true])').boxShadow,
                selection: paint(selection.backgroundColor),
                selectionContrast: contrast(paint(selection.color), highlight),
                bubbleContrast: contrast(paint(getComputedStyle(text).color), paint(bubbleColor)),
                composerFill: paint(composerStyle.backgroundColor),
                focusedFill,
                focusedStroke,
                stroke: paint(composerStyle.borderTopColor),
                strokeWidth: composerStyle.borderTopWidth,
                width, height,
            };
        }"""
    )
    paint["shadow"] = shadow
    if capture is not None:
        page.screenshot(path=capture, animations="disabled")

    sidebar = page.locator("aside.conversations-sidebar:visible")
    toggle = toolbar.get_by_role("button", name="Open navigation", exact=True)
    navigation_was_closed = toggle.is_visible()
    if navigation_was_closed:
        toggle.click()
    expect(sidebar).to_be_visible()
    paint["sidebar"] = sidebar.evaluate("element => getComputedStyle(element).backgroundColor")
    if capture is not None and navigation_was_closed:
        page.screenshot(
            path=capture.with_stem(f"{capture.stem}-navigation"), animations="disabled"
        )
    return paint


@pytest.mark.parametrize(
    ("mode", "background"),
    [("light", "#ffffff"), ("light", "#fff6e6"), ("dark", "#18181b")],
    ids=["light", "light-custom-background", "dark"],
)
def test_custom_theme_inbox_and_selection_surfaces(
    page: Page,
    chat_session_contract: ChatSessionContract,
    output_path: str,
    mode: Literal["light", "dark"],
    background: str,
) -> None:
    """Inbox and selection surfaces follow Background while the app bar retains its tint."""
    chat = chat_session_contract
    page.emulate_media(color_scheme=mode, reduced_motion="reduce")
    theme = {"basePalette": "violet", "accent": "#68518b", "tint": "#68518b", "contrast": 50}
    theme["darkBackground" if mode == "dark" else "background"] = background
    page.add_init_script(f"""
        localStorage.setItem('omnigent:ui-theme-palette', '"custom"');
        localStorage.setItem('omnigent:custom-theme', JSON.stringify({json.dumps(theme)}));
    """)
    chat.contract.json(f"/v1/sessions/{chat.session_id}/comments", [])
    chat.contract.json(
        "/v1/context-references/chats", {"data": [], "has_more": False, "next_cursor": None}
    )
    chat.update_session(
        status="awaiting_input",
        pending_elicitations_count=1,
        pending_elicitations=[
            {
                "elicitation_id": "branch",
                "params": {
                    "mode": "form",
                    "message": "Choose branch",
                    "requestedSchema": {
                        "type": "object",
                        "properties": {"branch": {"type": "string"}},
                    },
                },
            }
        ],
    )

    def capture(surface: Locator, name: str) -> list[int]:
        expect(surface).to_be_visible()
        surface.screenshot(path=Path(output_path) / f"{name}.png", animations="disabled")
        return _surface_paint(surface)["fill"]

    page.goto(chat.base_url + "/inbox")
    card = capture(page.get_by_test_id("inbox-item"), "inbox")
    chat.update_session(status="idle", pending_elicitations_count=0, pending_elicitations=[])
    chat.set_items(
        [message_item("answer", "assistant", "Use the main branch.", response_id="turn")]
    )
    page.goto(chat.url)
    answer = page.get_by_text("Use the main branch.", exact=True)
    answer.evaluate("el => window.getSelection().selectAllChildren(el)")
    menu = page.get_by_role("menu", name="Selected text")
    for action in ("Reply", "Ask subchat…", "Send to…"):
        expect(menu.get_by_role("menuitem", name=action)).to_be_visible()
    toolbar = capture(menu, "selection")
    menu.get_by_role("menuitem", name="Send to…").click()
    picker = capture(page.get_by_role("dialog", name="Send to"), "send-to")

    expected = [*bytes.fromhex(background[1:]), 255]
    canvas = page.get_by_role("tabpanel").filter(has=answer)
    assert _surface_paint(canvas)["fill"] == expected
    assert _surface_paint(page.locator(".workbench-app-bar"))["fill"] == (
        [46, 40, 58, 255] if mode == "dark" else [213, 206, 223, 255]
    )
    for surface, fill in (("Inbox", card), ("Selected text", toolbar), ("Send to", picker)):
        assert fill == expected, surface


@pytest.mark.parametrize(
    ("width", "mode", "background", "canvas"),
    [
        (1280, "light", "#fff6e6", [255, 246, 230, 255]),
        pytest.param(
            390,
            "dark",
            "#101f31",
            [16, 31, 49, 255],
            marks=pytest.mark.browser_context_args(has_touch=True),
        ),
    ],
    ids=["desktop-light", "phone-dark"],
)
def test_guided_custom_theme_applies_to_both_modes_and_persists(
    page: Page,
    chat_session_contract: ChatSessionContract,
    output_path: str,
    width: int,
    mode: Literal["light", "dark"],
    background: str,
    canvas: list[int],
) -> None:
    """Color roles stay independent as a saved theme moves between modes."""
    base_url, chat_url = chat_session_contract.base_url, chat_session_contract.url
    evidence = Path(output_path)
    chat_session_contract.update_session(
        todos=[{"content": "Check train times", "status": "in_progress", "activeForm": "Checking"}]
    )
    chat_session_contract.set_items(
        [
            message_item("theme-reply", "assistant", "Take the 9:10.", response_id="theme-turn"),
            message_item("theme-prompt", "user", "Which train works?", response_id="theme-turn"),
        ]
    )
    page.set_viewport_size({"width": width, "height": 844})
    page.emulate_media(color_scheme=mode, reduced_motion="reduce")
    _open_appearance(page, base_url)
    _pick_palette(page, "GitHub")
    stock = _chat_theme_paint(page, chat_url, evidence / "preset.png")

    _open_appearance(page, base_url)
    slider = page.get_by_test_id("custom-theme-contrast")
    expect(slider).to_have_value("50")
    _edit_theme_color(page, "background", background)
    expect(_color_theme_select(page)).to_contain_text("Custom")
    backdrop = _chat_theme_paint(page, chat_url)
    assert backdrop["canvas"] == canvas != stock["canvas"]
    assert backdrop["canvasImage"] == "none"

    _open_appearance(page, base_url)
    _edit_theme_color(page, "accent", "#2563eb")
    accent = _chat_theme_paint(page, chat_url)
    for surface in ("canvas", "appbar", "sidebar", "shelf", "bubble"):
        assert accent[surface] == backdrop[surface], surface
    assert accent["primary"] == [37, 99, 235, 255] != backdrop["primary"]
    assert accent["selection"] != backdrop["selection"]
    assert accent["focusedStroke"] == backdrop["focusedStroke"]
    assert accent["activeTab"] != backdrop["activeTab"]

    _open_appearance(page, base_url)
    _edit_theme_color(page, "tint", "#d68539")
    tinted = _chat_theme_paint(page, chat_url)
    for surface in ("appbar", "sidebar", "shelf", "bubble"):
        assert tinted[surface] != accent[surface], surface
    for surface in ("canvas", "primary", "selection"):
        assert tinted[surface] == accent[surface], surface

    _open_appearance(page, base_url)
    expect(slider).to_have_value("50")
    slider.screenshot(path=evidence / "contrast.png", animations="disabled", scale="css")
    _assert_rounded_track(evidence / "contrast.png")
    hit_height = 44 if width == 390 else 32
    assert slider.evaluate("el => el.getBoundingClientRect().height") == hit_height
    for offset in (1, hit_height - 1):
        slider.click(position={"x": 40, "y": offset}, trial=True)
    slider.press("Home")
    expect(slider).to_have_value("0")
    soft = _chat_theme_paint(page, chat_url)
    _open_appearance(page, base_url)
    slider.press("End")
    expect(slider).to_have_value("100")
    page.get_by_text("Color theme", exact=True).evaluate(
        "label => label.scrollIntoView({block: 'start'})"
    )
    page.screenshot(path=evidence / "settings.png", animations="disabled")
    strong = _chat_theme_paint(page, chat_url, evidence / "custom.png")
    for surface in ("appbar", "sidebar", "shelf", "bubble", "stroke"):
        assert strong[surface] != soft[surface], surface
    for property_name in ("canvas", "width", "height", "strokeWidth"):
        assert strong[property_name] == soft[property_name], property_name
    _assert_stronger_shadow(soft["shadow"], strong["shadow"])
    for state in (backdrop, accent, tinted, soft, strong):
        assert state["focusedFill"] == state["composerFill"] == state["canvas"]
        assert state["bubbleContrast"] >= 4.5, state
        assert state["selectionContrast"] >= 4.5, state
        assert all(state[surface][3] == 255 for surface in ("appbar", "shelf", "bubble")), state

    _open_appearance(page, base_url)
    other_mode = "Dark" if mode == "light" else "Light"
    _theme_radiogroup(page).get_by_role("radio", name=other_mode).click()
    page.reload()
    expect(_theme_radiogroup(page).get_by_role("radio", name=other_mode)).to_have_attribute(
        "aria-checked", "true"
    )
    expect(_color_theme_select(page)).to_contain_text("Custom")
    for role, value in (("accent", "#2563EB"), ("tint", "#D68539")):
        expect(page.get_by_test_id(f"custom-theme-{role}-trigger")).to_contain_text(value)
    expect(slider).to_have_value("100")
    other_canvas = [24, 24, 27, 255] if mode == "light" else [255, 255, 255, 255]
    assert _chat_theme_paint(page, chat_url)["canvas"] == other_canvas

    _open_appearance(page, base_url)
    _theme_radiogroup(page).get_by_role("radio", name=mode.title()).click()
    page.reload()
    expect(page.get_by_test_id("custom-theme-background-trigger")).to_contain_text(
        background.upper()
    )
    assert _chat_theme_paint(page, chat_url) == strong

    _open_appearance(page, base_url)
    _pick_palette(page, "GitHub")
    expect(slider).to_have_value("50")
    assert _chat_theme_paint(page, chat_url) == stock


def test_legacy_custom_theme_colors_survive_reload(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    page.emulate_media(color_scheme="light")
    _open_appearance(page, chat_session_contract.base_url)
    page.evaluate("""() => {
        localStorage.setItem('omnigent:ui-theme-palette', '"custom"');
        localStorage.setItem('omnigent:custom-theme', JSON.stringify({
            basePalette: 'github', accent: '#235cad', darkAccent: '#58a6ff',
            tint: '#d68539', darkTint: '#30796a', contrast: 62, translucentSidebar: true,
        }));
    }""")
    page.reload()
    expect(_color_theme_select(page)).to_contain_text("Custom")
    expect(page.get_by_test_id("custom-theme-contrast")).to_have_value("62")
    for mode, colors in (
        ("Light", {"accent": "#235CAD", "tint": "#D68539", "background": "#FFFFFF"}),
        ("Dark", {"accent": "#58A6FF", "tint": "#30796A", "background": "#18181B"}),
    ):
        _theme_radiogroup(page).get_by_role("radio", name=mode).click()
        for role, value in colors.items():
            expect(page.get_by_test_id(f"custom-theme-{role}-trigger")).to_contain_text(value)
    expect(page.get_by_role("switch", name="Translucent sidebars")).to_have_count(0)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ab15a0505a726a"
)
def test_contrast_round_trip_restores_custom_midpoint(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    page.emulate_media(color_scheme="light")
    base_url = chat_session_contract.base_url
    _open_appearance(page, base_url)

    for mode in ["Light", "Dark"]:
        _theme_radiogroup(page).get_by_role("radio", name=mode).click()
        for palette in _preset_palette_names(page):
            _pick_palette(page, palette)
            _set_contrast(page, 53)
            _set_contrast(page, 50)
            before = _computed_theme_tokens(page)
            _set_contrast(page, 100)
            assert _computed_theme_tokens(page) != before, (
                f"{mode} {palette} contrast had no effect"
            )
            _set_contrast(page, 50)

            expect(_color_theme_select(page)).to_contain_text("Custom")
            assert _computed_theme_tokens(page) == before, f"{mode} {palette} did not round-trip"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e9229f1b4ddee4"
)
def test_text_selection_stands_out_in_every_palette(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    page.emulate_media(color_scheme="light")
    base_url = chat_session_contract.base_url
    _open_appearance(page, base_url)

    for mode in ["Light", "Dark"]:
        _theme_radiogroup(page).get_by_role("radio", name=mode).click()
        for palette in _preset_palette_names(page):
            _pick_palette(page, palette)
            for custom in [False, True]:
                if custom:
                    _set_contrast(page, 100)
                    expect(_color_theme_select(page)).to_contain_text("Custom")
                for result in _text_selection_contrast(page):
                    context = f"{mode} {palette} custom={custom} {result['surface']}: {result}"
                    assert result["textContrast"] >= 4.5, context
                    assert result["highlightDeltaE"] >= 8, context


def test_custom_theme_colors_can_be_randomized(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    """Randomizing accent and tint updates the picker and persisted theme."""
    base_url = chat_session_contract.base_url
    _open_appearance(page, base_url)
    # The color popover animates in and Floating UI repositions it on mount,
    # which can leave its controls briefly unstable / remounting on a loaded
    # runner — a click racing that enter transition flakes with "element is not
    # stable" / "detached from the DOM". Kill transitions/animations so the
    # popover is clickable the instant it mounts.
    page.add_style_tag(
        content="*, *::before, *::after "
        "{ animation: none !important; transition: none !important; }"
    )
    page.evaluate("Math.random = () => 0.5")

    for test_id in ["custom-theme-accent", "custom-theme-tint"]:
        page.get_by_test_id(f"{test_id}-trigger").click()
        # Wait for the popover to fully mount (its hex input is visible) before
        # clicking randomize, so the click can't land on a not-yet-settled node.
        expect(page.get_by_test_id(f"{test_id}-input")).to_be_visible()
        page.get_by_test_id(f"{test_id}-randomize").click()
        expect(page.get_by_test_id(f"{test_id}-input")).to_have_value("#3AD2D2")
        page.keyboard.press("Escape")

    expect(_color_theme_select(page)).to_contain_text("Custom")
    assert _data_theme(page) == "custom"
    assert _stored_palette(page) == '"custom"'
    stored = _stored_custom_theme(page)
    assert stored is not None
    assert stored["accent"] == "#3ad2d2"
    assert stored["tint"] == "#3ad2d2"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2584f91b75da06"
)
def test_selected_text_and_native_controls_follow_the_app_accent(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    """The browser paints the chosen primary tint over readable selected text."""
    base_url, session_id = chat_session_contract.base_url, chat_session_contract.session_id
    chat_session_contract.set_items(
        [
            message_item(
                "theme-reply", "assistant", "Select this reply.", response_id="theme-turn"
            ),
            message_item("theme-prompt", "user", "Hello", response_id="theme-turn"),
        ]
    )
    _open_appearance(page, base_url)
    _pick_palette(page, "Omnigent")
    for mode in ["Light", "Dark"]:
        _open_appearance(page, base_url)
        _theme_radiogroup(page).get_by_role("radio", name=mode).click()
        page.goto(f"{base_url}/c/{session_id}", wait_until="domcontentloaded")
        bubble = page.get_by_test_id("message-bubble").filter(has_text="Select this reply.").first
        expect(bubble).to_be_visible(timeout=30_000)
        actual, expected = bubble.evaluate(
            """el => {
                const target = el.querySelector('p') ?? el;
                const range = document.createRange();
                range.selectNodeContents(target);
                const selection = window.getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
                const style = getComputedStyle(target, '::selection');
                const control = document.createElement('input');
                control.type = 'checkbox';
                target.append(control);
                control.style.backgroundColor =
                    'color-mix(in srgb, var(--primary) 24%, transparent)';
                control.style.color = 'var(--selection-foreground)';
                const reference = getComputedStyle(control);
                const actual = [style.backgroundColor, style.color, reference.accentColor];
                const expected = [reference.backgroundColor, reference.color];
                control.style.color = 'var(--primary)';
                expected.push(reference.color);
                control.remove();
                return [actual, expected];
            }"""
        )
        assert actual == expected, mode
