import { createHash, randomBytes } from "node:crypto";
import { createDefaultCredentialStore } from "./mcp/credentials/node-store.js";
import { createEncryptionKeyring, decryptValue, encryptValue, type EncryptionKeyring } from "./worker/crypto.js";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import type { Course, UserInfo } from "./models.js";
import { clearFileReadCache } from "./read-cache.js";
import type { SiteLabels } from "./site-labels.js";
import { dirname, join } from "node:path";
import {
  CACHE_DIR_NAME,
  DEFAULT_SESSION_CACHE_TTL_MS,
  SESSION_CACHE_FILENAME,
} from "./constants.js";
import { sameSiteRoot } from "./site-root.js";

export const COURSES_CACHE_TTL_MS = 5 * 60 * 1000;

export interface CachedSession {
  baseUrl: string;
  cookieSource?: string;
  cookieName: string;
  cookieValue: string;
  sesskey: string;
  userid: number;
  savedAt: number;
  // An upstream rejection invalidates the cookie, not the durable credentials.
  cookieInvalidated?: boolean;
  // Site services already reported as disabled, and the profile the dashboard gave us.
  unavailable?: string[];
  user?: UserInfo;
  // Localized label strings from core_get_strings, immutable for a site+language.
  siteLabels?: SiteLabels;
  // Short-TTL enrolled course list so repeated CLI invocations skip an extra round trip.
  coursesCache?: { at: number; courses: Course[] };
  // A durable Moodle mobile Web Service token, when the site offers one. It
  // renews the session cookie without a browser; see mobile-login-core.ts.
  mobileToken?: { wstoken: string; privatetoken?: string };
  // Whether this instance exposes the mobile web service, detected once and
  // cached so we neither re-probe a known-unsupported site nor keep trying to
  // capture a token it will never grant.
  mobileServiceEnabled?: boolean;
  // Challenge cookies the browser held for this site, reused on later requests.
  capturedCookies?: Array<{ name: string; value: string }>;
}

export interface SessionCacheOptions {
  homeDir?: string;
  ttlMs?: number;
  now?: () => number;
  noCache?: boolean;
  // Read stale credentials for renewal or metadata updates, never direct reuse.
  allowExpired?: boolean;
  fs?: SessionCacheFs;
  encryptionKey?: () => Promise<string>;
}

export interface SessionCacheFs {
  readFile: typeof readFile;
  writeFile: typeof writeFile;
  mkdir: typeof mkdir;
  rm: typeof rm;
  chmod: typeof chmod;
}

const nodeFs: SessionCacheFs = { readFile, writeFile, mkdir, rm, chmod };

export function sessionCachePath(homeDir = homedir()): string {
  return join(homeDir, CACHE_DIR_NAME, SESSION_CACHE_FILENAME);
}

export function isCachedSessionFresh(
  session: CachedSession,
  ttlMs = DEFAULT_SESSION_CACHE_TTL_MS,
  now = Date.now,
): boolean {
  const age = now() - session.savedAt;
  return !session.cookieInvalidated && age >= 0 && age <= ttlMs;
}

const decodedSessionCache = new Map<string, { raw: string; session: CachedSession | null }>();

export async function readCachedSession(
  baseUrl: string,
  options: SessionCacheOptions = {},
): Promise<CachedSession | null> {
  if (options.noCache) {
    return null;
  }

  const fs = options.fs ?? nodeFs;
  const path = sessionCachePath(options.homeDir);
  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }

  let session: CachedSession | null;
  const canMemo = !options.fs && !options.encryptionKey;
  const memoHit = canMemo ? decodedSessionCache.get(path) : undefined;
  if (memoHit && memoHit.raw === raw) {
    session = memoHit.session;
  } else {
    try {
      const value: unknown = JSON.parse(raw);
      if (isRecord(value) && value.version === 2 && typeof value.encrypted_session === "string") {
        const keyring = await cacheKeyring(options);
        session = parseCachedSession((await decryptValue(value.encrypted_session, keyring)).value);
      } else {
        session = parseCachedSession(raw);
        if (session) await writeCachedSession(session, { ...options, noCache: false });
      }
      if (canMemo) decodedSessionCache.set(path, { raw, session });
    } catch {
      if (parseCachedSession(raw)) await fs.rm(path, { force: true });
      if (canMemo) decodedSessionCache.delete(path);
      return null;
    }
  }
  if (!session || !sameBaseUrl(session.baseUrl, baseUrl)) {
    return null;
  }

  const ttlMs = options.ttlMs ?? DEFAULT_SESSION_CACHE_TTL_MS;
  return options.allowExpired || isCachedSessionFresh(session, ttlMs, options.now ?? Date.now) ? session : null;
}

let sessionWriteSeq = 0;

export async function writeCachedSession(
  session: CachedSession,
  options: SessionCacheOptions = {},
): Promise<void> {
  if (options.noCache) return;
  const fs = options.fs ?? nodeFs;
  const path = sessionCachePath(options.homeDir);
  const keyring = await cacheKeyring(options);
  const encrypted = { version: 2, encrypted_session: await encryptValue(JSON.stringify(session), keyring) };
  const serialized = `${JSON.stringify(encrypted)}\n`;
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (!options.fs) {
    const temp = `${path}.${process.pid}.${++sessionWriteSeq}.tmp`;
    try {
      await writeFile(temp, serialized, { encoding: "utf8", mode: 0o600 });
      await rename(temp, path);
      await chmod(path, 0o600).catch(() => undefined);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  } else {
    await fs.writeFile(path, serialized, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(path, 0o600);
  }
  if (!options.fs && !options.encryptionKey) {
    decodedSessionCache.set(path, { raw: serialized, session });
  }
}

export async function deleteCachedSession(
  baseUrl: string,
  options: SessionCacheOptions = {},
): Promise<void> {
  const current = await readCachedSession(baseUrl, { ...options, noCache: false, allowExpired: true });
  if (!current) {
    return;
  }

  const fs = options.fs ?? nodeFs;
  const path = sessionCachePath(options.homeDir);
  decodedSessionCache.delete(path);
  try {
    await fs.rm(path, { force: true });
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
  if (!options.fs) {
    await clearFileReadCache(options.homeDir);
  }
}

function parseCachedSession(raw: string): CachedSession | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(value)) {
    return null;
  }

  const session = value as Partial<CachedSession>;
  if (
    typeof session.baseUrl !== "string" ||
    typeof session.cookieName !== "string" ||
    typeof session.cookieValue !== "string" ||
    typeof session.sesskey !== "string" ||
    typeof session.userid !== "number" ||
    typeof session.savedAt !== "number"
  ) {
    return null;
  }

  const capturedCookies = parseCapturedCookies(session.capturedCookies);
  return {
    baseUrl: session.baseUrl,
    cookieName: session.cookieName,
    cookieValue: session.cookieValue,
    sesskey: session.sesskey,
    userid: session.userid,
    savedAt: session.savedAt,
    ...(session.cookieInvalidated === true ? { cookieInvalidated: true } : {}),
    ...(typeof session.cookieSource === "string" ? { cookieSource: session.cookieSource } : {}),
    ...(Array.isArray(session.unavailable) && session.unavailable.every((name) => typeof name === "string") ? { unavailable: session.unavailable } : {}),
    ...(isRecord(session.user) && typeof session.user.fullname === "string" && typeof session.user.userid === "number" ? { user: session.user as unknown as UserInfo } : {}),
    ...(isValidSiteLabels(session.siteLabels) ? { siteLabels: session.siteLabels } : {}),
    ...(isRecord(session.coursesCache) && typeof session.coursesCache.at === "number" && Array.isArray(session.coursesCache.courses)
      ? { coursesCache: { at: session.coursesCache.at, courses: session.coursesCache.courses as Course[] } }
      : {}),
    ...(isRecord(session.mobileToken) && typeof session.mobileToken.wstoken === "string"
      ? { mobileToken: { wstoken: session.mobileToken.wstoken, ...(typeof session.mobileToken.privatetoken === "string" ? { privatetoken: session.mobileToken.privatetoken } : {}) } }
      : {}),
    ...(typeof session.mobileServiceEnabled === "boolean" ? { mobileServiceEnabled: session.mobileServiceEnabled } : {}),
    ...(capturedCookies ? { capturedCookies } : {}),
  };
}

function parseCapturedCookies(value: unknown): Array<{ name: string; value: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const cookies: Array<{ name: string; value: string }> = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.value !== "string") return undefined;
    cookies.push({ name: entry.name, value: entry.value });
  }
  return cookies;
}

function sameBaseUrl(left: string, right: string): boolean {
  return sameSiteRoot(left, right) || left === right;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

const pendingCacheKeys = new Map<string, Promise<string>>();
const pendingKeyrings = new Map<string, Promise<EncryptionKeyring>>();

function isValidSiteLabels(value: unknown): value is SiteLabels {
  if (!isRecord(value)) return false;
  return Object.values(value).every((items) => Array.isArray(items) && items.every((item) => typeof item === "string"));
}

async function cacheKeyring(options: SessionCacheOptions): Promise<EncryptionKeyring> {
  if (options.encryptionKey) {
    return createEncryptionKeyring(await options.encryptionKey());
  }
  const homeDirectory = options.homeDir ?? homedir();
  let pending = pendingKeyrings.get(homeDirectory);
  if (!pending) {
    pending = cacheEncryptionKey(options).then((secret) => createEncryptionKeyring(secret));
    pendingKeyrings.set(homeDirectory, pending);
    pending.catch(() => pendingKeyrings.delete(homeDirectory));
  }
  return pending;
}

async function cacheEncryptionKey(options: SessionCacheOptions): Promise<string> {
  if (options.encryptionKey) return options.encryptionKey();
  const homeDirectory = options.homeDir ?? homedir();
  let pending = pendingCacheKeys.get(homeDirectory);
  if (!pending) {
    pending = (async () => {
      const store = createDefaultCredentialStore({ homeDirectory });
      const profile = `local-cache-${createHash("sha256").update(homeDirectory).digest("hex").slice(0, 16)}`;
      const existing = await store.read(profile);
      if (existing) return existing.sessionEncryptionKey;
      const sessionEncryptionKey = randomBytes(32).toString("base64url");
      // The cache uses only the shared vault record's encryption key, never transport credentials.
      await store.write(profile, { mcpAccessToken: "", sessionSyncToken: "", sessionEncryptionKey });
      return sessionEncryptionKey;
    })();
    pendingCacheKeys.set(homeDirectory, pending);
    pending.catch(() => pendingCacheKeys.delete(homeDirectory));
  }
  return pending;
}
