# Modified for Triune.
"""Browser contract: the Appearance color-palette picker skins the app and persists.

Alongside the light/dark **mode** tiles, ``AppearanceSection``
(``pages/SettingsPage.tsx``) renders a "Color theme" dropdown (a shadcn
``Select``) — one option per palette (Omnigent, Dracula, GitHub, Catppuccin,
Gruvbox, Solarized, Nord). Choosing one calls ``applyThemePalette``
(``lib/themePalette.ts``), which sets ``data-theme`` on ``<html>`` and persists the id to
``localStorage["omnigent:ui-theme-palette"]``. The default "Omnigent" palette
carries no override, so choosing it removes the attribute and clears the key.

The palette axis is orthogonal to the light/dark class next-themes toggles, so
``data-theme`` and the ``dark`` class coexist on ``<html>``. On reload the saved
palette is re-applied before first paint (``main.tsx``), so the skin survives a
refresh with no flash.

The strict browser contract supplies session and transcript data. All checks
exercise the real SPA without starting an Omnigent server or runner.
"""

from __future__ import annotations

import json
import os
from typing import Literal

import pytest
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
    """Selecting a palette skins ``<html>`` + persists; the default clears it.

    Fresh load is the default "Omnigent" (its name shown, nothing stored, no
    ``data-theme``). Picking GitHub sets ``data-theme="github"`` and persists it —
    and survives a reload (re-applied at boot). Returning to Omnigent removes the
    attribute and clears the stored key.
    """
    base_url = chat_session_contract.base_url
    _open_appearance(page, base_url)

    # Fresh context → default "Omnigent": the trigger shows it, no override, and
    # nothing persisted.
    expect(_color_theme_select(page)).to_contain_text("Omnigent")
    assert _data_theme(page) is None, "expected no data-theme override on a fresh load"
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

    # → back to Omnigent (the default): the override is removed and the stored
    # key cleared, since the default reverts to the base brand tokens.
    _pick_palette(page, "Omnigent")
    expect(_color_theme_select(page)).to_contain_text("Omnigent")
    assert _data_theme(page) is None, "<html> kept data-theme after returning to Omnigent"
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


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a4e0d227a27ea1"
)
def test_guided_custom_theme_applies_to_both_modes_and_persists(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    """Editing a preset creates one custom configuration with light/dark variants."""
    page.emulate_media(color_scheme="light")
    _open_appearance(page, chat_session_contract.base_url)

    _pick_palette(page, "GitHub")
    page.get_by_test_id("custom-theme-accent-trigger").click()
    accent = page.get_by_test_id("custom-theme-accent-input")
    expect(accent).to_have_value("#1F883D")
    accent.fill("#2563eb")

    expect(_color_theme_select(page)).to_contain_text("Custom")
    assert _data_theme(page) == "custom"
    assert _stored_palette(page) == '"custom"'
    stored = _stored_custom_theme(page)
    assert stored is not None
    assert stored["basePalette"] == "github"
    assert stored["accent"] == "#2563eb"

    assert "translucentSidebar" not in stored
    page.keyboard.press("Escape")

    light_background = page.evaluate(
        "() => getComputedStyle(document.documentElement)"
        ".getPropertyValue('--custom-light-background').trim()"
    )
    dark_background = page.evaluate(
        "() => getComputedStyle(document.documentElement)"
        ".getPropertyValue('--custom-dark-background').trim()"
    )
    assert light_background and dark_background and light_background != dark_background
    assert dark_background == "#0d1117"

    dark = _theme_radiogroup(page).get_by_role("radio", name="Dark")
    dark.click()
    expect(dark).to_have_attribute("aria-checked", "true")
    assert _data_theme(page) == "custom", "custom palette was lost when switching modes"

    page.reload()
    expect(_color_theme_select(page)).to_contain_text("Custom")
    expect(page.get_by_test_id("custom-theme-accent-trigger")).to_contain_text("#2563EB")
    assert _data_theme(page) == "custom"

    _color_theme_select(page).click()
    expect(page.get_by_test_id("palette-custom").locator("span[aria-hidden] > span")).to_have_css(
        "background-color", "rgb(37, 99, 235)"
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ab15a0505a726a"
)
def test_contrast_round_trip_restores_preset_tokens(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    page.emulate_media(color_scheme="light")
    base_url = chat_session_contract.base_url
    _open_appearance(page, base_url)

    for mode in ["Light", "Dark"]:
        _theme_radiogroup(page).get_by_role("radio", name=mode).click()
        for palette in _preset_palette_names(page):
            _pick_palette(page, palette)
            before = _computed_theme_tokens(page)
            _set_contrast(page, 53)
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
