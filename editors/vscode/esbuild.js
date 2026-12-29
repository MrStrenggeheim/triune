// Modified for Triune.
// Bundles src/extension.ts -> dist/extension.js for the VS Code extension host.
// `vscode` is provided by the host at runtime and must stay external.
const { copyFileSync, mkdirSync } = require("node:fs");
const { dirname, resolve } = require("node:path");
const esbuild = require("esbuild");

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

function stageLegalFiles() {
  const files = [
    "LICENSE",
    "NOTICE",
    "LICENSING.md",
    "MODIFICATIONS.md",
    "LICENSES/Apache-2.0.txt",
    "LICENSES/PolyForm-Noncommercial-1.0.0.txt",
    "LICENSES/Bundled-notices.txt",
    "LICENSES/Triune-changes.txt",
  ];
  for (const file of files) {
    const destination = resolve(__dirname, "dist/legal", file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(resolve(__dirname, "../..", file), destination);
  }
}

async function main() {
  if (watch) {
    const ctx = await esbuild.context(options);
    await ctx.watch();
    console.log("[esbuild] watching...");
  } else {
    await esbuild.build(options);
    if (production) {
      stageLegalFiles();
    }
    console.log("[esbuild] build complete");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
