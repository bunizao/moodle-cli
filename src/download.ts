import { storedPath, pathSegment, fileNameSegment } from "./file-paths.js";
import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdir, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { parse } from "node-html-parser";

import type { MoodleClient } from "./client.js";
import { mapLimit } from "./concurrency.js";
import { CliError, ConfigError, NotFoundError, UsageError } from "./errors.js";
import type { Activity, Resource, Section } from "./models.js";
import { parseCourseContentsHtml } from "./scraper.js";
import { sitePath, siteUrl } from "./site-root.js";

export interface DownloadRequest {
  source: string;
  destination?: string;
  directory?: string;
  force?: boolean;
  /** Name each file and where it would go, writing nothing. */
  dryRun?: boolean;
  /** Called before each file, so a terminal can say which one is moving. */
  onFile?: (index: number, total: number, name: string) => void;
}

export interface DownloadReceipt {
  file_path: string;
  filename: string;
  bytes_written: number;
  content_type: string;
  source_url: string;
  final_url: string;
}

// "exists": a file with that name is already in the directory, so a rerun resumes
// instead of failing. "unavailable": Moodle would not hand over that one item.
export interface SkippedDownload {
  name: string;
  reason: "exists" | "unavailable";
  source_url: string;
  file_path?: string;
  detail?: string;
}

export interface DownloadResult {
  files: DownloadReceipt[];
  skipped: SkippedDownload[];
  total: number;
  // Set on a dry run: files lists what would be saved, and bytes_written is 0.
  dry_run?: true;
}

export interface ResolvedDownload {
  response: Response;
  sourceUrl: string;
  requestUrl: string;
  targetName?: string;
}

interface DownloadTarget {
  directory?: string;
  url: string;
  sourceUrl: string;
  name?: string;
}

// Activity types that carry files a person can save from the web page.
export const DOWNLOADABLE_TYPES = ["resource", "folder", "assign"];

const ACCEPTED_SOURCE_HINT = "Use an activity ID, a same-site activity, section or pluginfile URL, or a UNIT TASK phrase.";
const FILE_SYSTEM_ERROR_CODES = new Set([
  "EACCES",
  "EBUSY",
  "EDQUOT",
  "EEXIST",
  "EISDIR",
  "ELOOP",
  "EMFILE",
  "ENAMETOOLONG",
  "ENFILE",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "EPERM",
  "EROFS",
]);

export async function downloadMoodleFiles(
  client: MoodleClient,
  request: DownloadRequest,
  signal?: AbortSignal,
): Promise<DownloadResult> {
  try {
    return await downloadAll(client, request, signal);
  } catch (error) {
    // An abort surfaces from whichever request was in flight, often as a network error.
    throwIfCancelled(signal);
    throw error;
  }
}

const DOWNLOAD_CONCURRENCY = 6;

type StagedDownload =
  | { kind: "unavailable"; skipped: SkippedDownload }
  | { kind: "dry"; upstream: string; resolved: ResolvedDownload }
  | { kind: "exists"; upstream: string; resolved: ResolvedDownload }
  | { kind: "pending_exists"; upstream: string; resolved: ResolvedDownload }
  | { kind: "downloaded"; upstream: string; resolved: ResolvedDownload; tempPath: string; bytesWritten: number; sha1: string };

async function ensureSafeParentDirectory(directory: string, relativeDir: string): Promise<void> {
  let parent = directory;
  for (const segment of relativeDir.split(path.sep).filter(part => part && part !== ".")) {
    parent = path.join(parent, segment);
    try {
      const stat = await lstat(parent).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return undefined; });
      if (stat?.isSymbolicLink()) throw new ConfigError(`Cannot download through symbolic link '${parent}'.`);
      await mkdir(parent, { recursive: true });
    } catch (error) {
      if (error instanceof ConfigError) throw error;
      throw new ConfigError(`Cannot create local directory '${parent}'.`);
    }
  }
}

async function downloadAll(client: MoodleClient, request: DownloadRequest, signal?: AbortSignal): Promise<DownloadResult> {
  throwIfCancelled(signal);
  if (request.destination && request.directory) {
    throw new UsageError("Pass either --dest FILE or --to DIR, not both.");
  }
  const explicitDestination = request.destination ? path.resolve(request.destination) : undefined;
  if (explicitDestination && !request.force) {
    await ensureDestinationAvailable(explicitDestination);
  }

  const skipped: SkippedDownload[] = [];
  const targets = await untilCancelled(resolveTargets(client, request.source, skipped, signal), signal);
  if (explicitDestination && targets.length > 1) {
    throw new UsageError(`This source has ${targets.length} files, and --dest names exactly one.`, "Pass --to DIR to save them all.");
  }
  const directory = path.resolve(request.directory ?? process.cwd());
  if (!explicitDestination && request.directory && !request.dryRun) {
    await mkdir(directory, { recursive: true }).catch(() => {
      throw new ConfigError(`Cannot create local directory '${directory}'.`);
    });
  }

  // Monotonic superset of every filename (base or suffixed) that earlier targets could claim in
  // commitStaged: `used ⊆ reservedNames` always holds, so a miss guarantees no transitive collision.
  const reservedNames = new Set<string>();
  const pendingResponses = new Set<Response>();
  const needHeaderOrder = targets.length > 1 && !explicitDestination && !request.force && !request.dryRun;

  const batchAbort = targets.length > 1 ? new AbortController() : undefined;
  const workerSignal = batchAbort ? batchAbort.signal : signal;
  let hasError = false;
  let firstError: unknown;
  const headerWaiters = new Map<number, () => void>();
  let headersReadyUpTo = 0;
  const notifyHeaderTurn = (): void => {
    if (hasError || signal?.aborted || workerSignal?.aborted) {
      for (const wake of headerWaiters.values()) wake();
      headerWaiters.clear();
      return;
    }
    const wake = headerWaiters.get(headersReadyUpTo);
    if (wake) {
      headerWaiters.delete(headersReadyUpTo);
      wake();
    }
  };
  const waitForHeaderTurn = async (index: number): Promise<void> => {
    while (headersReadyUpTo < index && !hasError && !signal?.aborted && !workerSignal?.aborted) {
      await new Promise<void>((resolve) => {
        headerWaiters.set(index, resolve);
      });
    }
    throwIfCancelled(signal);
    throwIfCancelled(workerSignal);
    if (hasError) throw firstError;
  };
  const advanceHeaderTurn = (index: number): void => {
    if (headersReadyUpTo === index) {
      headersReadyUpTo = index + 1;
      notifyHeaderTurn();
    }
  };
  const onOuterAbort = () => {
    batchAbort?.abort();
    notifyHeaderTurn();
  };
  if (signal && batchAbort) {
    if (signal.aborted) batchAbort.abort();
    else signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const failBatch = (error: unknown): void => {
    if (!hasError) {
      hasError = true;
      firstError = error;
    }
    batchAbort?.abort();
    notifyHeaderTurn();
  };
  const activeTemps = new Set<string>();
  const safeDirPromises = new Map<string, Promise<void>>();
  const ensureSafeDir = (relativeDir: string): Promise<void> => {
    if (!relativeDir || relativeDir === ".") return Promise.resolve();
    let pending = safeDirPromises.get(relativeDir);
    if (!pending) {
      pending = ensureSafeParentDirectory(directory, relativeDir);
      safeDirPromises.set(relativeDir, pending);
    }
    return pending;
  };

  let started = 0;
  const stageTarget = async (target: DownloadTarget, index: number): Promise<StagedDownload> => {
    throwIfCancelled(signal);
    throwIfCancelled(workerSignal);
    request.onFile?.(++started, targets.length, target.name ?? "");
    let resolved: ResolvedDownload | undefined;
    let upstream: string;
    try {
      resolved = await responseOrWrapper(client, target.url, target.sourceUrl, target.name, workerSignal);
      // --dest already names the file, so a response without a usable name is fine then.
      const stored = storedPath(target.url);
      const subdirectories = stored?.[0] === "mod_folder" ? stored.slice(2, -1).map(pathSegment) : [];
      upstream = explicitDestination ? path.basename(explicitDestination) : path.join(target.directory ?? "", ...subdirectories, chooseUpstreamFilename(resolved));
    } catch (error) {
      await resolved?.response.body?.cancel().catch(() => undefined);
      // One broken link in a folder should not cost the rest of the section.
      if (targets.length > 1 && error instanceof CliError && error.code === "not_found") {
        if (needHeaderOrder) {
          await waitForHeaderTurn(index);
          advanceHeaderTurn(index);
        }
        return {
          kind: "unavailable",
          skipped: { name: target.name ?? publicUrl(target.url), reason: "unavailable", source_url: publicUrl(target.sourceUrl), detail: error.message },
        };
      }
      failBatch(error);
      throw error;
    }
    let tempPath: string | undefined;
    try {
      throwIfCancelled(signal);
      throwIfCancelled(workerSignal);
      if (request.dryRun) {
        await resolved.response.body?.cancel().catch(() => undefined);
        return { kind: "dry", upstream, resolved };
      }
      const nominalDestination = explicitDestination ?? path.join(directory, upstream);
      if (needHeaderOrder) {
        // Wait for earlier targets' headers in order before reading any body so an out-of-order
        // or transitive filename collision never speculatively streams a stalled/existing file.
        pendingResponses.add(resolved.response);
        await waitForHeaderTurn(index);
        const upstreamKey = upstream.toLowerCase();
        const collides = reservedNames.has(upstreamKey);
        uniqueFilename(upstream, reservedNames);
        advanceHeaderTurn(index);
        if (collides || await exists(nominalDestination)) {
          return { kind: "pending_exists", upstream, resolved };
        }
        pendingResponses.delete(resolved.response);
      } else if (!explicitDestination && !request.force && targets.length === 1 && await exists(nominalDestination)) {
        // Rerunning a download picks up where it stopped; --force refreshes.
        await resolved.response.body?.cancel().catch(() => undefined);
        return { kind: "exists", upstream, resolved };
      }
      if (!explicitDestination) {
        await ensureSafeDir(path.dirname(upstream));
      }
      const targetDir = explicitDestination ? path.dirname(explicitDestination) : path.dirname(nominalDestination);
      tempPath = path.join(targetDir, `.${path.basename(nominalDestination)}.moodle-${randomUUID()}.tmp`);
      activeTemps.add(tempPath);
      const { bytesWritten, sha1 } = await streamResponseToTemp(resolved.response, tempPath, nominalDestination, workerSignal);
      return { kind: "downloaded", upstream, resolved, tempPath, bytesWritten, sha1 };
    } catch (error) {
      pendingResponses.delete(resolved.response);
      await resolved.response.body?.cancel().catch(() => undefined);
      if (tempPath) {
        activeTemps.delete(tempPath);
        await unlink(tempPath).catch(() => undefined);
      }
      failBatch(error);
      throw error;
    }
  };

  try {
    const staged = new Array<StagedDownload | undefined>(targets.length);
    const files: DownloadReceipt[] = [];
    const used = new Set<string>();
    // The first file this batch saved or found under each name. A course that attaches the
    // same document to an assignment and a resource links it twice under different URLs;
    // a second copy with identical bytes is dropped instead of kept as "name (2)".
    const firstByName = new Map<string, { path: string; sha1?: string }>();

    const commitStaged = async (item: StagedDownload): Promise<void> => {
      throwIfCancelled(signal);
      throwIfCancelled(workerSignal);
      if (item.kind === "unavailable") {
        skipped.push(item.skipped);
        return;
      }
      const key = item.upstream.toLowerCase();
      const first = firstByName.get(key);
      if (item.kind === "dry") {
        const filename = explicitDestination ? path.basename(explicitDestination) : uniqueFilename(item.upstream, used);
        const destination = explicitDestination ?? path.join(directory, filename);
        if (!explicitDestination && !request.force && await exists(destination)) {
          if (!first) firstByName.set(key, { path: destination });
          skipped.push({ name: filename, reason: "exists", source_url: publicUrl(item.resolved.sourceUrl), file_path: destination });
          return;
        }
        if (!first) firstByName.set(key, { path: destination });
        files.push({
          file_path: destination,
          filename,
          bytes_written: 0,
          content_type: contentType(item.resolved.response),
          source_url: publicUrl(item.resolved.sourceUrl),
          final_url: publicUrl(item.resolved.response.url || item.resolved.requestUrl),
        });
        return;
      }
      if (item.kind === "exists") {
        const filename = uniqueFilename(item.upstream, used);
        const destination = path.join(directory, filename);
        if (!first) firstByName.set(key, { path: destination });
        skipped.push({ name: filename, reason: "exists", source_url: publicUrl(item.resolved.sourceUrl), file_path: destination });
        return;
      }
      if (item.kind === "pending_exists") {
        pendingResponses.delete(item.resolved.response);
        const filename = uniqueFilename(item.upstream, used);
        const destination = path.join(directory, filename);
        if (await exists(destination)) {
          await item.resolved.response.body?.cancel().catch(() => undefined);
          if (!first) firstByName.set(key, { path: destination });
          skipped.push({ name: filename, reason: "exists", source_url: publicUrl(item.resolved.sourceUrl), file_path: destination });
          return;
        }
        let tempPath: string | undefined;
        try {
          await ensureSafeDir(path.dirname(filename));
          tempPath = path.join(path.dirname(destination), `.${path.basename(destination)}.moodle-${randomUUID()}.tmp`);
          activeTemps.add(tempPath);
          const { bytesWritten, sha1 } = await streamResponseToTemp(item.resolved.response, tempPath, destination, workerSignal);
          if (first) {
            first.sha1 ??= await fileSha1(first.path).catch(() => "");
            if (first.sha1 && first.sha1 === sha1) {
              activeTemps.delete(tempPath);
              await unlink(tempPath).catch(() => undefined);
              used.delete(filename.toLowerCase());
              return;
            }
          }
          await commitTempFile(tempPath, destination, Boolean(request.force));
          activeTemps.delete(tempPath);
          if (!first) firstByName.set(key, { path: destination, sha1 });
          files.push({
            file_path: destination,
            filename,
            bytes_written: bytesWritten,
            content_type: contentType(item.resolved.response),
            source_url: publicUrl(item.resolved.sourceUrl),
            final_url: publicUrl(item.resolved.response.url || item.resolved.requestUrl),
          });
        } catch (error) {
          await item.resolved.response.body?.cancel().catch(() => undefined);
          if (tempPath) {
            activeTemps.delete(tempPath);
            await unlink(tempPath).catch(() => undefined);
          }
          throw error;
        }
        return;
      }

      const filename = explicitDestination ? path.basename(explicitDestination) : uniqueFilename(item.upstream, used);
      const destination = explicitDestination ?? path.join(directory, filename);
      if (!explicitDestination && !request.force && await exists(destination)) {
        activeTemps.delete(item.tempPath);
        await unlink(item.tempPath).catch(() => undefined);
        if (!first) firstByName.set(key, { path: destination });
        skipped.push({ name: filename, reason: "exists", source_url: publicUrl(item.resolved.sourceUrl), file_path: destination });
        return;
      }

      if (first && !explicitDestination) {
        first.sha1 ??= await fileSha1(first.path).catch(() => "");
        if (first.sha1 && first.sha1 === item.sha1) {
          activeTemps.delete(item.tempPath);
          await unlink(item.tempPath).catch(() => undefined);
          used.delete(filename.toLowerCase());
          return;
        }
      }

      await commitTempFile(item.tempPath, destination, Boolean(request.force));
      activeTemps.delete(item.tempPath);
      if (!first) firstByName.set(key, { path: destination, sha1: item.sha1 });
      files.push({
        file_path: destination,
        filename,
        bytes_written: item.bytesWritten,
        content_type: contentType(item.resolved.response),
        source_url: publicUrl(item.resolved.sourceUrl),
        final_url: publicUrl(item.resolved.response.url || item.resolved.requestUrl),
      });
    };

    const workerCount = Math.min(DOWNLOAD_CONCURRENCY, Math.max(1, targets.length));
    let nextIndex = 0;
    let commitIndex = 0;
    let commitTail: Promise<void> = Promise.resolve();

    // Commit finished downloads immediately in target order so cancelling a later file
    // preserves already-completed files while cleaning up only uncommitted staging temps.
    const drainCommits = (): Promise<void> => {
      commitTail = commitTail.then(async () => {
        while (!hasError && commitIndex < targets.length && staged[commitIndex] !== undefined) {
          const item = staged[commitIndex]!;
          staged[commitIndex] = undefined;
          commitIndex += 1;
          try {
            await commitStaged(item);
          } catch (error) {
            failBatch(error);
            return;
          }
        }
      });
      return commitTail;
    };

    const runWorker = async (): Promise<void> => {
      while (!hasError) {
        const index = nextIndex++;
        if (index >= targets.length) return;
        try {
          staged[index] = await stageTarget(targets[index]!, index);
          await drainCommits();
        } catch (error) {
          failBatch(error);
          return;
        }
      }
    };
    // Wait for every started worker to abort and close its file handles before cleanup runs.
    await Promise.allSettled(Array.from({ length: workerCount }, runWorker));
    await commitTail;
    if (hasError) throw firstError;

    return { files, skipped, total: files.length, ...(request.dryRun ? { dry_run: true as const } : {}) };
  } finally {
    signal?.removeEventListener("abort", onOuterAbort);
    if (pendingResponses.size) {
      await Promise.all([...pendingResponses].map((res) => res.body?.cancel().catch(() => undefined)));
      pendingResponses.clear();
    }
    if (activeTemps.size) {
      await Promise.all([...activeTemps].map((tempPath) => unlink(tempPath).catch(() => undefined)));
    }
  }
}

async function resolveTargets(client: MoodleClient, rawSource: string, skipped: SkippedDownload[], signal?: AbortSignal): Promise<DownloadTarget[]> {
  const source = rawSource.trim();
  if (/^\d+$/u.test(source)) {
    return activityTargets(client, positiveId(source, "An activity ID must be a positive integer."), true);
  }

  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new UsageError(`Unsupported download source '${source}'.`, ACCEPTED_SOURCE_HINT);
  }
  const route = sitePath(client.baseUrl, url);
  if (route === null) {
    throw new UsageError("Download URLs must use the configured Moodle site.", ACCEPTED_SOURCE_HINT);
  }
  if (route.startsWith("/pluginfile.php/")) {
    return [{ url: url.toString(), sourceUrl: url.toString() }];
  }
  if (route === "/mod/resource/view.php") {
    const id = positiveId(url.searchParams.get("id"), "A Moodle resource URL must include a positive ?id= value.");
    const sourceUrl = siteUrl(client.baseUrl, `/mod/resource/view.php?id=${id}`);
    return [{ url: url.toString(), sourceUrl }];
  }
  if (/^\/mod\/\w+\/view\.php$/u.test(route)) {
    return activityTargets(client, positiveId(url.searchParams.get("id"), "An activity URL must include a positive ?id= value."), true);
  }
  if (route === "/course/view.php" || route === "/course/section.php") {
    return dedupe(await sectionTargets(client, url, route === "/course/section.php", skipped, signal));
  }
  throw new UsageError(`Unsupported download source '${publicUrl(url.toString())}'.`, ACCEPTED_SOURCE_HINT);
}

// A section download is what the section's own web page shows: every file of every
// resource, folder and assignment on it. Some course formats render child sections
// inside a parent's page, so the page, not the flat section list, decides what is in it.
async function sectionTargets(client: MoodleClient, url: URL, bySectionId: boolean, skipped: SkippedDownload[], signal?: AbortSignal): Promise<DownloadTarget[]> {
  const section = bySectionId ? await sectionById(client, url) : await sectionPage(client, positiveId(url.searchParams.get("id"), "A course URL must include a positive ?id= value."), sectionNumber(url));
  const activities = downloadableActivities(section);
  // Bounded sliding-window fan-out: each activity is one Moodle request before any file moves.
  const batches = await mapLimit(activities, DOWNLOAD_CONCURRENCY, async (activity): Promise<{ targets: DownloadTarget[]; skipped?: SkippedDownload }> => {
    throwIfCancelled(signal);
    try {
      const directory = pathSegment(activity.name || `Activity ${activity.id}`);
      return { targets: (await activityTargets(client, activity.id, false, activity.modname)).map(target => ({ ...target, directory })) };
    } catch (error) {
      // A restricted or broken activity is reported, not fatal: the rest of the section still saves.
      if (!(error instanceof CliError) || !["not_found", "upstream", "usage"].includes(error.code)) throw error;
      return { targets: [], skipped: { name: activity.name, reason: "unavailable", source_url: publicUrl(activity.url), detail: error.message } };
    }
  });
  const targets: DownloadTarget[] = [];
  for (const batch of batches) {
    if (batch.skipped) skipped.push(batch.skipped);
    targets.push(...batch.targets);
  }
  if (!targets.length) {
    throw new NotFoundError(`Section '${section.name || section.section}' has no files to download.`);
  }
  return targets;
}

function sectionNumber(url: URL): number {
  const raw = url.searchParams.get("section") ?? url.hash.match(/^#section-(\d+)$/u)?.[1];
  if (raw === null || raw === undefined || !/^\d+$/u.test(raw)) {
    throw new UsageError("A course URL downloads one section; this one names none.", "Add &section=N, or run `moodle dl UNIT` to pick a section.");
  }
  return Number(raw);
}

// Newer Moodle links a section by its database id (course/section.php?id=...), and that
// page renders the section on its own.
async function sectionById(client: MoodleClient, url: URL): Promise<Section> {
  const id = positiveId(url.searchParams.get("id"), "A section URL must include a positive ?id= value.");
  const html = await (await client.requestAbsolute(url.toString())).text();
  if (looksLikeLoginPage(html)) {
    throw new CliError("auth", "Moodle returned a login page instead of the course section.", "Run `moodle auth login`.");
  }
  const section = parseCourseContentsHtml(html, client.baseUrl).find((candidate) => candidate.id === id);
  if (!section) throw new NotFoundError(`Section ${id} was not found.`, "Run `moodle dl UNIT` to pick a section.");
  return section;
}

export async function sectionPage(client: MoodleClient, courseId: number, sectionNumber: number): Promise<Section> {
  const url = `${client.baseUrl.replace(/\/$/u, "")}/course/view.php?id=${courseId}&section=${sectionNumber}`;
  const html = await (await client.requestAbsolute(url)).text();
  if (looksLikeLoginPage(html)) {
    throw new CliError("auth", "Moodle returned a login page instead of the course section.", "Run `moodle auth login`.");
  }
  const section = parseCourseContentsHtml(html, client.baseUrl).find((candidate) => candidate.section === sectionNumber);
  if (!section) {
    throw new NotFoundError(`Section ${sectionNumber} was not found in course ${courseId}.`, "Run `moodle dl UNIT` to pick a section.");
  }
  return section;
}

// Some sites place shortcuts to an activity in other sections (a "shadow" of the real
// assignment); its link names the real activity, so that is what gets saved.
export function downloadableActivities(section: Section): Section["activities"] {
  const seen = new Set<number>();
  const result: Section["activities"] = [];
  for (const raw of section.activities) {
    const activity = linkedActivity(raw);
    if (!DOWNLOADABLE_TYPES.includes(activity.modname) || seen.has(activity.id)) continue;
    seen.add(activity.id);
    result.push(activity);
  }
  return result;
}

function linkedActivity(activity: Activity): Activity {
  const match = /\/mod\/(\w+)\/view\.php\?(?:.*&)?id=(\d+)/u.exec(activity.url ?? "");
  return match && match[1] !== activity.modname ? { ...activity, modname: match[1], id: Number(match[2]) } : activity;
}

async function activityTargets(client: MoodleClient, activityId: number, single: boolean, knownModname?: string): Promise<DownloadTarget[]> {
  let activity: (Record<string, unknown> & { type: string });
  if (knownModname === "folder" && typeof client.getFolder === "function") {
    activity = { ...(await client.getFolder(activityId)), type: "folder" };
  } else if (knownModname === "assign" && typeof client.getAssignment === "function") {
    activity = { ...(await client.getAssignment(activityId, { includeLimits: false })), type: "assign" };
  } else if (knownModname === "resource" && typeof client.getResource === "function") {
    activity = { ...(await client.getResource(activityId)), type: "resource" };
  } else {
    activity = await client.getActivity(activityId) as unknown as (Record<string, unknown> & { type: string });
  }
  const sourceUrl = (typeof activity.url === "string" && activity.url) || `${client.baseUrl.replace(/\/$/u, "")}/mod/${activity.type}/view.php?id=${activityId}`;
  if (!DOWNLOADABLE_TYPES.includes(activity.type)) {
    throw new UsageError(`Activity ${activityId} is '${activity.type}', which has no files to download.`, ACCEPTED_SOURCE_HINT);
  }
  const entries = "file_entries" in activity && Array.isArray(activity.file_entries) ? activity.file_entries as Array<{ name?: string; url: string }> : [];
  if (activity.type === "resource" && !entries.length) {
    // A resource whose page did not name its file still resolves through the wrapper.
    const resource = activity as unknown as Resource & { type: string };
    return [{ url: resource.target_url || sourceUrl, sourceUrl, name: resource.target_name || undefined }];
  }
  if (single && !entries.length) {
    throw new NotFoundError(`Activity ${activityId} has no files to download.`);
  }
  return entries.map((entry) => ({ url: entry.url, sourceUrl, name: entry.name || undefined }));
}

function positiveId(value: string | null, message: string): number {
  const id = Number(value);
  if (!value || !Number.isSafeInteger(id) || id < 1) {
    throw new UsageError(message, ACCEPTED_SOURCE_HINT);
  }
  return id;
}

// Two folders in one section often both hold "slides.pdf"; the second one gets a suffix
// instead of silently replacing the first. Case is ignored because the default macOS
// and Windows file systems ignore it too.
function uniqueFilename(filename: string, used: Set<string>): string {
  const extension = path.extname(filename);
  const stem = filename.slice(0, filename.length - extension.length);
  let candidate = filename;
  for (let count = 2; used.has(candidate.toLowerCase()); count++) {
    candidate = `${stem} (${count})${extension}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

// The same file linked from two activities is saved once.
function dedupe(targets: DownloadTarget[]): DownloadTarget[] {
  const seen = new Set<string>();
  const result: DownloadTarget[] = [];
  for (const target of targets) {
    if (seen.has(target.url)) continue;
    seen.add(target.url);
    result.push(target);
  }
  return result;
}

async function responseOrWrapper(
  client: MoodleClient,
  requestUrl: string,
  sourceUrl: string,
  targetName: string | undefined,
  signal?: AbortSignal,
): Promise<ResolvedDownload> {
  const response = await client.requestAbsolute(requestUrl, { signal });
  if (!isHtmlWrapper(response)) {
    return { response, sourceUrl, requestUrl, targetName };
  }

  const html = await response.text();
  if (looksLikeLoginPage(html)) {
    throw new CliError("auth", "Moodle returned a login page instead of the requested file.", "Run `moodle auth login`.");
  }
  const links = resourceLinks(html, requestUrl);
  if (!links.length) {
    throw new NotFoundError(`No downloadable file was found for '${publicUrl(sourceUrl)}'.`, "Inspect the activity with `moodle activities show ID --json`.");
  }
  if (links.length > 1) {
    throw new UsageError("The resource resolved to more than one downloadable file.", "Inspect file_entries and download one file URL at a time.");
  }
  const [linkEntry] = links;
  const fileResponse = await client.requestAbsolute(linkEntry.url, { signal });
  if (isHtmlWrapper(fileResponse)) {
    const body = await fileResponse.text();
    if (looksLikeLoginPage(body)) {
      throw new CliError("auth", "Moodle returned a login page instead of the requested file.", "Run `moodle auth login`.");
    }
    throw new NotFoundError(`The Moodle resource did not resolve to a file for '${publicUrl(sourceUrl)}'.`);
  }
  return {
    response: fileResponse,
    sourceUrl,
    requestUrl: linkEntry.url,
    targetName: targetName || linkEntry.name,
  };
}

export function resourceLinks(html: string, baseUrl: string): Array<{ name: string; url: string }> {
  const root = parse(html);
  const seen = new Set<string>();
  const result: Array<{ name: string; url: string }> = [];
  for (const linkNode of root.querySelectorAll(".resourceworkaround a[href], .resourcecontent a[href], a.resourceworkaround[href]")) {
    const url = new URL(linkNode.getAttribute("href") ?? "", baseUrl).toString();
    if (url === baseUrl || seen.has(url)) continue;
    seen.add(url);
    result.push({ name: linkNode.textContent.trim(), url });
  }
  return result;
}

export function isHtmlWrapper(response: Response): boolean {
  const disposition = response.headers.get("content-disposition") ?? "";
  if (/\battachment\b/iu.test(disposition)) {
    return false;
  }
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  return type.includes("text/html") || type.includes("application/xhtml+xml");
}

export function looksLikeLoginPage(html: string): boolean {
  if (/<title>\s*(?:log in|login)/iu.test(html)) return true;
  if (!html.includes("/login/") && !html.includes("password") && !html.includes("page-login-index")) return false;
  const root = parse(html);
  return root.querySelector('form[action*="/login/"], input[name="password"], #page-login-index') !== null;
}

export function chooseUpstreamFilename(resolved: ResolvedDownload): string {
  const candidates = [
    contentDispositionFilename(resolved.response.headers.get("content-disposition")),
    resolved.targetName,
    urlFilename(resolved.response.url || resolved.requestUrl),
  ];
  for (const candidate of candidates) {
    const filename = sanitizeFilename(candidate);
    if (filename) {
      return filename;
    }
  }
  throw new NotFoundError("Moodle did not provide a safe filename.", "Pass an exact local file path with --dest.");
}

function contentDispositionFilename(value: string | null): string | undefined {
  if (!value) return undefined;
  const extended = value.match(/filename\*\s*=\s*([^;]+)/iu)?.[1]?.trim().replace(/^"|"$/gu, "");
  if (extended) {
    const encoded = extended.replace(/^[^']*'[^']*'/u, "");
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  }
  const quoted = value.match(/filename\s*=\s*"((?:\\.|[^"])*)"/iu)?.[1];
  if (quoted !== undefined) {
    return quoted.replace(/\\([\\"])/gu, "$1");
  }
  return value.match(/filename\s*=\s*([^;]+)/iu)?.[1]?.trim();
}

function urlFilename(value: string): string | undefined {
  try {
    const pathname = new URL(value).pathname;
    const encoded = pathname.slice(pathname.lastIndexOf("/") + 1);
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  } catch {
    return undefined;
  }
}

function sanitizeFilename(value: string | undefined): string | undefined {
  const basename = value?.split(/[\\/]/u).at(-1)?.replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  return basename && basename !== "." && basename !== ".." ? fileNameSegment(basename) : undefined;
}

async function fileSha1(file: string): Promise<string> {
  const digest = createHash("sha1");
  for await (const chunk of createReadStream(file)) digest.update(chunk as Buffer);
  return digest.digest("hex");
}

async function exists(destination: string): Promise<boolean> {
  try {
    await lstat(destination);
    return true;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    throw new ConfigError(`Cannot inspect local destination '${destination}'.`);
  }
}

export async function ensureDestinationAvailable(destination: string): Promise<void> {
  if (!await exists(destination)) return;
  if ((await lstat(destination)).isDirectory()) {
    throw new UsageError(`--dest names a file, and ${destination} is a directory.`, `Pass --to ${destination} to save into it.`);
  }
  throw new UsageError(`Destination already exists: ${destination}`, "Choose another --dest path or pass --force to replace this exact file.");
}

async function streamResponseToTemp(
  response: Response,
  temporaryPath: string,
  destinationForError: string,
  signal?: AbortSignal,
): Promise<{ bytesWritten: number; sha1: string }> {
  let bytesWritten = 0;
  const digest = createHash("sha1");
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytesWritten += chunk.length;
      digest.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    throwIfCancelled(signal);
    const input = response.body
      ? Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0])
      : Readable.from([]);
    await pipeline(input, counter, createWriteStream(temporaryPath, { flags: "wx" }), { signal });
    return { bytesWritten, sha1: digest.digest("hex") };
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw new CliError("cancelled", "Download cancelled.", CANCELLED_HINT);
    }
    if (error instanceof CliError) throw error;
    if (isFileSystemError(error)) {
      throw new ConfigError(`Cannot write local destination '${destinationForError}'.`);
    }
    throw new CliError("network", `Download failed while reading '${publicUrl(response.url)}'.`);
  }
}

async function commitTempFile(temporaryPath: string, destination: string, force: boolean): Promise<void> {
  try {
    if (force) {
      await rename(temporaryPath, destination);
    } else {
      try {
        await link(temporaryPath, destination);
      } catch (error) {
        if (isNodeError(error, "EEXIST")) {
          throw new UsageError(`Destination already exists: ${destination}`, "Choose another --dest path or pass --force to replace this exact file.");
        }
        throw error;
      }
      await unlink(temporaryPath);
    }
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    if (error instanceof CliError) throw error;
    if (isFileSystemError(error)) {
      throw new ConfigError(`Cannot write local destination '${destination}'.`);
    }
    throw error;
  }
}

function contentType(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";", 1)[0].trim();
}

export function publicUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (key !== "id" && key !== "forcedownload" && key !== "download") {
        url.searchParams.delete(key);
      }
    }
    return url.toString();
  } catch {
    return "the requested Moodle file";
  }
}

// Finished files stay, and a rerun skips them, so starting again costs nothing.
const CANCELLED_HINT = "Run it again to pick up where it stopped.";

// Finding files makes Moodle calls that take no signal and can run for seconds. Nothing
// is written yet, so Ctrl+C stops waiting on them rather than on the slowest one.
function untilCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  work.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(new CliError("cancelled", "Download cancelled.", CANCELLED_HINT));
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new CliError("cancelled", "Download cancelled.", CANCELLED_HINT);
  }
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function isFileSystemError(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && typeof error.code === "string"
    && FILE_SYSTEM_ERROR_CODES.has(error.code);
}
