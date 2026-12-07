import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    moodle: "src/cli-entry.ts",
  },
  format: ["esm"],
  target: "node22",
  platform: "node",
  bundle: true,
  clean: true,
  sourcemap: false,
  dts: false,
  splitting: true,
  minify: true,
  banner: {
    js: "#!/usr/bin/env node",
  },
  outExtension: () => ({ js: ".js" }),
  outDir: "dist",
});
