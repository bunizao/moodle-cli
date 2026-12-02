import { defineConfig, type Options } from "tsup";

// `moodle-cli/core` and `moodle-cli/sign-in`: dependencies stay external so the host bundles one
// copy of each. Core is runtime-neutral; sign-in reads browser cookie stores and spawns Chromium
// and `okta`, so it targets Node. Types come from tsconfig.core.json and tsconfig.sign-in.json;
// tsup's own dts step does not run on TypeScript 7.
const shared: Options = {
  format: "esm",
  target: "es2022",
  bundle: true,
  clean: false,
  sourcemap: false,
  dts: false,
  splitting: false,
  outExtension: () => ({ js: ".js" }),
};

export default defineConfig([
  { ...shared, entry: { core: "src/core.ts" }, platform: "neutral", outDir: "dist/core" },
  { ...shared, entry: { "sign-in": "src/sign-in.ts" }, platform: "node", outDir: "dist/sign-in" },
]);
