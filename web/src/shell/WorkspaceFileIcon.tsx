// Modified for Triune.
import type { LucideIcon } from "lucide-react";
import {
  BookOpenTextIcon,
  BracesIcon,
  DatabaseIcon,
  FileArchiveIcon,
  FileAudioIcon,
  FileCodeIcon,
  FileCode2Icon,
  FileCogIcon,
  FileDigitIcon,
  FileIcon,
  FileImageIcon,
  FileJsonIcon,
  FileSpreadsheetIcon,
  FileTerminalIcon,
  FileTextIcon,
  FileTypeIcon,
  FileTypeCornerIcon,
  FileVideoIcon,
  NotebookPenIcon,
  PanelsTopLeftIcon,
  PresentationIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { detectLang } from "./codeViewerHelpers";

type FileTypeGroup =
  | "pdf"
  | "document"
  | "markdown"
  | "spreadsheet"
  | "presentation"
  | "archive"
  | "json"
  | "code"
  | "python"
  | "typescript"
  | "javascript"
  | "web"
  | "shell"
  | "config"
  | "notebook"
  | "data"
  | "image"
  | "video"
  | "audio"
  | "database"
  | "font"
  | "generic";

type TagColor =
  "coral" | "blue" | "lime" | "lemon" | "brown" | "purple" | "pink" | "indigo" | "default";

interface FileVisual {
  group: FileTypeGroup;
  tagColor: TagColor;
  Icon: LucideIcon;
  colorClass: string;
}

const EXACT_FILENAMES = new Map<string, FileTypeGroup>([
  [".bashrc", "shell"],
  [".profile", "shell"],
  [".zshrc", "shell"],
  [".editorconfig", "config"],
  [".env", "config"],
  [".gitattributes", "config"],
  [".gitignore", "config"],
  [".npmrc", "config"],
  ["cmakelists.txt", "config"],
  ["dockerfile", "config"],
  ["makefile", "config"],
]);

const FILE_SUFFIXES: Partial<Record<FileTypeGroup, readonly string[]>> = {
  pdf: ["pdf"],
  document: ["doc", "docx", "txt", "rtf"],
  markdown: ["md", "markdown", "mdx"],
  spreadsheet: ["xls", "xlsx", "csv", "tsv"],
  presentation: ["ppt", "pptx", "key"],
  archive: ["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "tgz", "tar.gz", "tar.bz2", "tar.xz"],
  json: ["json", "jsonc", "jsonl", "ndjson"],
  python: ["py", "pyi", "pyw"],
  typescript: ["ts", "tsx", "mts", "cts", "d.ts", "d.mts", "d.cts"],
  javascript: ["js", "jsx", "mjs", "cjs"],
  web: ["html", "htm", "css", "scss", "less", "xml", "vue", "svelte", "astro"],
  shell: ["sh", "bash", "zsh", "fish", "ps1", "bat", "cmd"],
  config: ["yaml", "yml", "toml", "ini", "cfg", "conf", "properties", "config.json"],
  notebook: ["ipynb"],
  data: ["parquet", "arrow", "feather", "avro", "orc"],
  image: [
    "avif",
    "bmp",
    "gif",
    "heic",
    "heif",
    "ico",
    "jpeg",
    "jpg",
    "png",
    "svg",
    "tif",
    "tiff",
    "webp",
  ],
  video: ["avi", "flv", "m4v", "mkv", "mov", "mp4", "mpeg", "mpg", "webm", "wmv"],
  audio: ["aac", "flac", "m4a", "mp3", "ogg", "opus", "wav", "wma"],
  database: ["sql", "db", "sqlite", "sqlite3"],
  font: ["ttf", "otf", "woff", "woff2"],
};

const SUFFIX_GROUPS = new Map(
  (Object.keys(FILE_SUFFIXES) as FileTypeGroup[]).flatMap((group) =>
    (FILE_SUFFIXES[group] ?? []).map((suffix) => [suffix, group] as const),
  ),
);

const VISUALS: Record<FileTypeGroup, FileVisual> = {
  pdf: {
    group: "pdf",
    tagColor: "coral",
    Icon: FileTextIcon,
    colorClass: "text-orange-500 dark:text-orange-400",
  },
  document: {
    group: "document",
    tagColor: "blue",
    Icon: FileTextIcon,
    colorClass: "text-blue-500 dark:text-blue-400",
  },
  markdown: {
    group: "markdown",
    tagColor: "blue",
    Icon: BookOpenTextIcon,
    colorClass: "text-blue-500 dark:text-blue-400",
  },
  spreadsheet: {
    group: "spreadsheet",
    tagColor: "lime",
    Icon: FileSpreadsheetIcon,
    colorClass: "text-lime-600 dark:text-lime-400",
  },
  presentation: {
    group: "presentation",
    tagColor: "lemon",
    Icon: PresentationIcon,
    colorClass: "text-yellow-500 dark:text-yellow-400",
  },
  archive: {
    group: "archive",
    tagColor: "brown",
    Icon: FileArchiveIcon,
    colorClass: "text-amber-700 dark:text-amber-500",
  },
  json: {
    group: "json",
    tagColor: "purple",
    Icon: FileJsonIcon,
    colorClass: "text-purple-500 dark:text-purple-400",
  },
  code: {
    group: "code",
    tagColor: "purple",
    Icon: FileCode2Icon,
    colorClass: "text-purple-500 dark:text-purple-400",
  },
  python: {
    group: "python",
    tagColor: "lime",
    Icon: FileCodeIcon,
    colorClass: "text-lime-600 dark:text-lime-400",
  },
  typescript: {
    group: "typescript",
    tagColor: "blue",
    Icon: FileTypeCornerIcon,
    colorClass: "text-blue-500 dark:text-blue-400",
  },
  javascript: {
    group: "javascript",
    tagColor: "lemon",
    Icon: BracesIcon,
    colorClass: "text-yellow-500 dark:text-yellow-400",
  },
  web: {
    group: "web",
    tagColor: "coral",
    Icon: PanelsTopLeftIcon,
    colorClass: "text-orange-500 dark:text-orange-400",
  },
  shell: {
    group: "shell",
    tagColor: "lime",
    Icon: FileTerminalIcon,
    colorClass: "text-lime-600 dark:text-lime-400",
  },
  config: {
    group: "config",
    tagColor: "default",
    Icon: FileCogIcon,
    colorClass: "text-muted-foreground",
  },
  notebook: {
    group: "notebook",
    tagColor: "coral",
    Icon: NotebookPenIcon,
    colorClass: "text-orange-500 dark:text-orange-400",
  },
  data: {
    group: "data",
    tagColor: "purple",
    Icon: FileDigitIcon,
    colorClass: "text-purple-500 dark:text-purple-400",
  },
  image: {
    group: "image",
    tagColor: "pink",
    Icon: FileImageIcon,
    colorClass: "text-pink-500 dark:text-pink-400",
  },
  video: {
    group: "video",
    tagColor: "indigo",
    Icon: FileVideoIcon,
    colorClass: "text-indigo-500 dark:text-indigo-400",
  },
  audio: {
    group: "audio",
    tagColor: "indigo",
    Icon: FileAudioIcon,
    colorClass: "text-indigo-500 dark:text-indigo-400",
  },
  database: {
    group: "database",
    tagColor: "purple",
    Icon: DatabaseIcon,
    colorClass: "text-purple-500 dark:text-purple-400",
  },
  font: {
    group: "font",
    tagColor: "default",
    Icon: FileTypeIcon,
    colorClass: "text-muted-foreground",
  },
  generic: {
    group: "generic",
    tagColor: "default",
    Icon: FileIcon,
    colorClass: "text-muted-foreground",
  },
};

const MIME_GROUPS = new Map<string, FileTypeGroup>([
  ["application/pdf", "pdf"],
  ["text/markdown", "markdown"],
  ["text/plain", "document"],
  ["text/csv", "spreadsheet"],
  ["application/json", "json"],
  ["application/x-ndjson", "json"],
  ["text/x-python", "python"],
  ["text/typescript", "typescript"],
  ["application/typescript", "typescript"],
  ["text/javascript", "javascript"],
  ["application/javascript", "javascript"],
  ["text/html", "web"],
  ["text/css", "web"],
  ["application/xml", "web"],
  ["text/x-shellscript", "shell"],
  ["application/yaml", "config"],
  ["text/yaml", "config"],
  ["application/toml", "config"],
  ["application/x-ipynb+json", "notebook"],
  ["application/vnd.apache.parquet", "data"],
]);

export function workspaceFileVisual(path: string, mimeType?: string | null): FileVisual {
  const name = (path.split(/[\\/]/).at(-1) ?? "").toLowerCase();
  const exact = EXACT_FILENAMES.get(name);
  if (exact) return VISUALS[exact];

  // Start at the first non-leading dot so compound suffixes win.
  for (let dot = name.indexOf(".", 1); dot !== -1; dot = name.indexOf(".", dot + 1)) {
    const group = SUFFIX_GROUPS.get(name.slice(dot + 1));
    if (group) return VISUALS[group];
  }

  const mime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const mimeGroup = MIME_GROUPS.get(mime);
  if (mimeGroup) return VISUALS[mimeGroup];
  if (mime.startsWith("image/")) return VISUALS.image;
  if (mime.startsWith("video/")) return VISUALS.video;
  if (mime.startsWith("audio/")) return VISUALS.audio;
  if (mime.endsWith("+json")) return VISUALS.json;
  if (name.indexOf(".", 1) !== -1 && detectLang(name) !== "text") return VISUALS.code;
  return VISUALS.generic;
}

export function WorkspaceFileIcon({
  path,
  mimeType,
  className,
}: {
  path: string;
  mimeType?: string | null;
  className?: string;
}) {
  const visual = workspaceFileVisual(path, mimeType);
  return (
    <visual.Icon
      aria-hidden
      data-file-type={visual.group}
      data-tag-color={visual.tagColor}
      className={cn("size-3.5 shrink-0", visual.colorClass, className)}
    />
  );
}
