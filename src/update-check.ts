// Node half of the update check: a once-a-day cache under the config directory,
// a startup notice on stderr, and the package-manager commands `moodle update` runs.

import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { arch, homedir, platform } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "./constants.js";
import { findExecutable, selfCommand, spawnTarget, type SelfCommand } from "./mcp/self-command.js";
import { fetchLatestVersion, GITHUB_RELEASES_URL, isNewerVersion, standaloneAssetUrl, standaloneUpdateHint, updateHint, UPDATE_CHECK_TTL_MS, UPDATE_RETRY_MS, type LatestVersionRecord } from "./update-core.js";
import { VERSION } from "./version.js";

export const UPDATE_CACHE_FILENAME = "update-check.json";
export const ENV_NO_UPDATE_CHECK = "MOODLE_NO_UPDATE_CHECK";

interface UpdateCache extends Partial<LatestVersionRecord> {
  notified_at?: number;
  failed_at?: number;
}

export interface UpdateCheckOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export function updateCachePath(homeDir = homedir()): string {
  return join(homeDir, CONFIG_DIR_NAME, UPDATE_CACHE_FILENAME);
}

export async function readUpdateCache(homeDir?: string): Promise<UpdateCache> {
  try {
    const parsed = JSON.parse(await readFile(updateCachePath(homeDir), "utf8")) as UpdateCache;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function writeUpdateCache(cache: UpdateCache, homeDir?: string): Promise<void> {
  const file = updateCachePath(homeDir);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, `${JSON.stringify(cache)}\n`, { mode: 0o600 });
}

/** Ask npm once and remember the answer; returns the latest version or null when offline. */
export async function refreshLatestVersion(options: UpdateCheckOptions = {}): Promise<string | null> {
  const latest = await fetchLatestVersion(options.fetchImpl);
  const now = (options.now ?? Date.now)();
  const cache = await readUpdateCache(options.homeDir);
  await writeUpdateCache(latest ? { ...cache, latest, checked_at: now, failed_at: undefined } : { ...cache, failed_at: now }, options.homeDir);
  return latest;
}

function refreshDue(cache: UpdateCache, now: number): boolean {
  if (now - (cache.checked_at ?? 0) < UPDATE_CHECK_TTL_MS) return false;
  return now - (cache.failed_at ?? 0) >= UPDATE_RETRY_MS;
}

// Commands that run unattended, print machine output for tooling, or are the
// update itself must stay silent; a notice on them would confuse a parser or a log.
// Coverage prints the version itself.
const QUIET_COMMANDS = new Set(["update", "dev", "completion", "commands", "skills", "mcp", "doctor", "coverage"]);

const SKIP_FLAGS = new Set(["--version", "-V", "--help", "-h"]);

export function startupCheckApplies(args: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[ENV_NO_UPDATE_CHECK] || env.CI) return false;
  if (args.some((arg) => SKIP_FLAGS.has(arg))) return false;
  const first = args.find((arg) => !arg.startsWith("-"));
  return first === undefined || !QUIET_COMMANDS.has(first);
}

export interface UpdateOffer {
  current: string;
  latest: string;
  hint: string;
  /** Set when a screen already showed the offer, so the closing notice stays quiet. */
  shown: boolean;
}

const offerCaches = new WeakMap<UpdateOffer, UpdateCache>();

/**
 * The newer release the cache already knows of. A stale cache is refreshed in a
 * detached child, so no command waits on npm; the answer shows up on a later run.
 */
export async function updateOffer(args: readonly string[], options: UpdateCheckOptions = {}): Promise<UpdateOffer | undefined> {
  const env = options.env ?? process.env;
  if (!startupCheckApplies(args, env)) return undefined;
  const now = (options.now ?? Date.now)();
  const cache = await readUpdateCache(options.homeDir);
  if (refreshDue(cache, now)) spawnRefresh(env);
  if (!isNewerVersion(cache.latest, VERSION)) return undefined;
  const hint = selfCommand().args.length ? updateHint(VERSION, cache.latest!) : standaloneUpdateHint(VERSION, cache.latest!);
  const offer: UpdateOffer = { current: VERSION, latest: cache.latest!, hint, shown: false };
  offerCaches.set(offer, cache);
  return offer;
}

/**
 * Print the offer after the command's own output, at most once a day. Printed first,
 * it scrolled away above the screen or sat under a loading spinner and went unread.
 */
export async function updateNotice(offer: UpdateOffer | undefined, stderr: { write(chunk: string): unknown }, options: UpdateCheckOptions = {}): Promise<void> {
  if (!offer || offer.shown) return;
  const now = (options.now ?? Date.now)();
  const cache = offerCaches.get(offer) ?? await readUpdateCache(options.homeDir);
  if (now - (cache.notified_at ?? 0) < UPDATE_CHECK_TTL_MS) return;
  stderr.write(`\n${offer.hint}\n`);
  const updated = { ...cache, notified_at: now };
  offerCaches.set(offer, updated);
  await writeUpdateCache(updated, options.homeDir);
}

function spawnRefresh(env: NodeJS.ProcessEnv): void {
  const self = selfCommand();
  try {
    const child = spawn(self.command, [...self.args, "update", "--check", "--quiet"], { detached: true, stdio: "ignore", env: { ...env, [ENV_NO_UPDATE_CHECK]: "1" } });
    child.unref();
  } catch {
    /* A refresh that cannot start is retried on the next command. */
  }
}

export type InstallKind = "bun" | "npm" | "standalone";

/** Which installer owns this binary: bun's global store, npm's, or a downloaded standalone build. */
export function detectInstallKind(argv: readonly string[] = process.argv, execPath = process.execPath): InstallKind {
  const self = selfCommand(argv, execPath);
  if (!self.args.length) return "standalone";
  let script = self.args[0];
  try { script = realpathSync(script); } catch { /* Keep the unresolved path. */ }
  return /[\\/]\.bun[\\/]/u.test(script) || /[\\/]bun[\\/]install[\\/]global[\\/]/u.test(script) ? "bun" : "npm";
}

/**
 * The installer invocation for one exact release. Asking for "latest" would let a registry
 * mirror that has not synced yet install an older build, which then fails the version check.
 */
export function installCommand(kind: InstallKind, version: string, script?: string, host = platform()): SelfCommand | null {
  const spec = `moodle-cli@${version}`;
  if (kind === "bun") return { command: findExecutable("bun") ?? "bun", args: ["add", "--global", spec] };
  if (kind !== "npm") return null;
  // The npm first on PATH can belong to another Node (nvm, Volta, Homebrew) and would
  // update a different install; the prefix that holds the running copy is the one to replace.
  const prefix = script ? npmGlobalPrefix(script, host) : undefined;
  return { command: findExecutable("npm") ?? "npm", args: ["install", "-g", ...(prefix ? ["--prefix", prefix] : []), spec] };
}

/** The npm global prefix a script was installed under, or undefined when it is not a global install. */
export function npmGlobalPrefix(script: string, host = platform()): string | undefined {
  let path = script;
  try { path = realpathSync(script); } catch { /* Keep the unresolved path. */ }
  // Windows keeps global packages directly under the prefix; everywhere else under lib/.
  const layout = host === "win32" ? /^(.+)[\\/]node_modules[\\/]moodle-cli[\\/]/u : /^(.+)[\\/]lib[\\/]node_modules[\\/]moodle-cli[\\/]/u;
  return layout.exec(path)?.[1];
}

/**
 * Swap a standalone binary for the published one. The download lands beside the
 * binary and must run and report the expected version before it is renamed over it,
 * so a truncated file or a proxy's error page never replaces a working executable,
 * and the running process keeps its already-mapped file.
 */
export async function replaceStandalone(execPath: string, version: string, fetchImpl: typeof fetch = fetch, host = { platform: platform(), arch: arch() }, probe: (file: string) => string | null = file => readOutput(file, ["--version"])): Promise<string | null> {
  const url = standaloneAssetUrl(version, host.platform, host.arch);
  if (!url) return `No standalone build is published for ${host.platform}-${host.arch}. See ${GITHUB_RELEASES_URL}`;
  const staging = `${execPath}.${process.pid}.download`;
  try {
    const response = await fetchImpl(url, { redirect: "follow" });
    if (!response.ok) return `Download failed with HTTP ${response.status} for ${url}`;
    await writeFile(staging, new Uint8Array(await response.arrayBuffer()), { mode: 0o755 });
    await chmod(staging, 0o755);
    const reported = probe(staging)?.trim();
    if (reported !== version) {
      await rm(staging, { force: true });
      return `The downloaded build reports ${reported || "nothing"} instead of ${version}; kept the current binary.`;
    }
    await rename(staging, execPath);
    return null;
  } catch (error) {
    await rm(staging, { force: true });
    return `Could not replace ${execPath}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function readOutput(command: string, args: string[]): string | null {
  // A binary that hangs must not hang the update, and a probe must not start its own update check.
  const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, env: { ...process.env, [ENV_NO_UPDATE_CHECK]: "1" } });
  return result.status === 0 ? result.stdout : null;
}

export interface RunUpdateOptions extends UpdateCheckOptions {
  runCommand?: (command: string, args: string[]) => SpawnSyncReturns<Buffer>;
  /** Runs a command for its stdout; used to read the version the updated install reports. */
  readOutput?: (command: string, args: string[]) => string | null;
  argv?: readonly string[];
  execPath?: string;
  /** Present when a managed Worker exists; true when its release digest is behind this package. */
  workerBehind?: boolean;
}

export interface UpdateReport {
  current: string;
  latest: string | null;
  install: InstallKind;
  updated: boolean;
  deployed: boolean;
  /** False when an installer or the deploy exited non-zero. */
  ok: boolean;
  note: string;
}

/** Upgrade the package with its own installer, then let the new binary redeploy the Worker. */
export async function runUpdate(options: RunUpdateOptions): Promise<UpdateReport> {
  // Installer and deploy chatter goes to stderr, so `moodle update --json` keeps stdout for its report.
  const run = options.runCommand ?? ((command: string, args: string[]) => {
    const target = spawnTarget(command, args);
    return spawnSync(target.command, target.args, { stdio: ["inherit", 2, "inherit"], env: options.env, shell: target.shell });
  });
  const install = detectInstallKind(options.argv, options.execPath);
  const latest = await refreshLatestVersion(options);
  const report: UpdateReport = { current: VERSION, latest, install, updated: false, deployed: false, ok: true, note: "" };
  const newer = isNewerVersion(latest ?? undefined, VERSION);
  // The process that ran the installer is still the old code. The install it belongs to
  // was replaced in place, so its own script path (or the swapped standalone binary) is
  // the updated one; a `moodle` found on PATH could be a different, older install.
  const self = selfCommand(options.argv, options.execPath);
  if (newer) {
    const command = installCommand(install, latest!, self.args[0]);
    if (command) {
      const result = run(command.command, command.args);
      if (result.status !== 0) { report.ok = false; report.note = `${command.command} exited with ${result.status ?? "a signal"}; the package was not updated. A registry mirror that has not synced ${latest} yet fails this way; retry later.`; return report; }
    } else {
      const probe = (file: string) => (options.readOutput ?? readOutput)(file, ["--version"]);
      const failure = await replaceStandalone(options.execPath ?? process.execPath, latest!, options.fetchImpl, undefined, probe);
      if (failure) { report.ok = false; report.note = `${standaloneUpdateHint(VERSION, latest!)} ${failure}`; return report; }
    }
    const installed = (options.readOutput ?? readOutput)(self.command, [...self.args, "--version"])?.trim();
    if (installed !== latest) {
      report.ok = false;
      report.note = `The installer finished but ${self.args[0] ?? self.command} reports ${installed || "no version"} instead of ${latest}; another moodle install may be on PATH.`;
      return report;
    }
    report.updated = true;
  }
  const unreachable = latest === null ? "The npm registry could not be reached, so the installed version was not checked." : "";
  if (options.workerBehind === undefined) {
    report.ok = !unreachable;
    report.note = unreachable || (newer ? `Updated to ${latest}.` : "Already up to date.");
    return report;
  }
  if (!newer && !options.workerBehind) {
    report.ok = !unreachable;
    report.note = unreachable ? `${unreachable} The Worker is current.` : "Package and Worker are up to date.";
    return report;
  }
  // The person already said yes to `moodle update`; the child must not ask again or refuse in a pipe.
  const result = run(self.command, [...self.args, "mcp", "deploy", "--yes"]);
  report.deployed = result.status === 0;
  report.ok = report.deployed && !unreachable;
  report.note = [unreachable, report.deployed ? `Worker redeployed from ${newer ? latest : VERSION}.` : "Worker deploy failed; run moodle mcp deploy to retry."].filter(Boolean).join(" ");
  return report;
}
