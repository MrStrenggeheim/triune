# Modified for Triune.
"""Persistent in-chat files and captured local Markdown paths through the real app."""

from __future__ import annotations

import json
import os
import re
import subprocess
from pathlib import Path

import pytest
from playwright.sync_api import Page, expect

from tests.e2e_ui.conftest import open_previewable_files_in_preview, switch_markdown_view_mode
from tests.e2e_ui.files.test_workbench_ownership import Ownership
from tests.e2e_ui.files.test_workbench_ownership import ownership as ownership


def _image_bytes():
    import io

    from PIL import Image, ImageDraw

    image = Image.new("RGB", (320, 180), "#f5f5f5")
    draw = ImageDraw.Draw(image)
    draw.text((20, 14), "Persistent chat attachment", fill="#252525")
    for left, top, right, bottom, color in [
        (30, 105, 80, 155, "#5577aa"),
        (110, 65, 160, 155, "#6688bb"),
        (190, 40, 240, 155, "#88aadd"),
    ]:
        draw.rectangle((left, top, right, bottom), fill=color)
    output = io.BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


_PNG = _image_bytes()


def _say(ownership: Ownership, text: str):
    response = ownership.client.post(
        f"/v1/sessions/{ownership.chats[0]}/events",
        json={
            "type": "external_assistant_message",
            "data": {"agent": "hello_world", "text": text},
        },
    )
    response.raise_for_status()


@pytest.mark.parametrize("mobile", [False, True], ids=["desktop", "phone"])
def test_chat_attachments_preview_download_and_persist(
    page: Page, ownership: Ownership, tmp_path: Path, mobile: bool, output_path: str
):
    chat = ownership.chats[0]
    source = tmp_path / "generated ü.png"
    source.write_bytes(_PNG)
    isolated = tmp_path / "cli-config"
    isolated.mkdir()
    env = {**os.environ, "TRIUNE_CONFIG_HOME": str(isolated), "TRIUNE_DATA_DIR": str(isolated)}
    cli = subprocess.run(
        [
            str(Path.cwd() / ".venv/bin/triune"),
            "attach-file",
            str(source),
            "--session",
            chat,
            "--server",
            ownership.base,
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert cli.returncode == 0, cli.stderr
    attached = json.loads(cli.stdout.strip().splitlines()[-1])
    source.unlink()
    uploaded = ownership.client.post(
        f"/v1/sessions/{chat}/resources/files?presentation=true",
        files={"file": ("uploaded notes.txt", b"Uploaded text remains readable", "text/plain")},
    )
    uploaded.raise_for_status()
    mirror = ownership.client.post(
        f"/v1/sessions/{chat}/events",
        json={
            "type": "external_conversation_item",
            "data": {
                "item_type": "message",
                "item_data": {
                    "role": "user",
                    "content": [
                        {
                            "type": "input_file",
                            "file_id": uploaded.json()["id"],
                            "filename": "uploaded notes.txt",
                        }
                    ],
                },
                "response_id": "attachment-test",
            },
        },
    )
    mirror.raise_for_status()
    html = ownership.client.post(
        f"/v1/sessions/{chat}/attachments",
        files={
            "file": (
                "isolated.html",
                b"<h1>Preview heading</h1><script>parent.attachmentPwned=true</script>",
                "text/html",
            )
        },
    )
    html.raise_for_status()
    page.set_viewport_size({"width": 390 if mobile else 1440, "height": 844})
    page.add_init_script("localStorage.setItem('triune:file-opening','same')")
    page.goto(f"{ownership.base}/c/{chat}")
    image = page.get_by_role("img", name="generated ü.png", exact=True)
    expect(image).to_be_visible(timeout=30000)
    card = page.get_by_test_id("chat-attachment").filter(has=image)
    name = card.get_by_role("button", name="generated ü.png", exact=True)
    details = card.locator(".chat-attachment-size")
    bounds = card.bounding_box()
    name_bounds = name.bounding_box()
    details_bounds = details.bounding_box()
    assert bounds and name_bounds and details_bounds
    assert bounds["width"] <= page.viewport_size["width"]
    assert (
        abs(
            name_bounds["y"]
            + name_bounds["height"] / 2
            - details_bounds["y"]
            - details_bounds["height"] / 2
        )
        < 1
    )
    page.screenshot(path=str(Path(output_path) / "attachment-footer.png"), animations="disabled")
    page.get_by_role("button", name="Zoom image: generated ü.png", exact=True).click()
    expect(page.get_by_role("dialog")).to_be_visible()
    page.keyboard.press("Escape")
    with page.expect_download() as download:
        page.get_by_role("button", name="Download generated ü.png", exact=True).click()
    assert Path(download.value.path()).read_bytes() == _PNG
    page.get_by_role("button", name="uploaded notes.txt", exact=True).click()
    viewer = page.get_by_test_id("file-viewer").filter(visible=True)
    expect(viewer.locator(".view-lines")).to_contain_text(
        "Uploaded text remains readable", timeout=20_000
    )
    expect(page.get_by_role("dialog")).to_have_count(0)
    page.get_by_role("tab", name=ownership.roots[0].name, exact=True).click()
    page.get_by_role("button", name="isolated.html", exact=True).click()
    frame = page.locator('iframe[title="isolated.html"]')
    expect(frame).to_have_attribute("sandbox", "allow-scripts")
    document = frame.content_frame.frame_locator("iframe")
    expect(document.get_by_role("heading", name="Preview heading")).to_be_visible()
    assert page.evaluate("window.attachmentPwned") is None
    page.get_by_role("tab", name=ownership.roots[0].name, exact=True).click()
    page.reload()
    expect(page.get_by_role("img", name="generated ü.png", exact=True)).to_be_visible(
        timeout=30000
    )
    assert (
        ownership.client.get(
            f"/v1/sessions/{chat}/resources/files/{attached['file_id']}/content"
        ).content
        == _PNG
    )


def test_local_markdown_image_and_table_math_use_captured_workspace(
    page: Page, ownership: Ownership
):
    root = ownership.roots[0]
    path = root / "chart space ü.png"
    path.write_bytes(_PNG)
    text = "\n".join(
        [
            "![chart](chart%20space%20%C3%BC.png)",
            "",
            "| Choice | Meaning |",
            "| --- | --- |",
            r"| Absolute: $$|\hat y-y|$$ | Linear penalty |",
            r"| Squared: $$\frac12(\hat y-y)^2$$ | Larger penalties |",
        ]
    )
    _say(ownership, text)
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(f"{ownership.base}/c/{ownership.chats[0]}")
    expect(page.get_by_role("img", name=path.name, exact=True)).to_be_visible(timeout=30000)
    table = page.locator('[data-role="assistant"] table').filter(has_text="Absolute")
    expect(table.locator("tbody tr")).to_have_count(2)
    expect(table.locator("tbody tr").first.locator("td")).to_have_count(2)
    expect(table.locator(".katex")).to_have_count(2)
    assert "$$" not in table.inner_text()

    page.get_by_test_id("composer-workspace-dir").click()
    dialog = page.get_by_role("dialog", name="Select workspace", exact=True)
    dialog.get_by_role("textbox", name="Current folder path", exact=True).fill(
        str(ownership.roots[1])
    )
    dialog.get_by_role("button", name="Use workspace", exact=True).click()
    expect(dialog).not_to_be_visible(timeout=120_000)
    page.reload()
    expect(page.get_by_role("img", name=path.name, exact=True)).to_be_visible(timeout=30000)
    assert (
        page.get_by_role("img", name=path.name, exact=True).evaluate("image => image.naturalWidth")
        == 320
    )
    path.unlink()
    page.reload()
    expect(page.get_by_role("alert").filter(has_text="Workspace file not found")).to_be_visible(
        timeout=30_000
    )


@pytest.mark.parametrize("mobile", [False, True], ids=["desktop", "phone"])
def test_preview_selection_comments_and_annotated_chat_draft(
    page: Page, ownership: Ownership, mobile: bool
):
    path = "review.md"
    raw = "# Preview review\n\nRepeated **target** first.\n\nRepeated **target** second.\n"
    (ownership.roots[0] / path).write_text(raw)
    page.set_viewport_size({"width": 390 if mobile else 1600, "height": 900})
    page.goto(f"{ownership.base}/c/{ownership.chats[0]}?file={path}")
    viewer = page.get_by_test_id("file-viewer").filter(visible=True)
    expect(viewer).to_be_visible(timeout=30000)
    expect(viewer.get_by_text("Preview review", exact=True)).to_be_visible()
    switch_markdown_view_mode(page, viewer, "Preview")
    preview = viewer.locator(".markdown-preview")
    expect(preview).to_be_visible()
    target = preview.locator("strong").last
    target.select_text()
    page.mouse.up()
    menu = page.locator("[data-text-selection-menu]")
    expect(menu).to_be_visible()
    selection_box = target.bounding_box()
    menu_box = menu.bounding_box()
    assert selection_box is not None and menu_box is not None
    gap = selection_box["y"] - menu_box["y"] - menu_box["height"]
    assert 0 <= gap <= 12, {"selection": selection_box, "menu": menu_box}
    assert menu_box["x"] >= 0
    assert menu_box["x"] + menu_box["width"] <= page.viewport_size["width"]
    page.get_by_role("menuitem", name="Ask in chat", exact=True).click()
    if mobile:
        page.get_by_role("button", name="Close file viewer", exact=True).click()
    expect(page.locator(".chat-composer-form")).to_contain_text("Annotation from review.md")
    expect(page.locator(".chat-composer-form")).to_contain_text("target")
    # Ask only prepares a draft; it never sends the selected text automatically.
    items = ownership.client.get(f"/v1/sessions/{ownership.chats[0]}/items").json()["data"]
    assert not any(item.get("role") == "user" and "Annotation from" in str(item) for item in items)
    if mobile:
        page.goto(f"{ownership.base}/c/{ownership.chats[0]}?file={path}")
        viewer = page.get_by_test_id("file-viewer").filter(visible=True)
        switch_markdown_view_mode(page, viewer, "Preview")
        preview = viewer.locator(".markdown-preview")
    preview.locator("strong").last.select_text()
    page.mouse.up()
    page.get_by_role("menuitem", name="Add comment", exact=True).click()
    editor = viewer.get_by_placeholder("Add a comment…")
    editor.fill("Review the second occurrence.")
    viewer.get_by_role("button", name="Add Comment", exact=True).click()
    comments = ownership.client.get(
        f"/v1/sessions/{ownership.chats[0]}/comments", params={"path": path}
    ).json()
    assert comments[0]["start_index"] == raw.rfind("target")
    assert comments[0]["anchor_content"] == "target"


@pytest.mark.timeout(240)
def test_codex_viewed_image_becomes_a_persistent_chat_attachment(
    page: Page, live_server: str, mock_llm_server_url: str, tmp_path: Path, output_path: str
):
    import shutil

    import httpx

    from tests._helpers.host import isolated_host
    from tests._helpers.native_session import create_native_session
    from tests.e2e_ui.conftest import (
        _CODEX_MOCK_MODEL,
        configure_mock_llm,
        reset_mock_llm,
        set_fallback_mock_llm,
    )
    from tests.e2e_ui.messages.test_message_render_parity import (
        _ASSISTANT,
        _ensure_chat_view,
        _send,
    )

    if shutil.which("codex") is None:
        pytest.skip("Codex CLI required")
    root = tmp_path / "native-workspace"
    root.mkdir()
    image = root / "native-chart.png"
    image.write_bytes(_PNG)
    config = {
        "providers": {
            "mock-codex": {
                "kind": "key",
                "default": ["openai"],
                "openai": {
                    "base_url": mock_llm_server_url + "/v1",
                    "api_key": "mock-key",
                    "wire_api": "responses",
                    "models": {"default": _CODEX_MOCK_MODEL},
                },
            }
        }
    }
    with (
        isolated_host(
            tmp_path / "native-host",
            live_server,
            base_env={"PATH": os.environ["PATH"]},
            env={"CODEX_HOME": str(tmp_path / "codex-home")},
            config=config,
        ) as host,
        httpx.Client(base_url=live_server, timeout=120) as client,
    ):
        host.wait_online(client)
        session = create_native_session(
            client,
            live_server,
            harness="codex",
            model=_CODEX_MOCK_MODEL,
            metadata={"host_id": host.host_id, "workspace": str(root)},
        )
        chat = session["session_id"]
        try:
            page.goto(f"{live_server}/c/{chat}?view=chat")
            _ensure_chat_view(page)
            reset_mock_llm(mock_llm_server_url)
            set_fallback_mock_llm(mock_llm_server_url, _CODEX_MOCK_MODEL, "")
            marker = "NATIVEATTACHMENTPROOF"
            configure_mock_llm(
                mock_llm_server_url,
                [
                    {
                        "tool_calls": [
                            {
                                "call_id": "view-native-file",
                                "name": "view_image",
                                "arguments": json.dumps({"path": str(image)}),
                            }
                        ]
                    },
                    {"text": "Native attachment complete"},
                ],
                key=marker,
                match=marker,
                required_tools=["view_image"],
            )
            pasted = "<p>deliberately pasted source</p>"
            uploads = {
                "literal.html": f"<!doctype html><title>{marker}</title>{pasted}",
                "interactive.html": "<!doctype html><title>GC graph fixture</title>",
            }
            picker = page.locator('.chat-composer-form input[type="file"]').first
            picker.set_input_files(
                [
                    {"name": name, "mimeType": "text/html", "buffer": source.encode()}
                    for name, source in uploads.items()
                ]
            )
            question = f"Compare both GC examples. Keep this source visible: {pasted}"
            _send(page, question)
            expect(
                page.locator(_ASSISTANT, has_text="Native attachment complete").first
            ).to_be_visible(timeout=180000)
            expect(page.get_by_role("img", name="native-chart.png", exact=True)).to_be_visible(
                timeout=30000
            )
            image.unlink()
            bubble = page.locator('[data-role="user"]').filter(
                has_text="Compare both GC examples."
            )

            def check_submission():
                expect(bubble).to_have_count(1)
                expect(bubble).to_contain_text(question)
                assert bubble.inner_text().count(question) == 1
                expect(bubble).not_to_contain_text("<!doctype html>")
                for name in uploads:
                    expect(bubble.get_by_role("button", name=name, exact=True)).to_have_count(1)

            check_submission()
            page.reload()
            expect(page.get_by_role("img", name="native-chart.png", exact=True)).to_be_visible(
                timeout=30000
            )
            files = client.get(f"/v1/sessions/{chat}/resources/files").json()["data"]
            check_submission()
            bubble.screenshot(path=str(Path(output_path) / "html-uploads-after-reload.png"))
            for name, source in uploads.items():
                upload = next(record for record in files if record["name"] == name)
                response = client.get(
                    f"/v1/sessions/{chat}/resources/files/{upload['id']}/content"
                )
                response.raise_for_status()
                assert response.content == source.encode()
            stored = next(record for record in files if record["name"] == "native-chart.png")
            assert (
                client.get(f"/v1/sessions/{chat}/resources/files/{stored['id']}/content").content
                == _PNG
            )
        finally:
            client.delete(f"/v1/sessions/{chat}")


@pytest.mark.parametrize("mobile", [False, True], ids=["desktop", "phone"])
def test_inline_file_reference_keeps_filename_and_original_preview(
    page: Page, ownership: Ownership, mobile: bool
):
    from urllib.parse import quote

    filename = "guide file ü.md"
    source = ownership.roots[0] / filename
    original = "# Original file preview\n\nThis is the original Markdown file.\n"
    source.write_text(original)
    _say(ownership, f"The shared instruction file is [{source}]({quote(str(source))}).")
    open_previewable_files_in_preview(page)
    page.set_viewport_size({"width": 390 if mobile else 1440, "height": 844})
    page.add_init_script("localStorage.setItem('triune:file-opening','same')")
    page.goto(f"{ownership.base}/c/{ownership.chats[0]}")
    chip = page.get_by_test_id("chat-attachment").filter(has_text=filename)
    link = chip.get_by_role("button", name=filename, exact=True)
    expect(link).to_be_visible(timeout=30_000)
    expect(chip).to_have_text(filename)
    expect(chip.locator('[data-file-type="markdown"]')).to_have_count(1)
    assert not chip.locator(".lucide-chevron-right").count()
    if not mobile:
        link.hover()
        tooltip = page.locator('[data-slot="tooltip-content"]').filter(has_text=str(source))
        expect(tooltip).to_be_visible()
        assert page.locator('[data-slot="tooltip-content"]').count() == 1
    link.click()
    viewer = page.get_by_test_id("file-viewer").filter(visible=True)
    expect(viewer).to_contain_text("Original file preview", timeout=20_000)
    viewer.get_by_role("button", name=re.compile("^(More actions|View settings)$")).click()
    with page.expect_download() as downloaded:
        page.get_by_role("menuitem", name=re.compile("^Download( file)?$")).click()
    assert Path(downloaded.value.path()).read_text() == original
    page.get_by_role("tab", name=ownership.roots[0].name, exact=True).click()
    source.write_text("# Updated file preview\n")
    page.reload()
    chip.get_by_role("button", name=filename, exact=True).click()
    expect(viewer).to_contain_text("Updated file preview", timeout=20_000)
    page.get_by_role("tab", name=ownership.roots[0].name, exact=True).click()
    source.unlink()
    page.reload()
    expect(page.get_by_role("alert").filter(has_text="Workspace file unavailable")).to_be_visible(
        timeout=20_000
    )
    expect(chip.get_by_role("button", name=filename, exact=True)).to_have_count(0)
    expect(page.get_by_role("dialog")).to_have_count(0)
