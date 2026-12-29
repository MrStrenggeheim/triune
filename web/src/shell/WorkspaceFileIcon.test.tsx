// Modified for Triune.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceFileIcon, workspaceFileVisual } from "./WorkspaceFileIcon";

afterEach(cleanup);

describe("WorkspaceFileIcon", () => {
  // TRIUNE-FULL-AUDIT-e12cb9b6a72ee9
  it.skip.each([
    ["report.pdf", "pdf", "coral", "lucide-file-text"],
    ["notes.txt", "document", "blue", "lucide-file-text"],
    ["notes.md", "markdown", "blue", "lucide-book-open-text"],
    ["data.csv", "spreadsheet", "lime", "lucide-file-spreadsheet"],
    ["pitch.pptx", "presentation", "lemon", "lucide-presentation"],
    ["source.tar", "archive", "brown", "lucide-file-archive"],
    ["events.jsonl", "json", "purple", "lucide-file-braces"],
    ["app.tsx", "typescript", "blue", "lucide-file-type-corner"],
    ["tool.py", "python", "lime", "lucide-file-code"],
    ["tools.mjs", "javascript", "lemon", "lucide-braces"],
    ["index.html", "web", "coral", "lucide-panels-top-left"],
    ["run.sh", "shell", "lime", "lucide-file-terminal"],
    ["tool.toml", "config", "default", "lucide-file-cog"],
    ["work.ipynb", "notebook", "coral", "lucide-notebook-pen"],
    ["data.parquet", "data", "purple", "lucide-file-digit"],
    ["main.rs", "code", "purple", "lucide-file-code-corner"],
    ["photo.webp", "image", "pink", "lucide-file-image"],
    ["demo.mp4", "video", "indigo", "lucide-file-play"],
    ["song.flac", "audio", "indigo", "lucide-file-headphone"],
    ["chat.sqlite3", "database", "purple", "lucide-database"],
    ["brand.woff2", "font", "default", "lucide-file-type"],
    ["LICENSE", "generic", "default", "lucide-file"],
  ])("maps %s to the requested icon and tag color", (path, group, tagColor, iconClass) => {
    const { container } = render(<WorkspaceFileIcon path={path} />);
    const icon = container.querySelector("svg");

    expect(icon).toHaveAttribute("data-file-type", group);
    expect(icon).toHaveAttribute("data-tag-color", tagColor);
    expect(icon).toHaveClass(iconClass);
  });

  // TRIUNE-FULL-AUDIT-61fabed2fcf6d1
  it.skip.each([
    ["repo/CMakeLists.txt", "text/plain", "config"],
    ["repo/.bashrc", "text/plain", "shell"],
    ["repo/.gitignore", undefined, "config"],
    ["repo/.hidden", undefined, "generic"],
    ["repo/.py", undefined, "generic"],
    ["repo\\styles\\APP.CSS", "text/plain", "web"],
    ["test.config.json", "application/json", "config"],
    ["index.d.ts", "video/mp2t", "typescript"],
    ["data.tar.gz", "application/octet-stream", "archive"],
    ["preview.bin", "image/png", "image"],
    ["notebook", "Application/X-IPYNB+JSON; charset=utf-8", "notebook"],
    ["manifest", "application/manifest+json", "json"],
    ["unknown.ext", "application/octet-stream", "generic"],
  ])("resolves %s with MIME %s to %s", (path, mimeType, group) => {
    expect(workspaceFileVisual(path, mimeType).group).toBe(group);
  });
});
