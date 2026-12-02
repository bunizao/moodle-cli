// Node sign-in for a Moodle site, published as `moodle-cli/sign-in`: the same chain `moodle auth
// login` runs (MOODLE_SESSION, a session cached on disk, browser cookies, an opt-in Okta session,
// then a CLI-owned Chromium over CDP). unicorn signs in with it on a CLI host and hands the
// cookie to createMoodleClientCore from `moodle-cli/core`. The runtime-neutral mobile-token
// exchange stays in core.
export {
  authenticateWithPastedCookie,
  getAuthenticatedSession,
  getAuthenticatedSessionWithBrowserFallback,
  invalidateCachedSession,
  loadSessionFromEnv,
  loginUrl,
  matchingMoodleSessionCookies,
  MINIMUM_NODE_FOR_BROWSER_COOKIES,
  parsePastedSessionCookie,
  type AuthenticatedSession,
  type AuthOptions,
  type BrowserLoginOptions,
  type CookieProvider,
  type MoodleSessionCookie,
  type SessionValidation,
  type SessionValidator,
} from "./auth.js";
export { findChromiumBrowser, loginWithCdp, type CdpLoginOptions, type CdpLoginResult } from "./cdp-login.js";
export {
  defaultOktaCli,
  exportOktaSecrets,
  OKTA_WORKER_SECRETS,
  OktaSignInFailed,
  sessionFromOkta,
  type OktaCli,
  type OktaCookie,
  type OktaSourceOptions,
  type OktaWorkerSecrets,
} from "./okta.js";
export { AuthError } from "./errors.js";
