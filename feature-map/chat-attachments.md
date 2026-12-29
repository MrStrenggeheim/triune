# Chat attachments
<!-- Modified for Triune. -->

Users preview and download conversation files through authenticated, session-owned resources.
Stored chat attachments keep their original bytes.
Workspace references read live files in their source message's recorded filesystem.

## Sub-features

- `footer-alignment`: full cards show the file icon, filename, size and Download on one row. Follow the [shared footer rule](../.holz/records/triune-attachment-media.json) and the [approved touch inset](../.holz/records/triune-file-inset.json).
- `responsive-footer`: narrow media cards drop the size and then the file icon as space narrows. The filename tooltip retains the full name and captured source or path.
- `image-geometry`: images preserve their original ratios under a 256px height cap; media cards reserve 144px for readable footers where the pane permits.
- `uploads`: the composer accepts ordinary files up to 50 MB independently of model interpretation; supported native filesystem delivery remains available within its quotas.
- `images`: raster images and SVG render in image elements, open in the shared lightbox and download as originals.
- `media-gallery`: image and video attachments open the same gallery in message order, including older and virtualized history.
  The full-screen gallery blurs and dims the chat around the selected media. Transparent pixels show the current theme's solid background color.
  Arrows, keyboard and the compact bottom thumbnails navigate; only fresh single-contact gestures starting at Fit navigate horizontally or dismiss vertically.
  Each wheel notch, continuous trackpad gesture or single-finger swipe over the strip opens one adjacent image.
  The selected thumbnail centers under the counter from the opening frame, including both endpoints.
  Visible video thumbnails show a muted still frame with a video badge and share the playback source.
  A video icon stands in while a frame loads or if the browser cannot decode it.
  Tab reaches the current thumbnail, and arrow navigation moves keyboard focus with its single accent border.
  Two-contact midpoint pinch supports 1×–8× zoom with bounded pan and smooth continuation after either finger lifts.
  At Fit and above, each image edge can be dragged clear of the visible controls with an 8 px gutter.
  At Fit, the drag's dominant axis pans if an edge needs clearance; otherwise the usual navigation or dismissal swipe applies.
  Zoomed drags and pinch continuations retain pan ownership; cancellation, lost capture, resize and image changes clear stale gestures.
  Selection resets to Fit, and release clicks cannot close a newly selected image.
  Choose 1:1 for one decoded image pixel per physical display pixel, including scans that require more than eight times the fitted width.
  At 1:1 the lightbox preserves hard pixel edges even when centering or panning lands between display pixels.
  Reset zoom returns to Fit.
  The clicked image and loaded transcript images are navigable immediately.
  The gallery merges older pages in message order, retains the selected thumbnail's horizontal position and mounts only the portion of the strip near the viewport.
  Reopening a chat image reuses the scoped in-memory index and pending history requests.
  A partial history failure keeps the available images navigable and offers Retry.
  Remote images share the renderer's exact GitHub-asset allowlist and use browser image loads with no referrer or session request headers.
- `documents`: PDF uses the existing PDF viewer; Markdown uses the existing rendered preview; source code and structured text use bounded highlighted or plain text.
- `pdf-navigation`: use the page field or focused viewer’s Left and Right keys to change pages, and open the PDF sidebar for thumbnails and the document outline.
- PDF links accept `#page=` and `#nameddest=` destinations.
  A live PDF’s Copy link action targets its current page.
  Jump to a distant page or saved comment and zoom there.
  Only the visible pages and one neighbor on either side should render, with reduced raster resolution at extreme sizes.
- `html`: HTML opens in the isolated artifact sandbox. The file viewer downloads the original bytes and offers a source view.
- `file-viewer`: attachment cards and chips use the same preview tabs as Finder, honoring the file opening preference.
  The header shows the source chat and filename for a read-only attachment or the host and path for a workspace file.
  Chat links and comments use the source session and attachment identity, including after reload.
  The context menu supports Open as tab and Open beside chat.
- `preview-batches`: adjacent visual previews fit ordered rows to message width, with a shared stage height per row and no horizontal scrolling.
  A preview that wraps onto its own row keeps its fitted size at different browser zoom levels.
- `media`: video attachment previews open playback in the gallery, and audio plays in the file preview.
  Local single-user web playback can seek directly in Finder recordings through the download URL.
  Managed and native hosts keep their authenticated Blob transport.
  Unsupported codecs retain download access and a clear error.
- `other-files`: Office documents, archives and other binaries retain a compact filename and size card with download.
- `native`: `triune attach-file PATH --session CHAT --server URL` uploads locally authorized bytes; native agents can use their session environment variable.
  The activity row shows **Attach** and the filename, with a paperclip on success and the full command and result in its disclosure.
- `generated`: Supported assistant byte blocks, Codex viewed/generated images, supported native image-generation results and `upload_file` results can become durable file references.
- `native-transcript`: OpenCode inline file parts and native Claude and Codex user byte blocks enter transcript attachment ingestion.
- `scope`: message references retain their original workspace/environment, owner and filesystem generation; switching workspace never reinterprets a path.
- `security`: arbitrary Markdown paths cannot read the server filesystem; traversal, outward symlinks and cross-session file IDs are refused.
- `persistence`: explicit uploads survive deletion of their source, reload and reconnect.
  Previously saved workspace snapshots remain available to authorized readers when the live file is unavailable.
  When Codex echoes an identified composer submission, the transcript preserves its original text and file blocks, including deliberately pasted source.
- `presentation`: choose a Markdown chip or a full card independently for each file.
  For a Markdown chip, follow `[label]` immediately with `(/absolute/workspace/path.ext)` for a workspace file or `(attachment:FILE_ID)` for an upload.
  A top-level assistant `triune-file` fence takes `{"path":"/absolute/workspace/path.ext"}` or `{"file_id":"FILE_ID","name":"file.ext"}`.
  The native upload action stays in Worked. The chosen chip or card appears where the agent places it in the answer.
- `states`: loading, malformed data, missing files, unsupported previews and size limits remain visible without breaking the conversation.

### Attachment IDs and short links in development

This section describes the preview source under development and pending final acceptance.

On accepted transcript append, supported user `input_image` and `input_file` blocks with a base64 `image_url` or `file_data` data URI become session-owned `file_id` references when transcript and file metadata can commit together.
The artifact store holds the original bytes, and replay for the model restores the original inline field, MIME type and filename presence for these user blocks.
Already-uploaded file IDs remain references, and a pending input receipt alone does not publish an inline file as a transcript attachment.
When the stores cannot commit together, ingestion can reuse an existing matching published file.
If ingestion cannot safely publish or reuse a file, valid payloads remain readable inline.

Assistant image and file blocks use the same append transaction, including attachments in a successfully completed final answer.
Display-only message attachments are represented as text in model replay.
The recognized image-generation tool event replaces its inline result with a file ID and restores the original bytes for provider replay.
Native mirroring keeps existing event size limits.
These paths handle specific block and event shapes within a 50 MiB decoded limit.
Remote URLs and arbitrary provider payloads are outside the conversion path, and invalid supported payloads surface an attachment error where possible.
Older inline attachments remain readable in supported formats without a history rewrite.

A chat reference reads the current bytes through the message's recorded source workspace, environment and generation with the reference route's owner checks.
Opening, previewing and downloading a workspace file create no snapshot.
When the workspace file is unavailable, the chat reference can read a previously saved snapshot scoped to the authorized reader and original reference.
If there is no eligible snapshot, an explicit link or preview shows that the file is unavailable.
A direct workspace link always reads the live file.
Older clients can still call the former capture endpoint to read metadata.

| Resource | Short link | Resolves against |
| --- | --- | --- |
| Stored attachment | `/c/<chat>/a/<file>` | Source chat and stored file ID |
| Message | `/c/<chat>/m/<message>` | Source chat and message ID |
| Workspace file | `/w/<workspace>/f/<path>` | Workspace ID and encoded root-relative path |

The links respect the server base path and ordinary resource access checks.
Legacy query URLs still open.
Inline attachments and captured references without a file ID keep their query-form links, as do file comments that require chat context and paths outside the workspace root.

## How to get to it (user POV)

- Composer: attach, paste or drop files, then send; open a file's label or use its download control in the user message.
- Assistant: click an image or video to open the gallery, open a file label for its preview, or download the original.
- Native agent: run `triune attach-file output/report.pdf`; supply `--session` and `--server` outside an agent session.
- SDK agent: use `upload_file` for a workspace file; the result card remains outside folded tool details.
- Markdown: local images, file links and path citations open the original message's authorized resource; explicitly attach temporary files outside the workspace.
- Phone: use the same cards and dialogs within the narrow conversation layout.
- In the image lightbox, pinch to zoom and drag to pan; reset to Fit before swiping between images or vertically to close.

## Driving it with the repro environment

Preconditions: follow the [verification skill](skills/verify-triune/SKILL.md) with temporary files and an isolated host; the native Codex case uses the real CLI and a mock model.

- Desktop/phone upload and native CLI attachment, zoom, exact download, text/isolated HTML preview and reload: `tests/e2e_ui/files/test_chat_attachments.py::test_chat_attachments_preview_download_and_persist`.
- Local Markdown image, table formula, workspace switch and the unavailable state after source deletion: `tests/e2e_ui/files/test_chat_attachments.py::test_local_markdown_image_and_table_math_use_captured_workspace`.
- Real Codex viewed image, source deletion and reload: `tests/e2e_ui/files/test_chat_attachments.py::test_codex_viewed_image_becomes_a_persistent_chat_attachment`.
- Live workspace reads, read-only snapshot fallback, upload persistence, owner checks and traversal/symlink checks: `tests/server/routes/test_chat_attachments.py`.
- Append, split-store fallback, provider byte persistence, malformed inputs and model replay: `tests/runtime/test_chat_attachment_outputs.py`, `tests/runtime/test_content_resolver.py` and `tests/inner/test_native_attachments.py`.
- Native input translation and final-answer attachment settlement: `tests/harnesses/claude_native/test_claude_native_bridge.py`, `tests/harnesses/codex_native/forwarder/test_user_messages.py`, `tests/test_opencode_native_forwarder.py` and `tests/server/routes/test_sessions_runner_relay.py`.
- Stable retries and filtered short-link resolution: `tests/server/integration/test_sessions_web_send_stable_id.py`, `tests/server/integration/test_base_path.py`, `web/src/workbench/resourceRoutes.test.ts` and `web/src/workbench/fileLinks.test.ts`.
- Native viewed/generated events and local-reader bounds: `tests/native/test_attachment_upload.py`.
- Filename-only path chips, live Markdown preview/download and deleted-source reload: `tests/e2e_ui/files/test_chat_attachments.py::test_inline_file_reference_keeps_filename_and_original_preview`.
- File card, sandbox, media controls, errors and query identity: `web/src/components/ChatAttachment.test.tsx`.
- Image fitting, lightbox and responsive footer geometry: `web/src/components/MediaBatch.test.tsx`, `web/src/components/ImageLightbox.test.tsx` and `tests/browser_ui/chat/test_media_refinements.py`.
- Use `test_native_image_pixel_contrast` in that browser suite to check alternating display pixels at 1:1 on desktop and phone.
- Use `test_zoom_keeps_a_distant_raster_page` to check a real PDF.js page jump, zoom and canvas budget.
  `web/src/shell/PdfViewer.test.tsx` and `web/src/lib/previewBytes.test.ts` cover cancellation, authorization failures and malformed responses.
- Message-order inventory, captured source identity, cursor progress and fit-only gesture decisions: `web/src/components/imageGallery.test.ts`.
- Iteration6 candidate CDP touch pinch, surviving-contact pan, bounds, cancellation, Fit swipes and desktop wheel/navigation: `tests/browser_ui/chat/test_iteration6.py::test_gallery_native_pinch_pan_and_fit_navigation`.
- After parent freeze/build, pinch a portrait image, lift either finger and pan to an edge, then reverse; expect bounded motion without jumping, navigation or dismissal.
- Reset to Fit, swipe across both gallery endpoints and dismiss vertically.
  Expect centered selection, stable stage geometry, retained transcript position and unchanged original download bytes.
- Live file-only messages and stream finalization: `web/src/lib/blockStream.test.ts`; fork references: `tests/stores/test_chat_attachment_fork.py`.

## Gotchas

- The iteration6 gesture journey uses Chromium touch injection against a built candidate; its presence is not a successful-run or physical-device claim.
- Preview/download availability does not promise that the selected model can interpret the contents.
- Use explicit attachment registration for delivery that must survive source deletion.
- Messages written before captured scopes existed require explicit attachments; they do not silently bind to today's workspace.
- URL-only remote provider outputs are not fetched by the server; attach downloaded bytes through the agent's authorized tools.
- SVG remains an image; HTML never receives application-origin privileges.
- Attachment text previews request at most 512 KiB and remain read-only.
  Truncated notebooks skip cell parsing.
  Download retrieves the original separately.
- Range-capable PDF previews request 256 KiB initially and fetch more as PDF.js needs it.
  Each document allows six simultaneous follow-up requests with a 64 KiB lookup granularity.
  PDF.js can combine adjacent chunks or need most of the file when page records are scattered.
  The viewer budgets 24 million pixels across the main page canvases and releases decoded page resources after painting.
  Change or revoke the source while the document is open and jump to a page that needs more bytes.
  The viewer must stop on a changed version or denied request.
  Servers without ranges can return a complete PDF up to 10 MiB in Finder or 50 MiB in chat.
- Open large scans directly in Finder when a host-backed chat reference exceeds its 50 MiB source limit.
  The authenticated gallery and file card stop reading media at the preview limit even without a reliable Content-Length.
  The browser still decodes whole images, so a small compressed file can require substantial memory.
- Native wrappers need separate physical-device acceptance; phone-width web evidence is not an iOS/Android binary test.
