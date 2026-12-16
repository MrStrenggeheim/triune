# Chat attachments

Users preview and download conversation files through authenticated, session-owned resources.
Generated attachments keep their original bytes; workspace references use their source message's captured filesystem and snapshot on first preview or download.

## Sub-features

- `footer-alignment`: cards show an icon, filename, size and Download. The 28 px controls use 4 px padding in Comfortable and 2 px in Compact.
- `responsive-footer`: narrow media cards hide size first. The filename tooltip retains the full name and captured path.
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
  The clicked image and loaded transcript images are navigable immediately.
  The gallery merges older pages in message order, retains the selected thumbnail's horizontal position and mounts only the portion of the strip near the viewport.
  Reopening a chat image reuses the scoped in-memory index and pending history requests.
  A partial history failure keeps the available images navigable and offers Retry.
  Remote images share the renderer's exact GitHub-asset allowlist and use browser image loads with no referrer or session request headers.
- `documents`: PDF uses the existing PDF viewer; Markdown uses the existing rendered preview; source code and structured text use bounded highlighted or plain text.
- `pdf-navigation`: use the page field or focused viewer’s Left and Right keys to change pages, and open the PDF sidebar for thumbnails and the document outline.
- PDF links accept `#page=` and `#nameddest=` destinations. A live PDF’s Copy link action targets its current page.
- `html`: HTML opens in the isolated artifact sandbox. The file viewer downloads the original bytes and offers a source view.
- `file-viewer`: attachment cards and chips use the same preview tabs as Finder, honoring the file opening preference.
  The header shows the source chat and filename for a read-only attachment or the host and path for a workspace file.
  Chat links and comments use the source session and attachment identity, including after reload.
  The context menu supports Open as tab and Open beside chat.
- `preview-batches`: adjacent visual previews fit ordered rows to message width, with a shared stage height per row and no horizontal scrolling.
  A preview that wraps onto its own row keeps its fitted size at different browser zoom levels.
- `media`: video attachment previews open playback in the gallery, and audio plays in the file preview.
  Unsupported codecs retain download access and a clear error.
- `other-files`: Office documents, archives and other binaries retain a compact filename and size card with download.
- `native`: `triune attach-file PATH --session CHAT --server URL` uploads locally authorized bytes; native agents can use their session environment variable.
  The activity row shows **Attach** and the filename, with a paperclip on success and the full command and result in its disclosure.
- `generated`: Codex viewed/generated images, supported inline byte outputs, native provider image-generation results and `upload_file` results become durable file references.
- `scope`: message references retain their original workspace/environment, owner and filesystem generation; switching workspace never reinterprets a path.
- `security`: arbitrary Markdown paths cannot read the server filesystem; traversal, outward symlinks and cross-session file IDs are refused.
- `persistence`: explicit uploads survive deletion of their source, reload and reconnect; authorized workspace-reference snapshots survive source deletion after their first preview.
  When Codex echoes an identified composer submission, the transcript preserves its original text and file blocks, including deliberately pasted source.
- `presentation`: choose a Markdown chip or a full card independently for each file.
  Chips use `[label](/absolute/workspace/path.ext)` or `[label](attachment:FILE_ID)`.
  A top-level assistant `triune-file` fence takes `{"path":"/absolute/workspace/path.ext"}` or `{"file_id":"FILE_ID","name":"file.ext"}`.
  The native upload action stays in Worked. The chosen chip or card appears where the agent places it in the answer.
- `states`: loading, malformed data, missing files, unsupported previews and size limits remain visible without breaking the conversation.

## How to get to it (user POV)

- Composer: attach, paste or drop files, then send; open a file's label or use its download control in the user message.
- Assistant: click an image or video to open the gallery, open a file label for its preview, or download the original.
- Native agent: run `triune attach-file output/report.pdf`; supply `--session` and `--server` outside an agent session.
- SDK agent: use `upload_file` for a workspace file; the result card remains outside folded tool details.
- Markdown: local images, file links and path citations open the original message's authorized resource; explicitly attach temporary files outside the workspace.
- Phone: use the same cards and dialogs within the narrow conversation layout.
- In the image lightbox, pinch to zoom and drag to pan; reset to Fit before swiping between images or vertically to close.

## Driving it with the repro environment

Preconditions: follow the [verification skill](skills/verify-omnigent/SKILL.md) with temporary files and an isolated host; the native Codex case uses the real CLI and a mock model.

- Desktop/phone upload and native CLI attachment, zoom, exact download, text/isolated HTML preview and reload: `tests/e2e_ui/files/test_chat_attachments.py::test_chat_attachments_preview_download_and_persist`.
- Local Markdown image, table formula, workspace switch and source deletion: `tests/e2e_ui/files/test_chat_attachments.py::test_local_markdown_image_and_table_math_use_captured_workspace`.
- Real Codex viewed image, source deletion and reload: `tests/e2e_ui/files/test_chat_attachments.py::test_codex_viewed_image_becomes_a_persistent_chat_attachment`.
- All file families, session ownership, traversal/symlink checks and durable reference snapshots: `tests/server/routes/test_chat_attachments.py`.
- Provider byte persistence, malformed/oversized isolation, MIME and model replay: `tests/runtime/test_chat_attachment_outputs.py` and `tests/runtime/test_content_resolver.py`.
- Native viewed/generated events and local-reader bounds: `tests/native/test_attachment_upload.py`.
- Filename-only path chips, original Markdown preview/download and deleted-source reload: `tests/e2e_ui/files/test_chat_attachments.py::test_inline_file_reference_keeps_filename_and_original_preview`.
- File card, sandbox, media controls, errors and query identity: `web/src/components/ChatAttachment.test.tsx`.
- Image fitting, lightbox and responsive footer geometry: `web/src/components/MediaBatch.test.tsx`, `web/src/components/ImageLightbox.test.tsx` and `tests/browser_ui/chat/test_media_refinements.py`.
- Message-order inventory, captured source identity, cursor progress and fit-only gesture decisions: `web/src/components/imageGallery.test.ts`.
- Iteration6 candidate CDP touch pinch, surviving-contact pan, bounds, cancellation, Fit swipes and desktop wheel/navigation: `tests/browser_ui/chat/test_iteration6.py::test_gallery_native_pinch_pan_and_fit_navigation`.
- After parent freeze/build, pinch a portrait image, lift either finger and pan to an edge, then reverse; expect bounded motion without jumping, navigation or dismissal.
- Reset to 100%, swipe across both gallery endpoints and dismiss vertically; expect centered selection, stable stage geometry, retained transcript position and unchanged original download bytes.
- Live file-only messages and stream finalization: `web/src/lib/blockStream.test.ts`; fork references: `tests/stores/test_chat_attachment_fork.py`.

## Gotchas

- The iteration6 gesture journey uses Chromium touch injection against a built candidate; its presence is not a successful-run or physical-device claim.
- Preview/download availability does not promise that the selected model can interpret the contents.
- Use explicit attachment registration for delivery that must survive immediate deletion; a Markdown path is snapshotted only after an authorized preview/download.
- Messages written before captured scopes existed require explicit attachments; they do not silently bind to today's workspace.
- URL-only remote provider outputs are not fetched by the server; attach downloaded bytes through the agent's authorized tools.
- SVG remains an image; HTML never receives application-origin privileges.
- Text previews show at most 512 KiB, while downloads preserve the complete stored file.
- Native wrappers need separate physical-device acceptance; phone-width web evidence is not an iOS/Android binary test.
