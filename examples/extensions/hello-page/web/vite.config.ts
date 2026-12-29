// Modified for Triune.
import { resolve } from "node:path";

export default {
  resolve: {
    alias: {
      "@triune/extension-sdk": resolve(
        __dirname,
        "../../../../sdks/web-extension/src/index.ts",
      ),
    },
  },
  build: {
    outDir: resolve(__dirname, "../src/triune_hello_extension/dist"),
    emptyOutDir: true,
    lib: {
      entry: resolve(__dirname, "src/main.ts"),
      name: "TriuneHelloExtension",
      formats: ["iife"],
      fileName: () => "extension.js",
    },
    rollupOptions: {
      output: {
        banner: "/*! Modified for Triune. */",
        assetFileNames: (asset) =>
          asset.names.some((name) => name.endsWith(".css"))
            ? "extension.css"
            : "[name][extname]",
      },
    },
  },
};
