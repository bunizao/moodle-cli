import { fetchWithSession } from "./session-fetch.js";
import {
  captureExtraCookies,
  mergeExtraCookies,
  parseCaptchaCookies,
  type ExtraCookie,
} from "./extra-cookies.js";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DASHBOARD_PATH,
  ENV_MOODLE_TOKEN,
  ENV_MOODLE_SESSION,
  LOGIN_PATH,
  MOODLE_SESSION_COOKIE_PREFIX,
} from "./constants.js";
import type { CookieStore } from "./cookie-stores.js";
import type { CdpCookie, CdpLoginOptions, CdpLoginResult } from "./cdp-login.js";
import type { MobileToken } from "./mobile-login-core.js";
import { AuthError, asNetworkError } from "./errors.js";
import { clearFileReadCache } from "./read-cache.js";
import {
  deleteCachedSession,
  readCachedSession,
  writeCachedSession,
  type CachedSession,
} from "./session-cache.js";
import { isSiteLoginUrl, siteRootPath, siteUrl } from "./site-root.js";
import type { OktaSourceOptions } from "./okta.js";

export interface MoodleSessionCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  source?: string;
}

export interface SessionValidation {
  sesskey: string;
  userid: number;
}

export interface AuthenticatedSession extends SessionValidation {
  baseUrl: string;
  cookie: MoodleSessionCookie;
  capturedCookies: ExtraCookie[];
  fromCache: boolean;
}

export type CookieProvider = (baseUrl: string, options: AuthOptions) => Promise<MoodleSessionCookie[]>;
export type SessionValidator = (baseUrl: string, cookie: MoodleSessionCookie) => Promise<SessionValidation | null>;

export interface AuthOptions extends OktaSourceOptions {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  validateSession?: SessionValidator;
  browserCookieProvider?: CookieProvider;
  homeDir?: string;
  platform?: NodeJS.Platform;
  noCache?: boolean;
  cacheTtlMs?: number;
  now?: () => number;
  nonInteractive?: boolean;
  onCookieWarnings?: (warnings: string[]) => void;
  // Session-scoped cookies supplied by the site's configuration.
  extraCookies?: ExtraCookie[];
  // Trade a genuinely new session for a durable mobile token, when the site
  // offers one. Opt-in so ordinary cold reads never make the extra call; the
  // login commands set it.
  captureMobileToken?: boolean;
}

export interface BrowserLoginOptions extends AuthOptions {
  onBrowserOpened?: (url: string) => void;
  // Drive sign-in through a CLI-owned Chromium over CDP instead of the cookie
  // store. Injected in tests; defaults to the real browser launcher.
  cdpLogin?: (options: CdpLoginOptions) => Promise<CdpLoginResult>;
  // Probe for an installed Chromium; injected in tests to simulate its absence.
  findBrowser?: (options: CdpLoginOptions) => Promise<{ path: string; name: string } | null>;
  // Render no browser window; only usable when the CLI profile already holds a
  // live identity-provider session. Used by unattended renewal.
  headlessCdp?: boolean;
  // How long the OS cookie-store read may take before we abandon it and drive a
  // browser sign-in instead. A macOS Keychain prompt or a locked store can stall
  // the read indefinitely, and that must never block the login the user asked
  // for. Injected small in tests.
  cookieStoreTimeoutMs?: number;
}

// Enough for a user to approve a Keychain prompt, short enough that a wedged
// store read hands off to the browser without an awkward wait.
const COOKIE_STORE_TIMEOUT_MS = 8_000;

/** Resolve with the promise, or with `onTimeout()` after `ms`, whichever is first. */
function withTimeoutValue<T>(promise: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(onTimeout()), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export async function getAuthenticatedSession(
  baseUrl: string,
  options: AuthOptions = {},
): Promise<AuthenticatedSession> {
  let capturedCookies: ExtraCookie[] = [];
  const validate = options.validateSession
    ?? validateSessionWithFetch(options, () => mergeExtraCookies(options.extraCookies, capturedCookies));
  const envSession = loadSessionFromEnv(options.env);

  if (envSession) {
    const context = await validate(baseUrl, envSession);
    if (!context) {
      throw new AuthError(
        `${envSession.source === ENV_MOODLE_TOKEN ? ENV_MOODLE_TOKEN : ENV_MOODLE_SESSION} is set but did not authenticate for ${baseUrl}.`,
        authFailureHint(baseUrl),
      );
    }
    const persistedCookies = await refreshSessionCache(baseUrl, envSession, context, options, capturedCookies);
    return { baseUrl, cookie: envSession, capturedCookies: persistedCookies, ...context, fromCache: false };
  }

  const cached = await readCache(baseUrl, options);
  if (cached) {
    return cached;
  }

  // A durable mobile token renews the cookie with no browser and no disk access,
  // so wherever the instance supports the mobile service it is the best source.
  // Prefer it before reading the OS cookie store. readCachedSession honours
  // noCache, so an explicit fresh login never silently reuses the token.
  const minted = await mintFromStoredToken(baseUrl, options, validate, (cookies) => {
    capturedCookies = cookies;
  });
  if (minted) {
    return minted;
  }

  const cookieWarnings: string[] = [];
  const providerOptions: AuthOptions = {
    ...options,
    onCookieWarnings: (warnings) => {
      cookieWarnings.push(...warnings);
      options.onCookieWarnings?.(warnings);
    },
  };
  const browserProvider = options.browserCookieProvider ?? defaultBrowserCookieProvider;
  const sampledCookies = await browserProvider(baseUrl, providerOptions);
  capturedCookies = captureSiteCookies(baseUrl, sampledCookies);
  const browserCookies = matchingMoodleSessionCookies(sampledCookies, baseUrl);
  const browserSession = await firstValidSession(baseUrl, browserCookies, validate);
  if (browserSession) {
    const persistedCookies = await refreshSessionCache(baseUrl, browserSession.cookie, browserSession.context, options, capturedCookies);
    return { baseUrl, cookie: browserSession.cookie, capturedCookies: persistedCookies, ...browserSession.context, fromCache: false };
  }

  // Opt-in, and silent for anyone without `okta` installed.
  const { sessionFromOkta } = await import("./okta.js");
  const oktaSession = await sessionFromOkta(loginUrl(baseUrl), options, (cookies) => {
    const oktaCaptured = captureSiteCookies(baseUrl, cookies);
    if (oktaCaptured.length) capturedCookies = oktaCaptured;
    return firstValidSession(
      baseUrl,
      matchingMoodleSessionCookies(cookies.map((cookie) => ({ ...cookie, source: "okta" })), baseUrl),
      validate,
    );
  });
  if (oktaSession) {
    const persistedCookies = await refreshSessionCache(baseUrl, oktaSession.cookie, oktaSession.context, options, capturedCookies);
    return { baseUrl, cookie: oktaSession.cookie, capturedCookies: persistedCookies, ...oktaSession.context, fromCache: false };
  }

  // Every command lands here, so it must name the same cause as auth login does.
  const { browserCookieStores, unreadableCookieStores } = await import("./cookie-stores.js");
  const stores = await browserCookieStores({ homeDir: options.homeDir, platform: options.platform });
  throw new AuthError(
    `No usable MoodleSession found for ${baseUrl}.`,
    authFailureHint(baseUrl, cookieWarnings, options.platform, unreadableCookieStores(stores), options.env),
  );
}

export async function getAuthenticatedSessionWithBrowserFallback(
  baseUrl: string,
  options: BrowserLoginOptions = {},
): Promise<AuthenticatedSession> {
  const cookieWarnings: string[] = [];
  // Time-bound the cookie-store read so a stalled Keychain prompt or a locked
  // store cannot keep the CLI from reaching the browser sign-in below. A read
  // that succeeds quickly still wins, so the zero-interaction path is preserved.
  const rawProvider = options.browserCookieProvider ?? defaultBrowserCookieProvider;
  const cookieStoreTimeoutMs = options.cookieStoreTimeoutMs ?? COOKIE_STORE_TIMEOUT_MS;
  const boundedProvider: CookieProvider = (url, opts) =>
    withTimeoutValue(rawProvider(url, opts), cookieStoreTimeoutMs, () => {
      opts.onCookieWarnings?.(["Reading the browser cookie store timed out; opening a browser to sign in."]);
      return [];
    });
  const authOptions: AuthOptions = {
    ...options,
    noCache: true,
    nonInteractive: true,
    browserCookieProvider: boundedProvider,
    onCookieWarnings: (warnings) => {
      cookieWarnings.push(...warnings);
      options.onCookieWarnings?.(warnings);
    },
  };
  const browserAuthOptions: AuthOptions = {
    ...authOptions,
    env: { ...(options.env ?? process.env), [ENV_MOODLE_SESSION]: undefined },
  };
  try {
    return await getAuthenticatedSession(baseUrl, authOptions);
  } catch (error) {
    // An Okta sign-in the user asked for fails loudly instead of opening a browser.
    if (!(error instanceof AuthError) || error.name === "OktaSignInFailed") {
      throw error;
    }
  }

  if (loadSessionFromEnv(options.env)) {
    try {
      return await getAuthenticatedSession(baseUrl, browserAuthOptions);
    } catch (error) {
      if (!(error instanceof AuthError)) {
        throw error;
      }
    }
  }

  // The old fallback opened the system browser and polled the cookie store,
  // which is exactly what fails inside a sandboxed terminal or a locked store.
  // Instead, sign in through a Chromium the CLI drives over CDP and read the
  // cookie straight from that live browser. When no browser exists to drive and
  // the store is also unreadable, the store error is still the honest cause.
  const probeBrowser = options.findBrowser ?? (await import("./cdp-login.js")).findChromiumBrowser;
  const hasBrowser = Boolean(await probeBrowser({ ...(options as CdpLoginOptions) }));
  if (!hasBrowser) {
    const { browserCookieStores, cookieStoresBlocked, unreadableCookieStores } = await import("./cookie-stores.js");
    const stores = await browserCookieStores({ homeDir: options.homeDir, platform: options.platform });
    if (cookieAccessBlocked(cookieWarnings) || cookieStoresBlocked(stores)) {
      throw new AuthError(
        `Cannot read browser cookies for ${baseUrl}.`,
        cookieAccessHint(cookieWarnings, options.platform, unreadableCookieStores(stores), options.env),
      );
    }
  }
  return loginViaCdp(baseUrl, { ...options, ...browserAuthOptions });
}

function toSessionCookie(cookie: CdpCookie): MoodleSessionCookie {
  return { name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path, source: "cdp" };
}

/**
 * Sign in through a CLI-owned Chromium and read the resulting session over CDP.
 * A fresh MoodleSession appears before login on many sites (an anonymous
 * session), so presence alone is not enough: we validate a candidate only when
 * its value or the site's challenge cookies change, which keeps the login to
 * one dashboard check per real cookie rather than one per poll.
 */
async function loginViaCdp(baseUrl: string, options: BrowserLoginOptions): Promise<AuthenticatedSession> {
  let capturedCookies: ExtraCookie[] = [];
  const validate = options.validateSession
    ?? validateSessionWithFetch(options, () => mergeExtraCookies(options.extraCookies, capturedCookies));
  const cdp = options.cdpLogin ? null : await import("./cdp-login.js");
  const runCdp = options.cdpLogin ?? cdp!.loginWithCdp;
  const url = loginUrl(baseUrl);
  let resolved: { cookie: MoodleSessionCookie; context: SessionValidation } | null = null;
  let lastChecked = "";

  try {
    await runCdp({
      url,
      headless: options.headlessCdp ?? false,
      homeDir: options.homeDir,
      platform: options.platform,
      env: options.env,
      onOpened: () => options.onBrowserOpened?.(url),
      isDone: async (cookies) => {
        const mapped = cookies.map(toSessionCookie);
        capturedCookies = captureSiteCookies(baseUrl, mapped);
        if (resolved) return true;
        const top = matchingMoodleSessionCookies(mapped, baseUrl)[0];
        if (!top) return false;
        const signature = `${top.value}\0${extraCookieSignature(capturedCookies)}`;
        if (signature === lastChecked) return false;
        lastChecked = signature;
        const context = await validate(baseUrl, top);
        if (context) {
          resolved = { cookie: top, context };
          return true;
        }
        return false;
      },
    });
  } catch (error) {
    if (error instanceof Error && error.name === "CdpError") {
      const hint = "hint" in error && typeof error.hint === "string" ? error.hint : undefined;
      throw new AuthError(error.message, hint ?? authFailureHint(baseUrl, [], options.platform, [], options.env));
    }
    throw error;
  }

  const session = resolved as { cookie: MoodleSessionCookie; context: SessionValidation } | null;
  if (!session) {
    throw new AuthError(`Sign-in did not complete for ${baseUrl}.`, `Run: moodle auth login`);
  }
  const persistedCookies = await refreshSessionCache(
    baseUrl,
    session.cookie,
    session.context,
    { ...options, noCache: false },
    capturedCookies,
  );
  return { baseUrl, cookie: session.cookie, capturedCookies: persistedCookies, ...session.context, fromCache: false };
}

/**
 * Pulls the cookie out of whatever the browser was willing to copy: a devtools
 * "Copy as cURL" command, a Cookie header, a name=value pair, or the bare value.
 * Deciding which of those to produce is the step users get wrong, and a wrong
 * paste costs one failed request, so parsing loosely is cheaper than explaining.
 */
export function parsePastedSessionCookie(raw: string): MoodleSessionCookie | null {
  const text = raw.trim();
  if (!text) {
    return null;
  }
  const pair = /\b(MoodleSession\w*)=([^;\s'"\\]+)/.exec(text);
  if (pair) {
    return { name: pair[1], value: pair[2], source: "paste" };
  }
  // A lone token is the value itself; anything else is a mis-paste we should
  // reject rather than send to Moodle as a cookie.
  return /[\s=;]/.test(text) ? null : { name: MOODLE_SESSION_COOKIE_PREFIX, value: text, source: "paste" };
}

/**
 * The escape hatch for machines where the cookie store cannot be read at all.
 * The cookie is cached like any other, so this is a one-time paste.
 */
export async function authenticateWithPastedCookie(
  baseUrl: string,
  raw: string,
  options: AuthOptions = {},
): Promise<AuthenticatedSession> {
  const cookie = parsePastedSessionCookie(raw);
  if (!cookie) {
    throw new AuthError(`That is not a ${MOODLE_SESSION_COOKIE_PREFIX} cookie value.`, pastedCookieHint(baseUrl));
  }
  const capturedCookies = parseCaptchaCookies(raw);
  const validate = options.validateSession
    ?? validateSessionWithFetch(options, () => mergeExtraCookies(options.extraCookies, capturedCookies));
  const context = await validate(baseUrl, cookie);
  if (!context) {
    throw new AuthError(`The pasted cookie did not authenticate for ${baseUrl}.`, pastedCookieHint(baseUrl));
  }
  const persistedCookies = await refreshSessionCache(
    baseUrl,
    cookie,
    context,
    { ...options, noCache: false },
    capturedCookies,
  );
  return { baseUrl, cookie, capturedCookies: persistedCookies, ...context, fromCache: false };
}

export function pastedCookieHint(baseUrl: string): string {
  return [
    `Sign in at ${loginUrl(baseUrl)}, then open the browser developer tools.`,
    'In the Network tab, right-click any request to the site and choose "Copy as cURL", then paste the whole command.',
    `Copying the ${MOODLE_SESSION_COOKIE_PREFIX} value from Application (or Storage) > Cookies works too.`,
  ].join("\n");
}

export function loadSessionFromEnv(env: Record<string, string | undefined> = process.env): MoodleSessionCookie | null {
  const source = env[ENV_MOODLE_TOKEN] ? ENV_MOODLE_TOKEN : ENV_MOODLE_SESSION;
  const value = env[source]?.trim();
  return value ? { name: MOODLE_SESSION_COOKIE_PREFIX, value, source } : null;
}

export function matchingMoodleSessionCookies(cookies: MoodleSessionCookie[], baseUrl: string): MoodleSessionCookie[] {
  const host = new URL(baseUrl).hostname.toLowerCase();
  // Moodle scopes its cookie to the install path, so a host with two installs holds two
  // MoodleSession cookies; only one whose path covers ours belongs to this site.
  const sitePathWithSlash = `${siteRootPath(baseUrl)}/`;
  const ranked: Array<{ cookie: MoodleSessionCookie; rank: number; depth: number; index: number }> = [];
  const seen = new Set<string>();

  cookies.forEach((cookie, index) => {
    if (!cookie.name.startsWith(MOODLE_SESSION_COOKIE_PREFIX) || !cookie.value) {
      return;
    }
    const rank = cookieHostRank(cookie.domain, host);
    if (rank === null) {
      return;
    }
    const cookiePath = cookie.path || "/";
    if (!sitePathWithSlash.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`)) {
      return;
    }
    const key = `${cookie.name}\0${cookie.value}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    ranked.push({ cookie, rank, depth: cookiePath.length, index });
  });

  return ranked
    .sort((left, right) => left.rank - right.rank || right.depth - left.depth || left.index - right.index)
    .map(({ cookie }) => cookie);
}

// Keep challenge cookies the browser already earned for this site. They are
// scoped like the session cookie so cookies from other hosts are left out.
function captureSiteCookies(
  baseUrl: string,
  cookies: ReadonlyArray<{ name: string; value: string; domain?: string; path?: string }>,
): ExtraCookie[] {
  const host = new URL(baseUrl).hostname.toLowerCase();
  const sitePathWithSlash = `${siteRootPath(baseUrl)}/`;
  return captureExtraCookies(cookies.filter((cookie) => {
    if (!cookie.name || !cookie.value) return false;
    if (cookieHostRank(cookie.domain, host) === null) return false;
    const cookiePath = cookie.path || "/";
    return sitePathWithSlash.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`);
  }));
}

function extraCookieSignature(cookies: readonly ExtraCookie[]): string {
  return cookies.map(({ name, value }) => `${name}=${value}`).sort().join(";");
}

export async function defaultBrowserCookieProvider(
  baseUrl: string,
  options: AuthOptions = {},
): Promise<MoodleSessionCookie[]> {
  const sweetCookie = await import("@steipete/sweet-cookie");
  const primary = await sweetCookie.getCookies({
    url: baseUrl,
    browsers: ["chrome", "edge", "firefox", "safari"],
    chromeProfile: sweetCookie.ALL_PROFILES,
    edgeProfile: sweetCookie.ALL_PROFILES,
    firefoxProfile: sweetCookie.ALL_PROFILES,
    mode: "merge",
  });
  const braveProfiles = await braveProfilePaths(options);
  const brave = braveProfiles.length
    ? await sweetCookie.getCookies({ url: baseUrl, browsers: ["chrome"], chromeProfile: braveProfiles, mode: "merge" })
    : { cookies: [], warnings: [] as string[] };

  // sweet-cookie reports unreadable stores here and documents that warnings never
  // contain cookie values, so they are safe to relay to the user verbatim.
  const warnings = [...(primary.warnings ?? []), ...(brave.warnings ?? [])];
  if (warnings.length) {
    options.onCookieWarnings?.(warnings);
  }

  return [...primary.cookies, ...brave.cookies].map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    source: [cookie.source?.browser, cookie.source?.profile].filter(Boolean).join(":") || "browser",
  }));
}

export async function braveProfilePaths(options: AuthOptions = {}): Promise<string[]> {
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const roots = platform === "linux"
    ? [
        join(home, ".config/BraveSoftware/Brave-Browser"),
        join(home, ".var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser"),
      ]
    : platform === "win32"
      ? [join(home, "AppData/Local/BraveSoftware/Brave-Browser/User Data")]
      : platform === "darwin"
        ? [join(home, "Library/Application Support/BraveSoftware/Brave-Browser")]
        : [];

  const profiles: string[] = [];
  for (const root of roots) {
    try {
      profiles.push(
        ...(await readdir(root, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .filter((name) => name === "Default" || name === "Guest Profile" || name.startsWith("Profile "))
          .sort()
          .map((name) => join(root, name)),
      );
    } catch {
      continue;
    }
  }
  return profiles;
}

const FULL_DISK_ACCESS_PANE = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

/**
 * macOS grants Full Disk Access to the application that owns the process tree,
 * which is the terminal, never the CLI. Naming it saves the user from guessing.
 */
const TERMINAL_APPLICATIONS: Readonly<Record<string, string>> = {
  Apple_Terminal: "Terminal",
  ghostty: "Ghostty",
  Hyper: "Hyper",
  "iTerm.app": "iTerm",
  Tabby: "Tabby",
  vscode: "Visual Studio Code",
  WarpTerminal: "Warp",
  WezTerm: "WezTerm",
};

export function hostApplicationName(env: Record<string, string | undefined> = process.env): string | null {
  const program = env.TERM_PROGRAM?.trim();
  return program ? TERMINAL_APPLICATIONS[program] ?? program : null;
}

const COOKIE_ACCESS_DENIED = /EPERM|EACCES|operation not permitted|permission denied/i;
// Chromium cookie stores are read through node:sqlite, which Node only ships
// unflagged from 22.13. Older runtimes cannot read any browser cookie.
const COOKIE_SQLITE_UNAVAILABLE = /No such built-in module: node:sqlite/i;
export const MINIMUM_NODE_FOR_BROWSER_COOKIES = "22.13.0";

/**
 * True when the cookie store could not be read at all. Logging in again cannot
 * fix this, so callers must not fall back to a browser login loop.
 */
export function cookieAccessBlocked(warnings: readonly string[]): boolean {
  return warnings.some((warning) => COOKIE_ACCESS_DENIED.test(warning) || COOKIE_SQLITE_UNAVAILABLE.test(warning));
}

export function cookieAccessHint(
  warnings: readonly string[],
  platform: NodeJS.Platform = process.platform,
  unreadable: readonly CookieStore[] = [],
  env: Record<string, string | undefined> = process.env,
): string {
  const grant = platform === "darwin"
    ? [
        `Grant Full Disk Access to ${hostApplicationName(env) ?? "the application running this command"}, then restart it:`,
        `  open "${FULL_DISK_ACCESS_PANE}"`,
      ].join("\n")
    : "Run this command as the user that owns the browser profile, or grant it read access to the browser cookie store.";
  const remedy: string[] = [];
  if (warnings.some((warning) => COOKIE_SQLITE_UNAVAILABLE.test(warning))) {
    remedy.push(
      `This Node.js runtime has no node:sqlite, which is needed to read browser cookies. Use Node.js ${MINIMUM_NODE_FOR_BROWSER_COOKIES} or newer, or run the CLI with Bun (bunx --bun moodle-cli).`,
    );
  }
  // An unreadable store is a permission problem even when the runtime is also
  // too old, so both remedies belong in the message.
  if (unreadable.length || !remedy.length) {
    remedy.push(
      "If this runs inside a sandboxed app (an IDE or agent terminal), rerun it from a regular terminal first.",
      grant,
    );
  }
  return [
    "The browser cookie store could not be read, so the session could not be detected.",
    ...remedy,
    "Or skip the store entirely: `moodle auth login --paste` takes the cookie by hand and caches it.",
    "Run moodle doctor for runtime and browser diagnostics.",
    ...cookieDiagnostics(warnings, unreadable),
  ].join("\n");
}

/**
 * Only the stores that could have held a session are worth printing. "Edge
 * cookies database not found" on a machine without Edge is noise, and every
 * command used to print four such lines on every auth failure.
 */
function cookieDiagnostics(warnings: readonly string[], unreadable: readonly CookieStore[]): string[] {
  const probed = unreadable.map((store) => store.path);
  const lines = [
    ...unreadable.map((store) => `  - ${store.browser} cookie store exists but cannot be opened: ${store.path}`),
    ...warnings
      .filter((warning) => COOKIE_ACCESS_DENIED.test(warning) || COOKIE_SQLITE_UNAVAILABLE.test(warning))
      .filter((warning) => !probed.some((path) => warning.includes(path)))
      .map((warning) => `  - ${warning}`),
  ];
  return lines.length ? ["", "Cookie store diagnostics:", ...lines] : [];
}

export function authFailureHint(
  baseUrl: string,
  cookieWarnings: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
  unreadable: readonly CookieStore[] = [],
  env: Record<string, string | undefined> = process.env,
): string {
  if (cookieAccessBlocked(cookieWarnings) || unreadable.length) {
    return cookieAccessHint(cookieWarnings, platform, unreadable, env);
  }
  return [
    `Log in to ${loginUrl(baseUrl)} in your browser, then rerun the command.`,
    "Or run `moodle auth login` to sign in through a browser window this command controls.",
    "Or run `moodle auth login --paste` to hand over the cookie yourself.",
    ...cookieDiagnostics(cookieWarnings, unreadable),
  ].join("\n");
}

export async function invalidateCachedSession(baseUrl: string, options: AuthOptions = {}): Promise<void> {
  await deleteCachedSession(baseUrl, cacheOptions(options));
  await clearFileReadCache(options.homeDir);
}

export function parseSessionContext(html: string): SessionValidation | null {
  const sesskey = firstMatch(html, [
    /"sesskey"\s*:\s*"([^"]+)"/,
    /\bsesskey\s*:\s*'([^']+)'/,
    /name=["']sesskey["'][^>]*value=["']([^"']+)["']/i,
    /value=["']([^"']+)["'][^>]*name=["']sesskey["']/i,
  ]);
  if (!sesskey) {
    return null;
  }

  const useridRaw = firstMatch(html, [
    /"userid"\s*:\s*(\d+)/,
    /\buserid\s*:\s*(\d+)/,
    /data-userid=["'](\d+)["']/i,
  ]);

  return { sesskey: decodeHtml(sesskey), userid: useridRaw ? Number(useridRaw) : 0 };
}

function validateSessionWithFetch(
  options: AuthOptions,
  extraCookies: () => readonly ExtraCookie[] = () => options.extraCookies ?? [],
): SessionValidator {
  return async (baseUrl: string, cookie: MoodleSessionCookie): Promise<SessionValidation | null> => {
    const fetcher = options.fetch ?? globalThis.fetch;
    if (!fetcher) {
      throw new AuthError("fetch is not available in this runtime.", authFailureHint(baseUrl));
    }

    let response: Response;
    try {
      response = await fetchWithSession(`${baseUrl}${DASHBOARD_PATH}`, {}, baseUrl, cookie, fetcher, extraCookies());
    } catch (error) {
      // An unreachable site is not an expired cookie. Reporting it as one sends
      // the user off to log in again while the real fault is the connection.
      const network = asNetworkError(error);
      if (network) {
        throw network;
      }
      return null;
    }

    if (response.status >= 400 || isLoginRedirect(response.url, baseUrl)) {
      return null;
    }

    const html = await response.text();
    if (looksLikeLoginPage(html)) {
      return null;
    }
    return parseSessionContext(html);
  };
}

async function firstValidSession(
  baseUrl: string,
  cookies: MoodleSessionCookie[],
  validate: SessionValidator,
): Promise<{ cookie: MoodleSessionCookie; context: SessionValidation } | null> {
  for (const cookie of cookies) {
    const context = await validate(baseUrl, cookie);
    if (context) {
      return { cookie, context };
    }
  }
  return null;
}

async function readCache(baseUrl: string, options: AuthOptions): Promise<AuthenticatedSession | null> {
  try {
    const cached = await readCachedSession(baseUrl, cacheOptions(options));
    if (!cached) return null;
    return cachedSessionToAuth(baseUrl, cached);
  } catch {
    return null;
  }
}

async function refreshSessionCache(
  baseUrl: string,
  cookie: MoodleSessionCookie,
  context: SessionValidation,
  options: AuthOptions,
  capturedCookies: readonly ExtraCookie[],
): Promise<ExtraCookie[]> {
  const session: CachedSession = {
    baseUrl,
    cookieName: cookie.name,
    cookieSource: cookie.source,
    cookieValue: cookie.value,
    sesskey: context.sesskey,
    userid: context.userid,
    savedAt: (options.now ?? Date.now)(),
  };
  let persistedCookies: ExtraCookie[] = [];
  try {
    // Keep what the previous session learned about this account: the services
    // the site disables, the dashboard profile, and the durable mobile token all
    // survive an expired cookie.
    const previous = await readCachedSession(baseUrl, { ...cacheOptions(options), allowExpired: true });
    // Mobile-service support is a property of the instance, not the account, so
    // carry it across a login even when the user changed.
    if (typeof previous?.mobileServiceEnabled === "boolean") session.mobileServiceEnabled = previous.mobileServiceEnabled;
    if (previous?.userid === context.userid) {
      if (previous.unavailable?.length) session.unavailable = previous.unavailable;
      if (previous.user) session.user = previous.user;
      if (previous.siteLabels) session.siteLabels = previous.siteLabels;
      if (previous.coursesCache) session.coursesCache = previous.coursesCache;
      if (previous.capturedCookies?.length) persistedCookies = previous.capturedCookies;
      // Only carry forward a token that can actually renew. A token without a
      // privatetoken is useless for the autologin key, so dropping it lets the
      // capture below fetch a real one instead of pinning the dead value.
      if (previous.mobileToken?.privatetoken) session.mobileToken = previous.mobileToken;
    }
    if (capturedCookies.length) persistedCookies = capturedCookies.map((cookie) => ({ ...cookie }));
    if (persistedCookies.length) session.capturedCookies = persistedCookies;
    // A genuinely new cookie is worth one attempt to obtain a durable mobile
    // token; steady-state re-validation of the same cookie must not re-ask, and a
    // site already known not to offer the service is never probed again.
    const newCookie = !previous || previous.cookieValue !== cookie.value;
    if (!session.mobileToken && newCookie && options.captureMobileToken && session.mobileServiceEnabled !== false) {
      const captured = await captureMobileToken(baseUrl, cookie, options);
      session.mobileServiceEnabled = captured.supported;
      if (captured.token) session.mobileToken = captured.token;
    }
    await writeCachedSession(session, cacheOptions(options));
  } catch {
    return persistedCookies;
  }
  return persistedCookies;
}

/**
 * Detect whether the instance offers the mobile web service and, if so, trade
 * the live session for a durable token. Best-effort: on any failure we report
 * support as unknown-but-not-false so a later login can retry.
 */
async function captureMobileToken(
  baseUrl: string,
  cookie: MoodleSessionCookie,
  options: AuthOptions,
): Promise<{ supported?: boolean; token?: MobileToken }> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  try {
    const { fetchMobileToken, readSiteAuthProfile } = await import("./mobile-login-core.js");
    const profile = await readSiteAuthProfile(baseUrl, fetchImpl);
    if (profile && !profile.mobileService) return { supported: false };
    const token = (await fetchMobileToken(baseUrl, cookie, fetchImpl)) ?? undefined;
    // With a readable config, trust its flag; otherwise a minted token is itself
    // proof of support, and no token leaves support undetermined for next time.
    return { supported: profile?.mobileService ?? (token ? true : undefined), token };
  } catch {
    return {};
  }
}

/**
 * Mint a fresh session cookie from a stored durable token and confirm it is a
 * real login for the same account. Shared by the cold-read path and the
 * background keepalive so both apply the same anti-anonymous-page guard.
 */
export async function mintValidatedSession(
  baseUrl: string,
  stored: Pick<CachedSession, "userid" | "mobileToken" | "capturedCookies">,
  options: AuthOptions = {},
): Promise<{ cookie: MoodleSessionCookie; context: SessionValidation } | null> {
  if (!stored.mobileToken?.privatetoken) return null;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const { mintSessionFromMobileToken } = await import("./mobile-login-core.js");
  // Unreachable or refused, the CLI falls back to the browser either way.
  const minted = await mintSessionFromMobileToken(baseUrl, stored.userid, stored.mobileToken, fetchImpl).catch(() => null);
  if (!minted) return null;
  const cookie: MoodleSessionCookie = { name: minted.cookie.name, value: minted.cookie.value, source: minted.cookie.source };
  const validate = options.validateSession
    ?? validateSessionWithFetch(options, () => mergeExtraCookies(options.extraCookies, stored.capturedCookies));
  const context = await validate(baseUrl, cookie);
  // A login/anonymous page also carries a sesskey but userid 0; accept the mint
  // only when it produced a genuine session for the same account.
  if (!context || context.userid === 0 || context.userid !== stored.userid) return null;
  return { cookie, context };
}

/** Try to renew via a stored durable token before touching the OS cookie store. */
async function mintFromStoredToken(
  baseUrl: string,
  options: AuthOptions,
  validate: SessionValidator,
  onCapturedCookies: (cookies: ExtraCookie[]) => void,
): Promise<AuthenticatedSession | null> {
  let stored: CachedSession | null;
  try {
    // Honours noCache: a forced fresh login never silently reuses the token.
    stored = await readCachedSession(baseUrl, { ...cacheOptions(options), allowExpired: true });
  } catch {
    return null;
  }
  if (!stored?.mobileToken?.privatetoken) return null;
  const capturedCookies = stored.capturedCookies ?? [];
  onCapturedCookies(capturedCookies);
  const result = await mintValidatedSession(baseUrl, stored, { ...options, validateSession: validate });
  if (!result) return null;
  const persistedCookies = await refreshSessionCache(baseUrl, result.cookie, result.context, options, capturedCookies);
  return { baseUrl, cookie: result.cookie, capturedCookies: persistedCookies, ...result.context, fromCache: false };
}

function cachedSessionToAuth(baseUrl: string, cached: CachedSession): AuthenticatedSession {
  return {
    baseUrl,
    cookie: { name: cached.cookieName, value: cached.cookieValue, source: cached.cookieSource ?? "cache" },
    sesskey: cached.sesskey,
    userid: cached.userid,
    capturedCookies: cached.capturedCookies ?? [],
    fromCache: true,
  };
}

function cacheOptions(options: AuthOptions) {
  return {
    homeDir: options.homeDir,
    ttlMs: options.cacheTtlMs,
    now: options.now,
    noCache: options.noCache,
  };
}

function cookieHostRank(domain: string | undefined, host: string): number | null {
  if (!domain) {
    return 2;
  }
  const normalized = domain.replace(/^\./, "").toLowerCase();
  if (normalized === host) {
    return 0;
  }
  if (host.endsWith(`.${normalized}`)) {
    return 1;
  }
  return null;
}

export function loginUrl(baseUrl: string): string {
  return siteUrl(baseUrl, LOGIN_PATH);
}

export function isLoginRedirect(responseUrl: string, baseUrl: string): boolean {
  return Boolean(responseUrl) && isSiteLoginUrl(baseUrl, new URL(responseUrl, baseUrl));
}

function looksLikeLoginPage(html: string): boolean {
  return /name=["']username["']/i.test(html) && /name=["']password["']/i.test(html);
}

function firstMatch(value: string, patterns: RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

