#!/usr/bin/env node
// Runs `moodle mcp serve` from moodle-cli. Other `moodle mcp` commands save the path of the
// running CLI in client configs and renewal jobs, so they need an installed moodle-cli, not npx.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const manifestPath = createRequire(import.meta.url).resolve("moodle-cli/package.json");
const { default: manifest } = await import(pathToFileURL(manifestPath).href, { with: { type: "json" } });
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-V")) {
  console.log(manifest.version);
  process.exit(0);
}
if (args.some((arg) => arg !== "--stdio")) {
  const help = args.includes("--help") || args.includes("-h");
  console.error("moodle-cli-mcp starts the local Moodle MCP server over stdio and takes no commands.\nTo sign in or deploy a remote server, install the CLI: npm install -g moodle-cli");
  process.exit(help ? 0 : 2);
}
const bin = join(dirname(manifestPath), manifest.bin["moodle"]);
process.argv = [process.execPath, bin, "mcp", "serve"];
await import(pathToFileURL(bin).href);
