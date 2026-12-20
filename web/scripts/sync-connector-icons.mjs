// Run node web/scripts/sync-connector-icons.mjs with Node 24 and FFmpeg on PATH.
// Context7 and Microsoft Learn use their official documentation hosts' favicons.
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { CONNECTOR_OPTIONS } from "../src/lib/connectorCatalog.ts";

const overrides = {
  // Use Google's Slides artwork and GitHub's transparent favicon for dark:invert.
  "google-slides": "https://www.gstatic.com/images/branding/product/2x/slides_2020q4_48dp.png",
  github: "https://github.githubassets.com/favicons/favicon.png",
  // Official touch icons include their own contrasting backgrounds.
  linear: "https://linear.app/static/apple-touch-icon.png",
  notion: "https://www.notion.com/front-static/logo-ios-v2.png",
};

async function downloadIcon({ name, docs }) {
  const url = overrides[name] ?? new URL("/favicon.ico", docs).href;
  // This standalone Node script downloads public assets outside the embed host.
  const response = await globalThis.fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status} from ${url}`);

  // Context7 serves a PNG at favicon.ico. Let FFmpeg select the largest ICO frame.
  const input = Buffer.from(await response.arrayBuffer());
  const format = input.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])) ? "ico" : "png_pipe";
  const png = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-xerror",
      "-f",
      format,
      "-i",
      "pipe:0",
      "-frames:v",
      "1",
      "-vf",
      "scale='min(128,iw)':-1:flags=lanczos",
      "-pix_fmt",
      "rgba",
      "-c:v",
      "png",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    { input },
  );
  if (!png.length) throw new Error(`${name}: no image decoded from ${url}`);
  return { name, png };
}

const icons = await Promise.all(CONNECTOR_OPTIONS.map(downloadIcon));
const directory = new URL("../public/connector-icons/", import.meta.url);
await mkdir(directory, { recursive: true });
await Promise.all(
  icons.map(async ({ name, png }) => {
    await writeFile(new URL(`${name}.png`, directory), png);
    console.log(`${name}.png (${png.length} bytes)`);
  }),
);
