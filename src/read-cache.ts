import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CACHE_DIR_NAME } from "./constants.js";
import type { ReadCache } from "./moodle-client-core.js";

const HTTP_CACHE_DIR = "http-cache";
const MAX_CACHE_FILES = 200;

export interface FileReadCacheOptions {
  homeDir?: string;
  origin: string;
  now?: () => number;
  /** When true (--fresh / --no-cache), bypass cache reads. */
  skipReads?: boolean;
  /** When true (--no-cache / MOODLE_NO_CACHE=1), disable cache fills while keeping invalidation active. */
  skipWrites?: boolean;
  /** Maximum number of JSON cache files retained in the cache directory. */
  maxFiles?: number;
  /** Optional file reader override for deterministic concurrency tests. */
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
}

export interface FileReadCache extends ReadCache {
  readonly hits: number;
  flush(): Promise<void>;
}

interface CacheEnvelope<T> {
  v: 1;
  at: number;
  data: T;
}

export function httpCacheDirectory(homeDir = homedir()): string {
  return join(homeDir, CACHE_DIR_NAME, HTTP_CACHE_DIR);
}

export async function clearFileReadCache(homeDir = homedir()): Promise<void> {
  await rm(httpCacheDirectory(homeDir), { recursive: true, force: true }).catch(() => undefined);
}

export function createFileReadCache(options: FileReadCacheOptions): FileReadCache {
  const dir = httpCacheDirectory(options.homeDir);
  const origin = options.origin.replace(/\/+$/u, "");
  const now = options.now ?? Date.now;
  const skipReads = Boolean(options.skipReads);
  const skipWrites = Boolean(options.skipWrites);
  const maxFiles = Math.max(1, options.maxFiles ?? MAX_CACHE_FILES);
  const readText = options.readFile ?? readFile;
  let dirPromise: Promise<void> | undefined;
  let writeSeq = 0;
  let hitCount = 0;
  let gcRunning = false;
  let generation = 0;
  const pendingWrites = new Set<Promise<void>>();
  // Per-process memory mirror avoids re-reading a JSON file written or read earlier in the same CLI run.
  const memory = new Map<string, { at: number; data: unknown }>();
  const keyGeneration = new Map<string, number>();

  const ensureDir = (): Promise<void> => {
    dirPromise ??= mkdir(dir, { recursive: true, mode: 0o700 })
      .then(() => chmod(dir, 0o700).catch(() => undefined))
      .catch(() => {
        dirPromise = undefined;
      });
    return dirPromise;
  };

  const filePath = (kind: string, key: string): string => {
    const hash = createHash("sha256").update(`${origin}\0${kind}\0${key}`).digest("hex").slice(0, 32);
    return join(dir, `${hash}.json`);
  };

  const track = (work: Promise<void>): Promise<void> => {
    pendingWrites.add(work);
    const done = work.finally(() => pendingWrites.delete(work));
    return done;
  };

  const pruneOverflow = async (): Promise<void> => {
    if (gcRunning) return;
    gcRunning = true;
    try {
      const entries = (await readdir(dir)).filter((name) => name.endsWith(".json"));
      if (entries.length <= maxFiles) return;
      const stats = await Promise.all(
        entries.map(async (name) => {
          const full = join(dir, name);
          const info = await stat(full).catch(() => null);
          return info ? { full, mtimeMs: info.mtimeMs } : null;
        }),
      );
      const valid = stats.filter((item): item is { full: string; mtimeMs: number } => item !== null);
      if (valid.length <= maxFiles) return;
      valid.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const toDelete = valid.slice(0, valid.length - maxFiles);
      await Promise.all(toDelete.map((item) => unlink(item.full).catch(() => undefined)));
    } catch {
      // Cache pruning is best-effort.
    } finally {
      gcRunning = false;
    }
  };

  return {
    get hits() {
      return hitCount;
    },

    async get<T>(kind: string, key: string, ttlMs: number): Promise<T | undefined> {
      if (skipReads) return undefined;
      const memKey = `${kind}\0${key}`;
      const mem = memory.get(memKey);
      const ts = now();
      if (mem) {
        const age = ts - mem.at;
        if (age >= 0 && age <= ttlMs) {
          hitCount += 1;
          return mem.data as T;
        }
        memory.delete(memKey);
      }
      const startGen = generation;
      const startKeyGen = keyGeneration.get(memKey) ?? 0;
      const target = filePath(kind, key);
      try {
        const raw = await readText(target, "utf8");
        if (generation !== startGen || (keyGeneration.get(memKey) ?? 0) !== startKeyGen) {
          return undefined;
        }
        const parsed = JSON.parse(raw) as Partial<CacheEnvelope<T>>;
        if (!parsed || parsed.v !== 1 || typeof parsed.at !== "number" || !("data" in parsed)) {
          void track(unlink(target).catch(() => undefined));
          return undefined;
        }
        const age = ts - parsed.at;
        if (age < 0 || age > ttlMs) {
          void track(unlink(target).catch(() => undefined));
          return undefined;
        }
        memory.set(memKey, { at: parsed.at, data: parsed.data });
        hitCount += 1;
        return parsed.data as T;
      } catch {
        return undefined;
      }
    },

    async set(kind: string, key: string, value: unknown): Promise<void> {
      if (skipWrites) return;
      const at = now();
      const memKey = `${kind}\0${key}`;
      const startGen = generation;
      const nextKeyGen = (keyGeneration.get(memKey) ?? 0) + 1;
      keyGeneration.set(memKey, nextKeyGen);
      memory.set(memKey, { at, data: value });
      const target = filePath(kind, key);
      const seq = ++writeSeq;
      const temp = `${target}.${process.pid}.${seq}.tmp`;
      const payload = JSON.stringify({ v: 1, at, data: value });
      const writeOp = (async () => {
        try {
          await ensureDir();
          if (generation !== startGen || keyGeneration.get(memKey) !== nextKeyGen) return;
          await writeFile(temp, payload, { encoding: "utf8", mode: 0o600 });
          if (generation !== startGen || keyGeneration.get(memKey) !== nextKeyGen) {
            await unlink(temp).catch(() => undefined);
            return;
          }
          await rename(temp, target);
          await chmod(target, 0o600).catch(() => undefined);
          if (seq === 1 || seq % 32 === 0) {
            await pruneOverflow();
          }
        } catch {
          await unlink(temp).catch(() => undefined);
        }
      })();
      void track(writeOp);
    },

    invalidate(): Promise<void> {
      generation += 1;
      memory.clear();
      keyGeneration.clear();
      dirPromise = undefined;
      const prior = [...pendingWrites];
      return track((async () => {
        if (prior.length) await Promise.allSettled(prior);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      })());
    },

    async flush(): Promise<void> {
      while (pendingWrites.size) {
        await Promise.allSettled([...pendingWrites]);
      }
    },
  };
}
