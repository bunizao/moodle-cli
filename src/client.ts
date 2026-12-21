import { getAuthenticatedSession, type AuthOptions, type AuthenticatedSession } from "./auth.js";
import { mergeExtraCookies, type ExtraCookie } from "./extra-cookies.js";
import {
  MoodleClientCore,
  type MoodleClientCoreOptions,
  type MoodleClientErrorAdapter,
  type MoodleSessionCookie,
} from "./moodle-client-core.js";
import { isLoginRequiredError, MoodleAPIError, NotFoundError, UsageError } from "./errors.js";
import type { SubmissionReceipt } from "./moodle-assign-core.js";
import type { SubmitLocalFilesRequest } from "./submit.js";
import type { PageContext } from "./models.js";
import { createFileReadCache, type FileReadCache } from "./read-cache.js";
import {
  COURSES_CACHE_TTL_MS,
  readCachedSession,
  writeCachedSession,
  type SessionCacheOptions,
} from "./session-cache.js";

export { MoodleAPIError } from "./errors.js";
export type {
  AjaxBatchResult,
  AjaxCall,
  MoodleClientCoreOptions,
  MoodleClientSessionSnapshot,
  MoodleSessionCookie,
} from "./moodle-client-core.js";

const NODE_ERROR_ADAPTER: MoodleClientErrorAdapter = {
  api: (message, moodleErrorCode) => new MoodleAPIError(message, moodleErrorCode),
  notFound: (message) => new NotFoundError(message),
  usage: (message, hint) => new UsageError(message, hint),
  isApi: (error): error is MoodleAPIError => error instanceof MoodleAPIError,
  isLoginRequired: isLoginRequiredError,
};

export class MoodleClient extends MoodleClientCore {
  private readonly fileReadCache?: FileReadCache;
  private readonly flushSessionCache?: () => Promise<void>;

  constructor(
    baseUrl: string,
    options: (MoodleClientCoreOptions & { fileReadCache?: FileReadCache; flushSessionCache?: () => Promise<void> }) | string,
  ) {
    const resolvedOptions: MoodleClientCoreOptions & { fileReadCache?: FileReadCache; flushSessionCache?: () => Promise<void> } = typeof options === "string"
      ? { cookie: { name: "MoodleSession", value: options } }
      : options;
    super(baseUrl, { ...resolvedOptions, errorAdapter: NODE_ERROR_ADAPTER });
    this.fileReadCache = resolvedOptions.fileReadCache;
    this.flushSessionCache = resolvedOptions.flushSessionCache;
  }

  readCacheHits(): number {
    return this.fileReadCache?.hits ?? 0;
  }

  async flushReadCache(): Promise<void> {
    await Promise.all([
      this.fileReadCache?.flush(),
      this.flushSessionCache?.(),
    ]);
  }

  /** Reads local files, then uploads them into the assignment. Only the Node client has a filesystem. */
  async submitAssignmentFiles(request: SubmitLocalFilesRequest): Promise<SubmissionReceipt> {
    const { readSubmissionFiles, readSubmissionText } = await import("./submit.js");
    const { files, cwd, text, textFile, ...rest } = request;
    return this.submitAssignment({ ...rest, text: await readSubmissionText({ text, textFile, cwd }), files: await readSubmissionFiles(files, cwd) });
  }
}

export async function createMoodleClient(
  baseUrl: string,
  options: AuthOptions & SessionCacheOptions & { noCache?: boolean; fresh?: boolean; enableReadCache?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<MoodleClient> {
  const cacheOptions: SessionCacheOptions = {
    homeDir: options.homeDir,
    now: options.now,
    ttlMs: options.ttlMs,
    noCache: options.noCache,
    encryptionKey: options.encryptionKey,
  };
  const configuredCookies = options.extraCookies ?? [];
  const authOptions = { ...options, fetch: options.fetch ?? options.fetchImpl };
  const persistence = persistenceCallbacks(baseUrl, cacheOptions);
  const onLoginRequired = async () => authToClientSession(await getAuthenticatedSession(baseUrl, authOptions), configuredCookies);
  const now = (options.now ?? Date.now)();
  const env = options.env ?? process.env;
  const cacheEligible = options.enableReadCache ?? (!options.fetchImpl || options.homeDir !== undefined);
  const disableCacheIO = Boolean(options.noCache) || env.MOODLE_NO_CACHE === "1";
  const skipCachedReads = disableCacheIO || Boolean(options.fresh);
  const fileReadCache = cacheEligible
    ? createFileReadCache({
        homeDir: options.homeDir,
        origin: baseUrl,
        now: options.now,
        skipReads: skipCachedReads,
        skipWrites: disableCacheIO,
      })
    : undefined;

  if (!options.noCache) {
    const cached = await readCachedSession(baseUrl, cacheOptions);
    if (cached) {
      const freshCourses = !skipCachedReads && cached.coursesCache
        && now >= cached.coursesCache.at
        && now - cached.coursesCache.at <= COURSES_CACHE_TTL_MS
        ? cached.coursesCache
        : undefined;
      return new MoodleClient(baseUrl, {
        fetchImpl: options.fetchImpl,
        cookie: { name: cached.cookieName, value: cached.cookieValue },
        extraCookies: mergeExtraCookies(configuredCookies, cached.capturedCookies),
        sesskey: cached.sesskey,
        userid: cached.userid,
        userInfo: cached.user,
        unavailable: cached.unavailable,
        ...(!skipCachedReads && cached.siteLabels ? { siteLabels: cached.siteLabels } : {}),
        ...(freshCourses ? { coursesCache: freshCourses } : {}),
        ...(fileReadCache ? { readCache: fileReadCache, fileReadCache } : {}),
        ...persistence,
        onLoginRequired,
      });
    }
  }

  // A stale cache still knows which services the site disables and, for the same
  // account, the dashboard profile; a fresh sign-in should not relearn either.
  // Read it before signing in, because sign-in overwrites the cache file.
  const stale = options.noCache ? null : await readCachedSession(baseUrl, { ...cacheOptions, allowExpired: true }).catch(() => null);
  const session = authToClientSession(await getAuthenticatedSession(baseUrl, authOptions), configuredCookies);
  const sameUser = stale?.userid === session.pageContext.user_info.userid;
  return new MoodleClient(baseUrl, {
    fetchImpl: options.fetchImpl,
    cookie: session.cookie,
    extraCookies: session.extraCookies,
    pageContext: stale?.user && sameUser
      ? { ...session.pageContext, user_info: stale.user }
      : session.pageContext,
    unavailable: stale?.unavailable,
    ...(!skipCachedReads && sameUser && stale?.siteLabels ? { siteLabels: stale.siteLabels } : {}),
    ...(fileReadCache ? { readCache: fileReadCache, fileReadCache } : {}),
    ...persistence,
    onLoginRequired,
  });
}

function persistenceCallbacks(
  baseUrl: string,
  options: SessionCacheOptions,
): Pick<MoodleClientCoreOptions, "clearSessionCache" | "writeSessionCache"> & { flushSessionCache: () => Promise<void> } {
  // Serialize read-modify-write updates to session.json so concurrent writes
  // (e.g. fetchSiteInfo + getCourses during --fresh) cannot clobber each other.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };
  return {
    clearSessionCache: () => enqueue(async () => {
      const cached = await readCachedSession(baseUrl, { ...options, allowExpired: true });
      if (cached) await writeCachedSession({ ...cached, cookieInvalidated: true }, options);
    }),
    writeSessionCache: (session) => enqueue(async () => {
      const previous = await readCachedSession(baseUrl, { ...options, allowExpired: true });
      const sameUser = previous?.userid === session.userid;
      await writeCachedSession({
        ...session,
        // Client snapshots contain cookie state only. Keep renewal credentials
        // for the same account without carrying them across an account switch.
        ...(sameUser && previous?.mobileToken ? { mobileToken: previous.mobileToken } : {}),
        ...(session.siteLabels ? { siteLabels: session.siteLabels } : sameUser && previous?.siteLabels ? { siteLabels: previous.siteLabels } : {}),
        ...(session.coursesCache ? { coursesCache: session.coursesCache } : sameUser && previous?.coursesCache ? { coursesCache: previous.coursesCache } : {}),
        ...(previous?.capturedCookies?.length ? { capturedCookies: previous.capturedCookies } : {}),
        mobileServiceEnabled: previous?.mobileServiceEnabled,
        savedAt: (options.now ?? Date.now)(),
      }, options);
    }),
    flushSessionCache: async () => {
      let current: Promise<void>;
      do {
        current = queue;
        await current;
      } while (queue !== current);
    },
  };
}

function authToClientSession(
  auth: AuthenticatedSession,
  configuredCookies: readonly ExtraCookie[],
): { cookie: MoodleSessionCookie; pageContext: PageContext; extraCookies: ExtraCookie[] } {
  return {
    cookie: auth.cookie,
    pageContext: {
      sesskey: auth.sesskey,
      user_info: {
        userid: auth.userid,
        username: "",
        fullname: "",
        sitename: "",
        siteurl: auth.baseUrl,
        lang: "",
      },
    },
    extraCookies: mergeExtraCookies(configuredCookies, auth.capturedCookies),
  };
}
