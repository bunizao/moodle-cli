import { autoConnectPolicy } from "@bunizao/cli-kit/auto-connect";

import { createBrowserRunLogin, type BrowserRunBinding, type LoginBrowser } from "./browser-login.js";
import type { DurableObjectNamespaceLike } from "./http.js";
import { AUTHORIZE_PATH, createOAuthRouter, LOGIN_PATH, randomSecret, type AccessGrant, type OAuthRouter, type OAuthStorage, type PairingIssue } from "./oauth.js";
import { createOwnerLogin, createSessionAdopter, type OwnerLogin, type OwnerLoginOptions } from "./owner-login.js";
import { setSiteIcon } from "./pages.js";
import { siteIcon } from "./site-icon.js";

export const OAUTH_ROUTE_PREFIXES = ["/oauth/", "/.well-known/oauth-"] as const;
export const INTERNAL_VERIFY_PATH = "/internal/verify";
export const INTERNAL_PAIR_PATH = "/internal/pair";

export interface AuthBrokerStateLike {
  storage: OAuthStorage;
}

export interface AuthBrokerEnv {
  EXPECTED_HOST?: string;
  SESSION_SYNC_TOKEN_DIGEST?: string;
  OAUTH_ALLOWED_REDIRECT_HOSTS?: string;
  /** Claude auto-connect: the organization's issuer URL and the owner's Claude address. */
  AUTO_CONNECT_ISSUER?: string;
  AUTO_CONNECT_EMAIL?: string;
  MOODLE_ORIGIN?: string;
  BROWSER?: BrowserRunBinding;
  SESSION_BROKER?: DurableObjectNamespaceLike;
}

export interface AuthBrokerDependencies {
  now?: () => number;
  browser?: LoginBrowser;
  adopt?: OwnerLoginOptions["adopt"];
  /** The data:image/ URI shown on sign-in and approval pages. */
  icon?: () => Promise<string | undefined>;
}

export function isOAuthRoute(pathname: string): boolean {
  return OAUTH_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function parseAllowedRedirectHosts(value: string | undefined): string[] | undefined {
  const hosts = (value ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  return hosts.length ? hosts : undefined;
}

/** The university's own Moodle icon, else Moodle's: many sites hide even their favicon behind single sign-on. */
async function moodleIcon(origin: string | undefined): Promise<string | undefined> {
  return (origin ? await siteIcon(origin) : undefined) ?? (await siteIcon("https://moodle.org"));
}

export class AuthBroker {
  private readonly now: () => number;
  private readonly browser?: LoginBrowser;
  private readonly adopt?: OwnerLoginOptions["adopt"];
  private readonly icon: () => Promise<string | undefined>;
  private pending: Promise<unknown> = Promise.resolve();
  private verifiedOwnerCredential?: string;

  constructor(
    private readonly state: AuthBrokerStateLike,
    private readonly env: AuthBrokerEnv,
    dependencies: AuthBrokerDependencies = {},
  ) {
    this.now = dependencies.now ?? Date.now;
    this.browser = dependencies.browser ?? (env.BROWSER ? createBrowserRunLogin(env.BROWSER) : undefined);
    this.adopt = dependencies.adopt ?? (env.SESSION_BROKER ? createSessionAdopter(env.SESSION_BROKER) : undefined);
    this.icon = dependencies.icon ?? (() => moodleIcon(env.MOODLE_ORIGIN));
  }

  async fetch(request: Request): Promise<Response> {
    // Fetched outside the queue, so a slow Moodle site never holds up token checks.
    const { pathname } = new URL(request.url);
    if (pathname === LOGIN_PATH || pathname === AUTHORIZE_PATH) setSiteIcon(await this.icon());
    const response = this.pending.then(() => this.route(request));
    this.pending = response.catch(() => undefined);
    return response;
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { router, owner } = this.router(this.issuer(url));
    if (this.env.SESSION_SYNC_TOKEN_DIGEST && this.verifiedOwnerCredential !== this.env.SESSION_SYNC_TOKEN_DIGEST) {
      const previous = await this.state.storage.get<string>("oauth:owner-credential");
      if (previous !== this.env.SESSION_SYNC_TOKEN_DIGEST) {
        await router.revokeClients();
        await this.state.storage.put("oauth:owner-credential", this.env.SESSION_SYNC_TOKEN_DIGEST);
      }
      this.verifiedOwnerCredential = this.env.SESSION_SYNC_TOKEN_DIGEST;
    }
    if (url.pathname === "/internal/clients") {
      if (request.method === "GET") return Response.json({ clients: await router.listClients() });
      if (request.method === "DELETE") {
        const clientId = url.searchParams.get("client_id") ?? undefined;
        await router.revokeClients(clientId);
        // An owner cookie would let the same browser approve a new client at once.
        if (!clientId) await owner.signOutAll();
        return new Response(null, { status: 204 });
      }
    }

    if (url.pathname === INTERNAL_VERIFY_PATH && request.method === "POST") {
      const input = await safeJson(request);
      const token = typeof input?.token === "string" ? input.token : "";
      const resource = typeof input?.resource === "string" ? input.resource : "";
      const grant = await router.verifyAccessToken(token, resource);
      return grant ? Response.json(grant) : new Response(null, { status: 401 });
    }
    if (url.pathname === INTERNAL_PAIR_PATH && request.method === "POST") {
      return Response.json(await router.createPairing());
    }

    if (url.pathname === LOGIN_PATH) return owner.handle(request, url);
    const response = await router.handle(request, url);
    return response ?? new Response(null, { status: 404 });
  }

  private issuer(url: URL): string {
    return this.env.EXPECTED_HOST ? `https://${this.env.EXPECTED_HOST}` : url.origin;
  }

  private router(issuer: string): { router: OAuthRouter; owner: OwnerLogin } {
    const allowedRedirectHosts = parseAllowedRedirectHosts(this.env.OAUTH_ALLOWED_REDIRECT_HOSTS);
    // The two need each other: approval asks who the owner is, and claiming a fresh
    // Worker spends the pairing code the router holds.
    const owner = createOwnerLogin({
      storage: this.state.storage,
      mcpUrl: `${issuer}/mcp`,
      now: this.now,
      createSecret: randomSecret,
      pairing: { check: (code) => router.checkPairingCode(code), close: () => router.closePairing() },
      // MOODLE_ORIGIN is the site root, install path included; cutting it to the origin
      // would open sign-in on the wrong page and miss the path-scoped cookie.
      ...(this.env.MOODLE_ORIGIN ? { moodleOrigin: this.env.MOODLE_ORIGIN.replace(/\/+$/u, "") } : {}),
      ...(this.browser ? { browser: this.browser } : {}),
      ...(this.adopt ? { adopt: this.adopt } : {}),
    });
    const router = createOAuthRouter({
      storage: this.state.storage,
      issuer,
      owner,
      now: this.now,
      autoConnect: autoConnectPolicy(this.env),
      ...(allowedRedirectHosts ? { allowedRedirectHosts } : {}),
    });
    return { router, owner };
  }
}

export interface AuthBrokerApi {
  handleOAuth(request: Request, url: URL): Promise<Response>;
  verifyAccessToken(token: string, resource: string): Promise<AccessGrant | null>;
  createPairing(): Promise<PairingIssue>;
  manageClients(request: Request): Promise<Response>;
}

export interface AuthBrokerStubLike {
  fetch(request: Request): Promise<Response>;
}

export function createAuthBrokerApi(stub: AuthBrokerStubLike, issuer = "https://auth-broker"): AuthBrokerApi {
  return {
    manageClients: (request) => {
      const url = new URL(request.url);
      return stub.fetch(new Request(`${issuer}/internal/clients${url.search}`, { method: request.method }));
    },
    handleOAuth: (request) => stub.fetch(new Request(request.url, request)),
    async verifyAccessToken(token, resource) {
      const response = await stub.fetch(new Request(issuer + INTERNAL_VERIFY_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, resource }),
      }));
      if (!response.ok) return null;
      const grant = await safeJson(response);
      return typeof grant?.clientId === "string" && typeof grant.scope === "string"
        ? {
          clientId: grant.clientId,
          scope: grant.scope,
          ...(typeof grant.expiresAt === "number" ? { expiresAt: grant.expiresAt } : {}),
        }
        : null;
    },
    async createPairing() {
      const response = await stub.fetch(new Request(issuer + INTERNAL_PAIR_PATH, { method: "POST" }));
      const issue = await safeJson(response);
      if (!response.ok || typeof issue?.code !== "string" || typeof issue.expiresAt !== "number") {
        throw new Error("The authorization broker could not create a pairing code.");
      }
      return { code: issue.code, expiresAt: issue.expiresAt };
    },
  };
}

async function safeJson(source: Request | Response): Promise<Record<string, unknown> | null> {
  try {
    const value = await source.json();
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}
