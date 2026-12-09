import type { MoodleFile, MoodleGateway } from "../mcp/gateway.js";

const DEFAULT_MAX_ENTRIES = 128;
const MAX_MEMORY_FILES = 4;
const MAX_MEMORY_FILE_BYTES = 4 * 1024 * 1024;
const MAX_EDGE_CACHE_FILE_BYTES = 8 * 1024 * 1024;
const EDGE_FILE_TTL_SECONDS = 300;
const FILE_MEMORY_TTL_MS = 60_000;

const TTL = {
  user: 60_000,
  courses: 60_000,
  course: 60_000,
  activities: 60_000,
  activity: 60_000,
  quizAttempt: 60_000,
  grades: 60_000,
  forums: 60_000,
  newsForums: 60_000,
  threads: 45_000,
  thread: 45_000,
  forumSearch: 45_000,
  overview: 30_000,
  due: 30_000,
  calendar: 30_000,
  messages: 20_000,
} as const;

interface CacheEntry<T = unknown> {
  value: T;
  expiresAt: number;
}

interface FileCacheEntry {
  value: MoodleFile;
  expiresAt: number;
}

export interface CloudflareCacheLike {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
  delete?(request: Request | string): Promise<boolean>;
}

export type CachedMoodleGateway = MoodleGateway & {
  /** Advance cache generation, clear memory/in-flight caches, and optionally purge written edge entries. */
  invalidate(purgeEdge?: boolean): Promise<void>;
};

export interface CachedGatewayOptions {
  now: () => number;
  /** Session-scoped secret string hashed with SHA-256 before forming edge Cache API keys. */
  fileCacheScope: string;
  /** Durable cache epoch (or getter) included in edge keys so recreated gateways never collide with prior edge entries. */
  cacheEpoch?: number | (() => number);
  /** Invoked when the gateway invalidates after a mutation so callers can persist an epoch bump. */
  onInvalidate?: () => Promise<void> | void;
  maxEntries?: number;
  edgeCache?: CloudflareCacheLike | null;
  waitUntil?: (promise: Promise<unknown>) => void;
}

const TEXT_ENCODER = new TextEncoder();

async function sha256Hex(input: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(input)));
  let hex = "";
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function defaultEdgeCache(): CloudflareCacheLike | null {
  const cachesGlobal = (globalThis as { caches?: { default?: CloudflareCacheLike } }).caches;
  return cachesGlobal?.default ?? null;
}

function stableKey(prefix: string, input?: unknown): string {
  if (input === undefined) return prefix;
  if (typeof input === "string" || typeof input === "number" || typeof input === "boolean") {
    return `${prefix}:${input}`;
  }
  if (typeof input === "object" && input !== null) {
    const record = input as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    let out = `${prefix}:{`;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const v = record[k];
      if (v === undefined) continue;
      if (out.length > prefix.length + 2) out += ",";
      out += `${k}=${JSON.stringify(v)}`;
    }
    return `${out}}`;
  }
  return `${prefix}:${JSON.stringify(input)}`;
}

/**
 * Wraps a `MoodleGateway` with a bounded in-DO LRU/TTL cache, in-flight request
 * coalescing, and optional Cloudflare Cache API (`caches.default`) backing for
 * immutable `getFile` payloads. Never caches errors or incomplete overview responses.
 */
export function createCachedGateway(
  inner: MoodleGateway,
  options: CachedGatewayOptions,
): CachedMoodleGateway {
  const now = options.now;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const edgeCache = options.edgeCache !== undefined ? options.edgeCache : defaultEdgeCache();
  let generation = 0;
  const entries = new Map<string, CacheEntry>();
  const inflight = new Map<string, { generation: number; promise: Promise<unknown> }>();
  const fileMemory = new Map<string, FileCacheEntry>();
  const fileInflight = new Map<string, { generation: number; promise: Promise<MoodleFile> }>();
  const edgeWrittenKeys = new Set<string>();
  const pendingEdgePuts = new Map<string, Set<Promise<unknown>>>();
  let fileMemoryBytes = 0;
  let scopeHashPromise: Promise<string> | undefined;

  function readEpoch(): number {
    return typeof options.cacheEpoch === "function" ? options.cacheEpoch() : (options.cacheEpoch ?? 0);
  }

  function getScopeHash(): Promise<string> {
    scopeHashPromise ??= sha256Hex(options.fileCacheScope);
    return scopeHashPromise;
  }

  function invalidate(purgeEdge = false, notify = false): Promise<void> {
    // Advance generation and clear in-memory caches synchronously so no concurrent read
    // can observe pre-invalidation state even before async edge purges finish.
    generation += 1;
    entries.clear();
    inflight.clear();
    fileMemory.clear();
    fileInflight.clear();
    fileMemoryBytes = 0;
    const tasks: Array<Promise<unknown>> = [];
    if (notify && options.onInvalidate) {
      tasks.push(Promise.resolve().then(() => options.onInvalidate!()).catch(() => undefined));
    }
    if (purgeEdge) {
      const urls = new Set<string>([...edgeWrittenKeys, ...pendingEdgePuts.keys()]);
      edgeWrittenKeys.clear();
      if (edgeCache?.delete && urls.size > 0) {
        for (const url of urls) {
          const inflightPuts = [...(pendingEdgePuts.get(url) ?? [])];
          // Delete now, and if any put was still in flight for this URL, delete again once it settles
          // so a delayed put can never restore an invalidated edge cache entry.
          const delPromise = Promise.resolve(edgeCache.delete(url))
            .catch(() => false)
            .then(async () => {
              if (inflightPuts.length > 0) {
                await Promise.allSettled(inflightPuts);
                await Promise.resolve(edgeCache.delete!(url)).catch(() => false);
              }
            });
          tasks.push(delPromise);
        }
      }
    }
    const done = tasks.length > 0 ? Promise.allSettled(tasks).then(() => undefined) : Promise.resolve();
    if (tasks.length > 0 && options.waitUntil) {
      options.waitUntil(done);
    }
    return done;
  }

  function readEntry<T>(key: string): { hit: true; value: T } | { hit: false } {
    const entry = entries.get(key);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= now()) {
      entries.delete(key);
      return { hit: false };
    }
    // Refresh LRU recency.
    entries.delete(key);
    entries.set(key, entry);
    return { hit: true, value: entry.value as T };
  }

  function writeEntry<T>(key: string, value: T, ttlMs: number): void {
    if (ttlMs <= 0) return;
    if (entries.has(key)) entries.delete(key);
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    entries.set(key, { value, expiresAt: now() + ttlMs });
  }

  function cached<T>(
    key: string,
    ttlMs: number,
    load: () => Promise<T>,
    shouldCache: (value: T) => boolean = () => true,
  ): Promise<T> {
    const existing = readEntry<T>(key);
    if (existing.hit) return Promise.resolve(existing.value);
    const startGen = generation;
    const pending = inflight.get(key);
    if (pending && pending.generation === startGen) return pending.promise as Promise<T>;
    const promise = load()
      .then((value) => {
        if (generation === startGen && shouldCache(value)) writeEntry(key, value, ttlMs);
        return value;
      })
      .finally(() => {
        if (inflight.get(key)?.promise === promise) {
          inflight.delete(key);
        }
      });
    inflight.set(key, { generation: startGen, promise });
    return promise;
  }

  function readFileMemory(key: string): MoodleFile | undefined {
    const entry = fileMemory.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now()) {
      fileMemory.delete(key);
      fileMemoryBytes -= entry.value.bytes;
      return undefined;
    }
    fileMemory.delete(key);
    fileMemory.set(key, entry);
    return entry.value;
  }

  function writeFileMemory(key: string, file: MoodleFile): void {
    if (file.bytes > MAX_MEMORY_FILE_BYTES) return;
    const prev = fileMemory.get(key);
    if (prev) {
      fileMemory.delete(key);
      fileMemoryBytes -= prev.value.bytes;
    }
    while (
      fileMemory.size >= MAX_MEMORY_FILES
      || (fileMemoryBytes + file.bytes > MAX_MEMORY_FILE_BYTES && fileMemory.size > 0)
    ) {
      const oldest = fileMemory.keys().next().value;
      if (oldest === undefined) break;
      const evicted = fileMemory.get(oldest)!;
      fileMemory.delete(oldest);
      fileMemoryBytes -= evicted.value.bytes;
    }
    fileMemory.set(key, { value: file, expiresAt: now() + FILE_MEMORY_TTL_MS });
    fileMemoryBytes += file.bytes;
  }

  async function edgeFileCacheRequest(sourceKey: string, epoch: number, gen: number): Promise<Request> {
    const digest = await sha256Hex(`${await getScopeHash()}\0${epoch}\0${gen}\0${sourceKey}`);
    return new Request(`https://moodle-file-cache.internal/v1/${digest}`, { method: "GET" });
  }

  async function loadFile(source: number | string): Promise<MoodleFile> {
    const sourceKey = String(source).trim();
    const mem = readFileMemory(sourceKey);
    if (mem) return mem;

    const startGen = generation;
    const startEpoch = readEpoch();
    const pending = fileInflight.get(sourceKey);
    if (pending && pending.generation === startGen) return pending.promise;

    const promise = (async () => {
      let cacheReq: Request | undefined;
      if (edgeCache) {
        try {
          cacheReq = await edgeFileCacheRequest(sourceKey, startEpoch, startGen);
          const hit = await edgeCache.match(cacheReq);
          if (hit && generation === startGen && readEpoch() === startEpoch) {
            const parsed = await hit.json() as MoodleFile;
            if (parsed && typeof parsed.blob === "string" && typeof parsed.name === "string") {
              if (generation === startGen && readEpoch() === startEpoch) writeFileMemory(sourceKey, parsed);
              return parsed;
            }
          }
        } catch {
          // Edge cache is best-effort; fall through to upstream fetch.
        }
      }

      const file = await inner.getFile({ source });
      if (generation === startGen && readEpoch() === startEpoch) {
        writeFileMemory(sourceKey, file);
        if (edgeCache && cacheReq && file.bytes <= MAX_EDGE_CACHE_FILE_BYTES) {
          // Cloudflare's caches.default refuses Cache-Control: private; the synthetic URL is
          // keyed by a secret SHA-256 digest of origin + user + revision + epoch + generation + source.
          const putUrl = cacheReq.url;
          if (edgeWrittenKeys.size >= maxEntries) {
            const oldest = edgeWrittenKeys.values().next().value;
            if (oldest !== undefined) edgeWrittenKeys.delete(oldest);
          }
          edgeWrittenKeys.add(putUrl);
          const tracked = pendingEdgePuts.get(putUrl) ?? new Set<Promise<unknown>>();
          pendingEdgePuts.set(putUrl, tracked);
          const putPromise = Promise.resolve(
            edgeCache.put(
              cacheReq,
              new Response(JSON.stringify(file), {
                headers: {
                  "content-type": "application/json; charset=utf-8",
                  "cache-control": `public, max-age=${EDGE_FILE_TTL_SECONDS}`,
                },
              }),
            ),
          )
            .then(async () => {
              // If invalidation happened while edgeCache.put was in flight, immediately delete
              // the late-written entry so it cannot survive for a recreated gateway.
              if ((generation !== startGen || readEpoch() !== startEpoch) && edgeCache.delete) {
                await Promise.resolve(edgeCache.delete(putUrl)).catch(() => false);
              }
            })
            .catch(() => undefined)
            .finally(() => {
              tracked.delete(putPromise);
              if (tracked.size === 0) pendingEdgePuts.delete(putUrl);
            });
          tracked.add(putPromise);
          if (options.waitUntil) {
            options.waitUntil(putPromise);
          } else {
            void putPromise;
          }
        }
      }
      return file;
    })().finally(() => {
      if (fileInflight.get(sourceKey)?.promise === promise) {
        fileInflight.delete(sourceKey);
      }
    });

    fileInflight.set(sourceKey, { generation: startGen, promise });
    return promise;
  }

  return {
    invalidate,
    getUser: () => cached("user", TTL.user, () => inner.getUser()),
    ...(inner.getConversations
      ? {
          getConversations: (limit?: number, offset?: number) =>
            cached(stableKey("conversations", { limit, offset }), TTL.messages, () => inner.getConversations!(limit, offset)),
        }
      : {}),
    ...(inner.getConversation
      ? {
          getConversation: (id: number, limit?: number, offset?: number) =>
            cached(stableKey("conversation", { id, limit, offset }), TTL.messages, () => inner.getConversation!(id, limit, offset)),
        }
      : {}),
    ...(inner.getCalendar
      ? {
          getCalendar: (days?: number, courseId?: number) =>
            cached(stableKey("calendar", { days, courseId }), TTL.calendar, () => inner.getCalendar!(days, courseId)),
        }
      : {}),
    getOverview: (input) =>
      cached(
        stableKey("overview", input),
        TTL.overview,
        () => inner.getOverview(input),
        (overview) => !overview.errors?.length,
      ),
    ...(inner.getDue
      ? {
          getDue: (days: number, courseId?: number) =>
            cached(stableKey("due", { days, courseId }), TTL.due, () => inner.getDue!(days, courseId)),
        }
      : {}),
    listCourses: () => cached("courses", TTL.courses, () => inner.listCourses()),
    getCourse: (input) => cached(stableKey("course", input.courseId), TTL.course, () => inner.getCourse(input)),
    listActivities: (input) => cached(stableKey("activities", input), TTL.activities, () => inner.listActivities(input)),
    getActivity: (input) => cached(stableKey("activity", input.activityId), TTL.activity, () => inner.getActivity(input)),
    ...(inner.getQuizAttempt
      ? {
          getQuizAttempt: (attemptId: number) =>
            cached(stableKey("quizAttempt", attemptId), TTL.quizAttempt, () => inner.getQuizAttempt!(attemptId)),
        }
      : {}),
    getGrades: (input) => cached(stableKey("grades", input.courseId), TTL.grades, () => inner.getGrades(input)),
    listForums: (input) => cached(stableKey("forums", input), TTL.forums, () => inner.listForums(input)),
    searchForums: (input) => cached(stableKey("forumSearch", input), TTL.forumSearch, () => inner.searchForums(input)),
    getThread: (input) => cached(stableKey("thread", input.discussionId), TTL.thread, () => inner.getThread(input)),
    getFile: ({ source }) => loadFile(source),
    ...(inner.listThreads
      ? {
          listThreads: (forumId: number) =>
            cached(stableKey("threads", forumId), TTL.threads, () => inner.listThreads!(forumId)),
        }
      : {}),
    ...(inner.listNewsForums
      ? {
          listNewsForums: (courseId?: number) =>
            cached(stableKey("newsForums", courseId ?? "all"), TTL.newsForums, () => inner.listNewsForums!(courseId)),
        }
      : {}),
    ...(inner.submitAssignment
      ? {
          submitAssignment: async (input) => {
            try {
              return await inner.submitAssignment!(input);
            } finally {
              // Invalidate even when submitAssignment throws (e.g. Moodle saved a draft
              // before throwing a submission-statement error).
              if (!input.dryRun) {
                await invalidate(true, true);
              }
            }
          },
        }
      : {}),
  };
}
