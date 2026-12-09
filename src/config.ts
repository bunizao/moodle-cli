import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { createUi, isAgentEnvironment, type Ui } from "@bunizao/cli-kit";

import { showWordmark } from "./wordmark.js";
import { CONFIG_DIR_NAME, CONFIG_FILENAME, ENV_MOODLE_BASE_URL, ENV_MOODLE_CONFIG, ENV_MOODLE_URL } from "./constants.js";
import { ConfigError } from "./errors.js";
import { writeFileAtomic } from "./atomic-write.js";
import type { DiscoveredSite } from "./site-discovery.js";
import { sameSiteRoot } from "./site-root.js";

export interface MoodleConfig extends Record<string, unknown> {
  baseUrl: string;
}

export interface ConfigOptions {
  cwd?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  stdin?: Pick<NodeJS.ReadStream, "isTTY">;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  prompt?: (label: string) => Promise<string>;
  fetch?: typeof fetch;
  fs?: ConfigFs;
}

export interface ConfigFs {
  readFile: typeof readFile;
  write: (path: string, content: string) => Promise<void>;
}

const nodeFs: ConfigFs = { readFile, write: (path, content) => writeFileAtomic(path, content) };

export function cwdConfigPath(cwd = process.cwd()): string {
  return join(cwd, CONFIG_FILENAME);
}

export function userConfigPath(homeDir = homedir()): string {
  return join(homeDir, CONFIG_DIR_NAME, CONFIG_FILENAME);
}

/**
 * Normalize a configured site root. Moodle may be installed under any path, so a path is
 * kept; what this cannot tell is whether the path is the install root or a page inside
 * it. Interactive setup answers that by asking the site (see site-discovery.ts).
 */
export function normalizeBaseUrl(value: string): string {
  const raw = value.trim();
  if (!raw) {
    throw new ConfigError("Base URL cannot be empty.");
  }
  if (!raw.includes("://")) {
    throw new ConfigError("Base URL must include the scheme, for example https://school.example.edu");
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError("Base URL must be a valid URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError("Base URL must start with http:// or https://");
  }
  if (!parsed.hostname) {
    throw new ConfigError("Base URL must include a hostname");
  }
  if (parsed.search || parsed.hash) {
    throw new ConfigError("Base URL must not include query parameters or fragments");
  }

  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`;
}

export async function loadConfig(options: ConfigOptions = {}): Promise<MoodleConfig> {
  const env = options.env ?? process.env;
  if (env[ENV_MOODLE_BASE_URL]) {
    return { baseUrl: normalizeBaseUrl(env[ENV_MOODLE_BASE_URL]) };
  }
  if (env[ENV_MOODLE_URL]) {
    (options.stderr ?? process.stderr).write(`${ENV_MOODLE_URL} is deprecated; use ${ENV_MOODLE_BASE_URL}.\n`);
    return { baseUrl: normalizeBaseUrl(env[ENV_MOODLE_URL]) };
  }

  const loaded = await loadExistingConfig(options);
  if (loaded.config.base_url) {
    return toMoodleConfig(loaded.config, normalizeBaseUrl(String(loaded.config.base_url)));
  }

  if (!isInteractive(options)) {
    throw new ConfigError(missingBaseUrlMessage(loaded.path, options), "Set MOODLE_BASE_URL or run `moodle` once in an interactive shell.");
  }

  const baseUrl = await promptForBaseUrl(options);
  const targetPath = loaded.path ?? userConfigPath(options.homeDir);
  await saveConfigFile(targetPath, { ...loaded.config, base_url: baseUrl }, options);
  return toMoodleConfig(loaded.config, baseUrl);
}

export async function promptForBaseUrl(options: ConfigOptions = {}): Promise<string> {
  const { discoverSite, parseSiteInput } = await import("./site-discovery.js");
  // An injected prompt (tests) means plain lines; a real terminal gets the guided setup.
  const ui = createUi({ input: process.stdin, output: (options.stderr ?? process.stderr) as Writable, ...(options.prompt ? { interactive: false } : {}) });
  const prompt = options.prompt ?? defaultPrompt(ui);
  const confirm = async (message: string): Promise<boolean> =>
    ui.interactive ? ui.confirm(message, { initial: true }) : /^y/iu.test((await prompt(`${message} (y/n)`)).trim());
  showWordmark(ui);
  ui.intro("Moodle setup");
  ui.note([
    "Paste the address of your Moodle site. Any page works: the front page, your dashboard, or a course.",
    "The address is checked with the site itself, so a site under a path such as /moodle is found too.",
    `Runtime: ${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`}. Browser SQLite needs Bun or Node 22.13+. Run moodle doctor for diagnostics.`,
  ].join("\n"), "Connect to Moodle");

  while (true) {
    let raw: string;
    let input: URL;
    try {
      raw = await prompt("Moodle address");
      input = parseSiteInput(raw);
    } catch (error) {
      ui.warn(error instanceof Error ? error.message : String(error));
      continue;
    }

    const spin = ui.spinner();
    spin.start(`Looking for Moodle at ${input.host}`);
    const result = await discoverSite(raw, { fetch: options.fetch });
    switch (result.kind) {
      case "found":
        spin.stop(`Found ${describeSite(result.site)}`);
        return result.site.root;
      case "elsewhere":
        spin.stop(`${input.host} leads to ${describeSite(result.site)}`);
        if (await confirm(`Use ${result.site.root}?`)) return result.site.root;
        break;
      case "redirected":
        spin.error(`${input.host} sends you on to ${result.host}, which is not Moodle`);
        ui.info("If that is your sign-in page, sign in, then paste the address of any Moodle page you land on.");
        break;
      case "not_found":
        spin.error(`No Moodle found at ${input.host}${input.pathname === "/" ? "" : input.pathname}`);
        ui.info("Open Moodle in your browser and paste the address of any page there, such as a course.");
        break;
      case "unreachable":
        spin.error(result.message);
        break;
    }
  }
}

function describeSite(site: DiscoveredSite): string {
  return site.sitename ? `${site.sitename} at ${site.root}` : site.root;
}

/** Save a site root to the config file in use (or the user config), keeping other settings. */
export async function saveBaseUrl(baseUrl: string, options: ConfigOptions = {}): Promise<string> {
  return saveConfigSetting("base_url", normalizeBaseUrl(baseUrl), options);
}


/** Save one top-level setting to the config file in use (or the user config), keeping the rest. */
export async function saveConfigSetting(key: string, value: unknown, options: ConfigOptions = {}): Promise<string> {
  const loaded = await loadExistingConfig(options);
  const path = loaded.path ?? userConfigPath(options.homeDir);
  await saveConfigFile(path, { ...loaded.config, [key]: value }, options);
  return path;
}

/**
 * One setting from the user's own config file, ignoring a project's config.yaml and
 * MOODLE_CONFIG: for consent a repository someone cloned must not be able to grant.
 */
export async function readUserConfigSetting(key: string, options: ConfigOptions = {}): Promise<unknown> {
  return (await readConfigFile(userConfigPath(options.homeDir), options))?.[key];
}

/** Save one setting to the user's own config file, keeping the rest of it. */
export async function saveUserConfigSetting(key: string, value: unknown, options: ConfigOptions = {}): Promise<string> {
  const path = userConfigPath(options.homeDir);
  const config = await readConfigFile(path, options) ?? {};
  await saveConfigFile(path, { ...config, [key]: value }, options);
  return path;
}

export type SiteCorrection =
  | {
    kind: "moved";
    from: string;
    to: string;
    /** The config file now holding the corrected address, or null when it came from the environment. */
    savedTo: string | null;
    /** The variable to change by hand when the address came from the environment. */
    envVar?: string;
  }
  /** Nothing at the address answered as Moodle, so signing in there cannot help. */
  | { kind: "absent"; from: string };

/**
 * Ask the configured site where Moodle really lives, and repair a saved address that is
 * wrong: a page inside the install, or a host root when Moodle lives under a path. Only
 * an answer on the same host is applied, because the session cookie follows this address.
 * Called after a failure, so a working setup never pays for the extra requests.
 */
export async function correctBaseUrl(baseUrl: string, options: ConfigOptions = {}): Promise<SiteCorrection | null> {
  const { discoverSite } = await import("./site-discovery.js");
  const result = await discoverSite(baseUrl, { fetch: options.fetch }).catch(() => null);
  // Only an error status counts: a page that loads but lacks Moodle's markers may still be
  // a customised Moodle, and its sign-in hints are worth more than a guess.
  if (result?.kind === "not_found" && (result.status ?? 0) >= 400) return { kind: "absent", from: baseUrl };
  if (result?.kind !== "found" || sameSiteRoot(result.site.root, baseUrl)) return null;
  const to = result.site.root;
  const env = options.env ?? process.env;
  const envVar = [ENV_MOODLE_BASE_URL, ENV_MOODLE_URL].find(name => env[name]);
  if (envVar) return { kind: "moved", from: baseUrl, to, savedTo: null, envVar };
  const loaded = await loadExistingConfig(options);
  if (!loaded.path || !loaded.config.base_url) return null;
  await saveConfigFile(loaded.path, { ...loaded.config, base_url: to }, options);
  return { kind: "moved", from: baseUrl, to, savedTo: loaded.path };
}

export function missingBaseUrlMessage(configPath: string | null, options: ConfigOptions = {}): string {
  const targetPath = configPath ?? userConfigPath(options.homeDir);
  return [
    "No base_url configured.",
    `Add base_url to ${targetPath} or set MOODLE_BASE_URL.`,
    "Required format:",
    "  base_url: https://school.example.edu",
    "Use the address Moodle lives at, with its path if it has one, for example https://school.example.edu/moodle.",
    "Run `moodle` in an interactive shell to have it found from any page address.",
  ].join("\n");
}

async function loadExistingConfig(options: ConfigOptions): Promise<{ config: Record<string, unknown>; path: string | null }> {
  const env = options.env ?? process.env;
  const explicitPath = env[ENV_MOODLE_CONFIG];
  const paths = [explicitPath, cwdConfigPath(options.cwd), userConfigPath(options.homeDir)].filter(
    (value): value is string => Boolean(value),
  );
  for (const path of paths) {
    const config = await readConfigFile(path, options);
    if (config) {
      return { config, path };
    }
  }
  return { config: {}, path: explicitPath ?? null };
}

async function readConfigFile(path: string, options: ConfigOptions): Promise<Record<string, unknown> | null> {
  const fs = options.fs ?? nodeFs;
  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }

  const simple = parseSimpleYaml(raw);
  const parsed = simple ?? (await import("yaml")).default.parse(raw) ?? {};
  if (!isRecord(parsed)) {
    throw new ConfigError(`${path} must contain a YAML object.`);
  }
  return parsed;
}

/**
 * Fast-path parser for flat `key: value` config files (~44 ms faster than loading `yaml`).
 * Returns null for empty/comment-only files, nested mappings, sequences, anchors, tags,
 * YAML 1.2 typed literals, or anything non-trivial so `yaml` handles exact semantics/errors.
 */
function parseSimpleYaml(raw: string): Record<string, unknown> | null {
  const result: Record<string, unknown> = {};
  let entryCount = 0;
  for (const rawLine of raw.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^[\s\-{[\]|>&*!?%]|^(?:---|\.\.\.)/u.test(rawLine)) return null;
    const match = /^([A-Za-z_][A-Za-z0-9_.-]*):[ \t]+(.+)$/u.exec(rawLine);
    if (!match) return null;
    const [, key, rest] = match;
    if (
      key === "__proto__"
      || key === "constructor"
      || key === "prototype"
      || /^(?:true|false|null|yes|no|on|off|y|n|~|\.(?:nan|inf))$/iu.test(key)
    ) {
      return null;
    }
    if (Object.hasOwn(result, key)) return null;
    const val = rest.trim();
    if (!val || /^[[\]{}|>&*!?@`]/u.test(val)) return null;
    if (val.startsWith('"')) {
      if (val.length < 2 || !val.endsWith('"')) return null;
      try {
        const parsed: unknown = JSON.parse(val);
        if (typeof parsed !== "string") return null;
        result[key] = parsed;
      } catch {
        return null;
      }
      entryCount += 1;
      continue;
    }
    if (val.startsWith("'")) {
      if (val.length < 2 || !val.endsWith("'") || val.slice(1, -1).includes("'")) return null;
      result[key] = val.slice(1, -1);
      entryCount += 1;
      continue;
    }
    if (val.includes("#") || val.includes(": ") || val.includes("'") || val.includes('"') || val.includes("!!")) return null;
    if (val === "true") result[key] = true;
    else if (val === "false") result[key] = false;
    else if (val === "null" || val === "~") result[key] = null;
    else if (/^(?:true|false|null|yes|no|on|off|y|n)$/iu.test(val)) return null;
    else if (/^[+-]?(?:0[xXoObB]|(?:\d+\.?\d*|\.\d+)[eE]|\.[0-9]|\.(?:inf|nan)|0\d)/iu.test(val)) return null;
    else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(val)) result[key] = Number(val);
    else result[key] = val;
    entryCount += 1;
  }
  return entryCount > 0 ? result : null;
}

async function saveConfigFile(path: string, config: Record<string, unknown>, options: ConfigOptions): Promise<void> {
  const fs = options.fs ?? nodeFs;
  const YAML = (await import("yaml")).default;
  await fs.write(path, YAML.stringify(config, { sortMapEntries: true }));
}

function toMoodleConfig(config: Record<string, unknown>, baseUrl: string): MoodleConfig {
  const { base_url: _baseUrl, ...rest } = config;
  return { ...rest, baseUrl };
}

function defaultPrompt(ui: Ui): (label: string) => Promise<string> {
  return (label) => ui.text(label, { placeholder: "https://school.example.edu/my/" });
}

// Only a person gets the setup prompt. An agent shell with a pty is told what to set instead.
function isInteractive(options: ConfigOptions): boolean {
  return Boolean((options.stdin ?? process.stdin).isTTY) && !isAgentEnvironment(options.env ?? process.env);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}
