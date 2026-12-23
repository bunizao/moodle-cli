import { afterEach, describe, expect, it } from "vitest";
import { clearAutoConnectCache } from "@bunizao/cli-kit/auto-connect";

import { createOAuthRouter, type OAuthStorage } from "../src/worker/oauth.js";

const ISSUER = "https://identity.anthropic.com/issuers/org-abc";
const JWKS_URI = `${ISSUER}/jwks`;
const AS = "https://moodle-mcp.example.workers.dev";
const RESOURCE = `${AS}/mcp`;
const CLAUDE_CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const POLICY = { issuer: ISSUER, email: "owner@example.com" };

class MemoryStorage implements OAuthStorage {
  readonly entries = new Map<string, unknown>();
  async get<T>(key: string) { return this.entries.get(key) as T | undefined; }
  async put<T>(key: string, value: T) { this.entries.set(key, JSON.parse(JSON.stringify(value))); }
  async delete(key: string) { return this.entries.delete(key); }
  async list<T>({ prefix }: { prefix: string }) {
    return new Map([...this.entries].filter(([key]) => key.startsWith(prefix)) as Array<[string, T]>);
  }
}

const b64url = (input: string | ArrayBuffer) => Buffer.from(typeof input === "string" ? input : new Uint8Array(input)).toString("base64url");

async function setup(options: { autoConnect?: typeof POLICY | null } = {}) {
  clearAutoConnectCache();
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const fetched: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    fetched.push(url);
    if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URI });
    if (url === JWKS_URI) return Response.json({ keys: [jwk] });
    if (url === CLAUDE_CLIENT) {
      return Response.json({
        client_id: CLAUDE_CLIENT,
        client_name: "Claude",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token", JWT_BEARER],
        token_endpoint_auth_method: "none",
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const storage = new MemoryStorage();
  const router = createOAuthRouter({
    storage,
    issuer: AS,
    fetch: fetcher,
    autoConnect: options.autoConnect === undefined ? POLICY : options.autoConnect,
  });
  const sign = async (claims: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "ES256", typ: "oauth-id-jag+jwt", kid: "k1" }));
    const body = b64url(JSON.stringify({
      iss: ISSUER, sub: "opaque", email: "Owner@Example.com", aud: [AS], client_id: CLAUDE_CLIENT,
      resource: RESOURCE, iat: now, exp: now + 45, jti: crypto.randomUUID(), ...claims,
    }));
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${b64url(signature)}`;
  };
  const call = (request: Request) => router.handle(request, new URL(request.url)) as Promise<Response>;
  const token = (assertion: string, extra: Record<string, string> = {}) => call(new Request(`${AS}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: JWT_BEARER, assertion, client_id: CLAUDE_CLIENT, resource: RESOURCE, ...extra }),
  }));
  return { router, storage, sign, call, token, fetched };
}

afterEach(() => clearAutoConnectCache());

describe("Claude auto-connect", () => {
  it("advertises the JWT bearer grant and metadata documents only when configured", async () => {
    const on = await setup();
    const metadata = await (await on.call(new Request(`${AS}/.well-known/oauth-authorization-server`))).json();
    expect(metadata.grant_types_supported).toContain(JWT_BEARER);
    expect(metadata.client_id_metadata_document_supported).toBe(true);

    const off = await setup({ autoConnect: null });
    const plain = await (await off.call(new Request(`${AS}/.well-known/oauth-authorization-server`))).json();
    expect(plain.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(plain.client_id_metadata_document_supported).toBeUndefined();
    expect((await off.token(await off.sign())).status).toBe(400);
  });

  it("trades the owner's assertion for an access token without a refresh token", async () => {
    const { token, sign, router, storage } = await setup();
    const response = await token(await sign());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.refresh_token).toBeUndefined();
    expect(body.expires_in).toBe(3600);
    expect(await router.verifyAccessToken(body.access_token, RESOURCE)).toMatchObject({ clientId: CLAUDE_CLIENT, scope: "moodle.read" });
    expect((await router.listClients()).map((client) => client.clientName)).toEqual(["Claude"]);
    expect([...storage.entries.keys()].some((key) => key.includes(body.access_token))).toBe(false);
  });

  it("refuses another member, a replay, another client and a foreign resource", async () => {
    const { token, sign } = await setup();
    const member = await token(await sign({ email: "classmate@example.com" }));
    expect((await member.json()).error).toBe("access_denied");

    const assertion = await sign();
    expect((await token(assertion)).status).toBe(200);
    expect((await (await token(assertion)).json()).error).toBe("invalid_grant");

    expect((await (await token(await sign(), { client_id: "https://evil.example/client" })).json()).error).toBe("unauthorized_client");
    expect((await (await token(await sign(), { resource: "https://other.example/mcp" })).json()).error).toBe("invalid_target");
  });

  it("serves Claude's metadata-document client at /authorize, and only from allowed hosts", async () => {
    const { call, fetched } = await setup();
    const params = new URLSearchParams({
      response_type: "code",
      client_id: CLAUDE_CLIENT,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      state: "s",
    });
    const page = await call(new Request(`${AS}/oauth/authorize?${params}`));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Claude");

    params.set("client_id", "https://evil.example/client.json");
    const refused = await call(new Request(`${AS}/oauth/authorize?${params}`));
    expect(refused.status).toBe(400);
    expect(fetched).not.toContain("https://evil.example/client.json");
  });
});
