# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
"""Exercise the chat table overlay and its exports through the compiled SPA."""

from pathlib import Path

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item

HEADING = "What the physical constraint changes in the model and in its predictions"
FIRST_HEADING = "Where the physics enters"
COLUMNS = [f"Column {number}" for number in range(1, 10)]
WIDE_TABLE = "\n".join(
    "| " + " | ".join(row) + " |"
    for row in (COLUMNS, ["---"] * len(COLUMNS), ["UnbreakableSample" * 2] * len(COLUMNS))
)
TABLES = (
    f"| {FIRST_HEADING} | {HEADING} |\n| --- | --- |\n"
    "| **Loss or regularization** | Penalize violations of a physical relationship. "
    "The network can still violate it if that improves the overall objective. |\n"
    "| **Architecture or parameterization** | Build the relationship into the network. "
    "For example, constrain a decoder to construct spectra by mixing component signatures, "
    "or parameterize absolute concentrations so they can only be nonnegative. |\n"
    "| **Training data** | Use a simulator to generate spectra from known compositions, "
    "then train a network to recover those compositions. |\n\n"
    "| Method | Result |\n| --- | ---: |\n| Loss | Penalize violations |\n\n" + WIDE_TABLE
)


@pytest.fixture
def browser_context_args(browser_context_args: dict, surface: tuple[int, str, bool]) -> dict:
    width, scheme, touch = surface
    return {
        **browser_context_args,
        "viewport": {"width": width, "height": 900},
        "color_scheme": scheme,
        "has_touch": touch,
        "is_mobile": touch,
    }


@pytest.mark.parametrize(
    "surface",
    [(1280, "light", False), (1280, "dark", False), (615, "dark", False), (375, "light", True)],
    ids=["desktop-light", "desktop-dark", "narrow-dark", "phone-touch"],
)
def test_table_actions_keep_header_geometry_and_exports(
    page: Page,
    chat_session_contract: ChatSessionContract,
    output_path: str,
    surface: tuple[int, str, bool],
) -> None:
    width, scheme, touch = surface
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    chat_session_contract.set_items(
        [message_item("tables", "assistant", TABLES, response_id="tables")]
    )
    page.goto(chat_session_contract.url)

    frames = page.locator('[data-streamdown="table-wrapper"]')
    frame = frames.nth(0)
    actions = frame.get_by_role("group", name="Table actions")
    heading = frame.get_by_role("columnheader", name=HEADING, exact=True)
    copy = actions.get_by_role("button", name="Copy table", exact=True)
    download = actions.get_by_role("button", name="Download table", exact=True)
    fullscreen = actions.get_by_role("button", name="View fullscreen", exact=True)
    expect(heading).to_be_visible(timeout=30_000)
    expect(heading).to_have_css("font-size", "15px")
    expect(heading).to_have_css("line-height", "24px")
    expect(heading).to_have_css("font-weight", "600")
    expect(frame.locator(".chat-table-scroll")).to_have_css("border-radius", "7px")
    expect(copy.locator("svg.lucide-copy")).to_have_count(1)
    expect(download.locator("svg.lucide-download")).to_have_count(1)
    expect(fullscreen.locator("svg.lucide-maximize")).to_have_count(1)
    heading.scroll_into_view_if_needed()
    header_before = heading.bounding_box()
    table_before = frame.get_by_role("table").bounding_box()
    first_column = frame.get_by_role("columnheader", name=FIRST_HEADING, exact=True).bounding_box()
    assert header_before and table_before and first_column
    assert first_column["width"] == pytest.approx(table_before["width"] * 0.26, abs=1)

    if touch:
        expect(actions).to_have_css("opacity", "1")
        for button in (copy, download, fullscreen):
            expect(button).to_have_css("width", "44px")
            expect(button).to_have_css("height", "44px")
        copy.tap()
    else:
        expect(actions).to_have_css("opacity", "0")
        expect(actions).to_have_css("transition-duration", "0.15s")
        frame.hover()
        expect(actions).to_have_css("opacity", "1")
        frame.screenshot(path=str(Path(output_path) / f"table-{width}-{scheme}.png"))
        page.mouse.move(0, 0)
        expect(actions).to_have_css("opacity", "0")
        copy.focus()
        expect(actions).to_have_css("opacity", "1")
        page.keyboard.press("Tab")
        expect(download).to_be_focused()
        page.keyboard.press("Shift+Tab")
        expect(copy).to_be_focused()
        page.keyboard.press("Enter")
        button_box = fullscreen.bounding_box()
        assert button_box
        top_inset = button_box["y"] - header_before["y"]
        end_inset = (
            header_before["x"] + header_before["width"] - (button_box["x"] + button_box["width"])
        )
        assert top_inset == pytest.approx(end_inset, abs=1)
        single_header = frames.nth(1).get_by_role("columnheader", name="Result").bounding_box()
        assert single_header
        assert single_header["height"] == pytest.approx(45, abs=1)
        assert top_inset == pytest.approx(
            (single_header["height"] - button_box["height"]) / 2, abs=1
        )
        if width < 700:
            assert header_before["height"] > single_header["height"]

    copy_formats = ["Markdown", "CSV", "TSV"]
    for choice in copy_formats:
        expect(actions.get_by_role("button", name=choice, exact=True)).to_be_visible()
    actions.get_by_role("button", name="Markdown", exact=True).click()
    expect(actions.get_by_role("button", name="Markdown", exact=True)).to_have_count(0)
    clipboard = page.evaluate(
        """async () => {
          const [item] = await navigator.clipboard.read();
          return {
            text: await (await item.getType('text/plain')).text(),
            html: await (await item.getType('text/html')).text(),
          };
        }"""
    )
    assert f"| {FIRST_HEADING} | {HEADING} |" in clipboard["text"]
    assert HEADING in clipboard["html"]
    assert "<button" not in clipboard["html"]
    assert "Table actions" not in clipboard["html"]
    header_after = heading.bounding_box()
    table_after = frame.get_by_role("table").bounding_box()
    assert header_after and table_after
    for axis in ("x", "y"):
        assert header_after[axis] - table_after[axis] == pytest.approx(
            header_before[axis] - table_before[axis], abs=1
        )
    for dimension in ("width", "height"):
        assert header_after[dimension] == pytest.approx(header_before[dimension], abs=1)
        assert table_after[dimension] == pytest.approx(table_before[dimension], abs=1)

    # The scrollport, rather than its long contents, anchors the overlay.
    wide_frame = frames.nth(2)
    wide_table = wide_frame.get_by_role("table")
    scroller = wide_table.locator("..")
    wide_actions = wide_frame.get_by_role("group", name="Table actions")
    wide_download = wide_actions.get_by_role("button", name="Download table", exact=True)
    wide_fullscreen = wide_actions.get_by_role("button", name="View fullscreen", exact=True)
    expect(scroller).to_be_visible()
    assert scroller.evaluate("(element) => element.scrollWidth > element.clientWidth")
    wide_frame.scroll_into_view_if_needed()
    if not touch:
        wide_frame.hover()
        expect(wide_actions).to_have_css("opacity", "1")
    buttons_before_scroll = wide_actions.bounding_box()
    assert buttons_before_scroll
    scroller.evaluate("(element) => { element.scrollLeft = element.scrollWidth; }")
    assert scroller.evaluate("(element) => element.scrollLeft") > 0
    assert wide_actions.bounding_box() == pytest.approx(buttons_before_scroll, abs=1)
    expect(wide_table.get_by_role("columnheader", name=COLUMNS[-1], exact=True)).to_be_visible()
    if not touch:
        wide_frame.screenshot(path=str(Path(output_path) / f"wide-table-{width}-{scheme}.png"))

    if touch:
        wide_download.tap()
    else:
        wide_download.click()
        # A pointer can leave the table before returning to an open format menu.
        page.mouse.move(0, 0)
        expect(wide_actions).to_have_css("opacity", "1")
    expect(wide_actions.get_by_role("button", name="Markdown", exact=True)).to_be_visible()
    with page.expect_download() as downloaded:
        wide_actions.get_by_role("button", name="CSV", exact=True).click()
    assert downloaded.value.suggested_filename == "table.csv"
    assert Path(downloaded.value.path()).read_text(encoding="utf-8-sig").splitlines()[0] == (
        ",".join(COLUMNS)
    )

    if touch:
        wide_fullscreen.tap()
    else:
        wide_fullscreen.click()
    dialog = page.get_by_role("dialog", name="View fullscreen")
    expect(dialog.get_by_role("columnheader", name=COLUMNS[-1], exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    expect(dialog).to_have_count(0)
    assert scroller.evaluate("(element) => element.scrollLeft") > 0

    if not touch:
        page.emulate_media(reduced_motion="reduce")
        expect(wide_actions).to_have_css("transition-property", "none")
    else:
        frame.screenshot(path=str(Path(output_path) / f"table-{width}-{scheme}.png"))
