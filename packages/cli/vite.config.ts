import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { thirdPartyNotices } from "./notices.js";

const root = fileURLToPath(new URL(".", import.meta.url));
const telemetryStub = fileURLToPath(new URL("src/telemetryStub.ts", import.meta.url));

// Bundles the tool and everything it imports into dist/cli.js, so the package has no dependencies.
export default defineConfig({
  root,
  plugins: [
    {
      name: "telemetry-stub",
      enforce: "pre",
      resolveId(source) {
        if (/(^|\/)telemetry\/(recorder|trace|wrap)\.js$/.test(source)) return telemetryStub;
      },
    },
    thirdPartyNotices(),
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "src/main.ts",
    outDir: "dist",
    emptyOutDir: true,
    target: "node20",
    rollupOptions: {
      output: { entryFileNames: "cli.js", codeSplitting: false, banner: "#!/usr/bin/env node" },
    },
  },
});
