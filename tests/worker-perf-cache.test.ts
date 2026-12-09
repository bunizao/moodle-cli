import { describe, expect, it, vi } from "vitest";

import type { MoodleFile, MoodleGateway } from "../src/mcp/gateway.js";
import workerEntrypoint from "../src/worker/entry.js";
import { createCachedGateway } from "../src/worker/gateway-cache.js";
import {
  SessionBroker,
  createWorkerHandler,
  digestBearerToken,
  type DurableObjectStorageLike,
  type MoodleSessionUpstream,
  type WorkerEnv,
} from "../src/worker/index.js";
import { siteIcon } from "../src/worker/site-icon.js";

const ACCESS_TOKEN = "access-token";
const ORIGIN = "https://moodle-mcp.example.workers.dev";
const MOODLE_ORIGIN = "https://lms.example.edu";

async function makeWorkerEnv(): Promise<WorkerEnv> {
  return {
    EXPECTED_HOST: "moodle-mcp.example.workers.dev",
    MCP_ACCESS_TOKEN_DIGEST: await digestBearerToken(ACCESS_TOKEN),
    SESSION_SYNC_TOKEN_DIGEST: await digestBearerToken("sync-token"),
  };
}

function mcpRequest(body: unknown, extraHeaders: Record<string, string> = {}): Request {
  const headers = new Headers({
    host: "moodle-mcp.example.workers.dev",
    authorization: `Bearer ${ACCESS_TOKEN}`,
    "content-type": "application/json",
    "mcp-protocol-version": "2025-06-18",
    ...extraHeaders,
  });
  return new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("Worker edge short-circuit", () => {
  it("answers ping, tools/list, and notifications at the edge without touching SESSION_BROKER", async () => {
    const env = await makeWorkerEnv();
    const doFetch = vi.fn();
    env.SESSION_BROKER = {
      idFromName: vi.fn(() => "primary"),
      get: vi.fn(() => ({ fetch: doFetch })),
    };

    const pingRes = await workerEntrypoint.fetch(
      mcpRequest({ jsonrpc: "2.0", id: 1, method: "ping" }),
      env,
    );
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

    const listRes = await workerEntrypoint.fetch(
      mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listed = await listRes.json() as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.length).toBeGreaterThan(5);
    expect(listed.result.tools.some((t) => t.name === "submit")).toBe(false);

    const notifyRes = await workerEntrypoint.fetch(
      mcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }),
      env,
    );
    expect(notifyRes.status).toBe(202);
    expect(doFetch).not.toHaveBeenCalled();
  });
});

describe("Worker gateway cache & Cloudflare edge file cache", () => {
  const SAMPLE_COURSE = { id: 10, fullname: "CS101", shortname: "CS101", category: 1, visible: true, startdate: 0 };
  const SAMPLE_USER = { userid: 42, username: "ada", fullname: "Ada", sitename: "LMS", siteurl: MOODLE_ORIGIN };
  const SAMPLE_ALERTS = {
    notifications: [],
    notification_count: 0,
    unread_notification_count: 0,
    starred_message_count: 0,
    individual_message_count: 0,
    group_message_count: 0,
    self_message_count: 0,
    unread_starred_message_count: 0,
    unread_individual_message_count: 0,
    unread_group_message_count: 0,
    unread_self_message_count: 0,
    direct_message_count: 0,
    unread_direct_message_count: 0,
  };

  function stubGateway(overrides: Partial<MoodleGateway> = {}): MoodleGateway {
    const fail = vi.fn(async () => { throw new Error("unexpected"); });
    return {
      getUser: vi.fn(async () => SAMPLE_USER),
      getOverview: vi.fn(async () => ({ user: SAMPLE_USER, courses: [], todo: [], alerts: SAMPLE_ALERTS, errors: [] })),
      getDue: vi.fn(async () => []),
      listCourses: vi.fn(async () => [SAMPLE_COURSE]),
      getCourse: vi.fn(async () => ({ course: SAMPLE_COURSE, sections: [] })),
      listActivities: vi.fn(async () => []),
      getActivity: fail,
      getGrades: vi.fn(async () => ({ course_id: 10, course_name: "CS101", learner_name: "Ada", total_grade: "", total_range: "", total_percentage: "", items: [], url: `${MOODLE_ORIGIN}/grade/report/user/index.php?id=10` })),
      listForums: vi.fn(async () => []),
      searchForums: vi.fn(async () => []),
      getThread: fail,
      getFile: vi.fn(async ({ source }): Promise<MoodleFile> => ({
        name: "spec.pdf",
        mimeType: "application/pdf",
        bytes: 4,
        uri: `${MOODLE_ORIGIN}/pluginfile.php/${source}/spec.pdf`,
        blob: "JVBERg==",
      })),
      ...overrides,
    };
  }

  it("caches reads with TTL, coalesces concurrent requests, and never caches overview errors", async () => {
    let now = 1_000;
    let releaseCourses!: (v: Array<typeof SAMPLE_COURSE>) => void;
    const inner = stubGateway({
      listCourses: vi.fn(() => new Promise<Array<typeof SAMPLE_COURSE>>((resolve) => { releaseCourses = resolve; })),
      getOverview: vi.fn()
        .mockResolvedValueOnce({ user: SAMPLE_USER, courses: [], todo: [], alerts: SAMPLE_ALERTS, errors: ["partial"] })
        .mockResolvedValueOnce({ user: SAMPLE_USER, courses: [], todo: [], alerts: SAMPLE_ALERTS, errors: [] }),
    });
    const gw = createCachedGateway(inner, { now: () => now, fileCacheScope: "scope", edgeCache: null });

    const [p1, p2] = [gw.listCourses(), gw.listCourses()];
    releaseCourses([SAMPLE_COURSE]);
    expect(await p1).toEqual(await p2);
    expect(inner.listCourses).toHaveBeenCalledTimes(1);

    // Hit within TTL.
    now += 30_000;
    await gw.listCourses();
    expect(inner.listCourses).toHaveBeenCalledTimes(1);

    // Miss after 60s TTL.
    now += 31_000;
    const p3 = gw.listCourses();
    releaseCourses([SAMPLE_COURSE]);
    await p3;
    expect(inner.listCourses).toHaveBeenCalledTimes(2);

    // Overview with errors is NOT cached; clean overview IS cached.
    await gw.getOverview({ todoDays: 7 });
    await gw.getOverview({ todoDays: 7 });
    await gw.getOverview({ todoDays: 7 });
    expect(inner.getOverview).toHaveBeenCalledTimes(2);
  });

  it("caches getFile in memory and Cloudflare Cache API without leaking cookies in cache keys", async () => {
    let now = 1_000;
    const edgeStore = new Map<string, Response>();
    const edgeCache = {
      match: vi.fn(async (req: Request | string) => {
        const key = typeof req === "string" ? req : req.url;
        return edgeStore.get(key)?.clone();
      }),
      put: vi.fn(async (req: Request | string, res: Response) => {
        const key = typeof req === "string" ? req : req.url;
        edgeStore.set(key, res.clone());
      }),
    };
    const secretCookie = "SUPER_SECRET_COOKIE_VALUE";
    const inner = stubGateway();
    const background: Promise<unknown>[] = [];
    const gw1 = createCachedGateway(inner, {
      now: () => now,
      fileCacheScope: `${MOODLE_ORIGIN}\x0042\x001\x00${secretCookie}`,
      edgeCache,
      waitUntil: (promise) => { background.push(promise); },
    });

    const first = await gw1.getFile({ source: 77 });
    const second = await gw1.getFile({ source: 77 });
    await Promise.all(background);
    expect(second).toEqual(first);
    expect(inner.getFile).toHaveBeenCalledTimes(1);
    expect(edgeCache.put).toHaveBeenCalledTimes(1);
    for (const [key, res] of edgeStore.entries()) {
      expect(key).not.toContain(secretCookie);
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    }

    // A fresh gateway instance (simulating DO restart) hits the edge cache with 0 upstream calls.
    const gw2 = createCachedGateway(inner, {
      now: () => now,
      fileCacheScope: `${MOODLE_ORIGIN}\x0042\x001\x00${secretCookie}`,
      edgeCache,
    });
    const third = await gw2.getFile({ source: 77 });
    expect(third).toEqual(first);
    expect(inner.getFile).toHaveBeenCalledTimes(1);
  });

  it("clears cached gateway entries when submitAssignment runs", async () => {
    const inner = stubGateway({
      submitAssignment: vi.fn(async () => ({ id: 1, name: "A1", action: "submitted", checked_at: new Date().toISOString() }) as never),
    });
    const gw = createCachedGateway(inner, { now: () => 1_000, fileCacheScope: "scope", edgeCache: null });
    await gw.listCourses();
    await gw.listCourses();
    expect(inner.listCourses).toHaveBeenCalledTimes(1);

    await gw.submitAssignment!({ id: 1, files: [] } as never);
    await gw.listCourses();
    expect(inner.listCourses).toHaveBeenCalledTimes(2);
  });

  it("rejects revoked OAuth access tokens immediately with zero isolate-cache bypass", async () => {
    let active = true;
    const authBroker = {
      handleOAuth: vi.fn(),
      manageClients: vi.fn(),
      createPairing: vi.fn(),
      verifyAccessToken: vi.fn(async () => (active ? { clientId: "c1", expiresAt: Date.now() + 60_000 } : null)),
    };
    const worker = createWorkerHandler({
      mcpServer: { handle: vi.fn(async () => ({ jsonrpc: "2.0" as const, id: 1, result: {} })) },
      authBroker: () => authBroker as never,
    });
    const env = await makeWorkerEnv();
    const makeReq = () => new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        host: "moodle-mcp.example.workers.dev",
        authorization: "Bearer oauth-live-token",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

    expect((await worker.fetch(makeReq(), env)).status).toBe(200);
    active = false;
    expect((await worker.fetch(makeReq(), env)).status).toBe(401);
    expect(authBroker.verifyAccessToken).toHaveBeenCalledTimes(2);
  });

  it("aborts lower-priority stalled favicon probes immediately when highest-priority icon succeeds", async () => {
    const origin = "https://fast-icon-abort.example.edu";
    let lowerAborted = false;
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'></svg>";
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === `${origin}/`) {
        return new Response(
          `<html><head><link rel="icon" type="image/svg+xml" href="/logo.svg"><link rel="icon" sizes="32x32" href="/slow.png"></head></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      if (url === `${origin}/logo.svg`) {
        return new Response(svg, { status: 200, headers: { "content-type": "image/svg+xml" } });
      }
      // Simulate a stalled lower-priority probe that only resolves when aborted.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          lowerAborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      });
    };

    const t0 = performance.now();
    const icon = await siteIcon(origin, { fetch: fetchMock, timeoutMs: 3000 });
    const elapsed = performance.now() - t0;
    expect(icon).toContain("data:image/svg+xml;base64,");
    expect(lowerAborted).toBe(true);
    expect(elapsed).toBeLessThan(500);
  });

  it("reuses warm DO gateway cache across SessionBroker turns and invalidates on session replacement", async () => {
    const values = new Map<string, unknown>();
    const storage: DurableObjectStorageLike = {
      async get<T>(k: string) { return values.get(k) as T | undefined; },
      async put<T>(k: string, v: T) { values.set(k, structuredClone(v)); },
      async setAlarm() {},
    };
    const upstream: MoodleSessionUpstream = {
      validate: vi.fn(async () => ({ valid: true as const, sesskey: "s1", moodleUserId: 42, remainingSeconds: 7200 })),
      touch: vi.fn(async () => ({ alive: true, remainingSeconds: 7200 })),
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json([
      { error: false, data: { userid: 42, username: "ada", fullname: "Ada", sitename: "LMS", siteurl: MOODLE_ORIGIN } },
    ]));
    const broker = new SessionBroker(
      { storage },
      { MOODLE_ORIGIN, SESSION_ENCRYPTION_KEY: "test-key" },
      { upstream, fetchImpl, now: () => 5_000 },
    );

    await broker.fetch(new Request("https://session-broker/session", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ moodleOrigin: MOODLE_ORIGIN, cookieName: "MoodleSession", cookieValue: "cookie-1", expectedRevision: null }),
    }));

    const callGetUser = () => broker.fetch(new Request("https://session-broker/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_user", arguments: {} } },
        context: { protocolVersion: "2025-06-18", method: "tools/call", toolName: "get_user" },
      }),
    }));

    expect((await callGetUser()).status).toBe(200);
    expect((await callGetUser()).status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Replacing the session invalidates the cached gateway & server.
    await broker.fetch(new Request("https://session-broker/session", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ moodleOrigin: MOODLE_ORIGIN, cookieName: "MoodleSession", cookieValue: "cookie-2", expectedRevision: 1 }),
    }));
    expect((await callGetUser()).status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("marks a definitively rejected session expired, evicts cached DO/edge data, and preserves concurrent replacement sessions", async () => {
    const values = new Map<string, unknown>();
    let transactionTail = Promise.resolve();
    const storage: DurableObjectStorageLike = {
      async get<T>(k: string) { return values.get(k) as T | undefined; },
      async put<T>(k: string, v: T) { values.set(k, structuredClone(v)); },
      async setAlarm() {},
      async deleteAlarm() {},
      async transaction<T>(cb: (tx: DurableObjectStorageLike) => Promise<T>): Promise<T> {
        const prev = transactionTail;
        let release!: () => void;
        transactionTail = new Promise<void>((resolve) => { release = resolve; });
        await prev;
        try { return await cb(storage); } finally { release(); }
      },
    };
    const edgeStore = new Map<string, Response>();
    const edgeCache = {
      match: vi.fn(async (req: Request | string) => edgeStore.get(typeof req === "string" ? req : req.url)?.clone()),
      put: vi.fn(async (req: Request | string, res: Response) => { edgeStore.set(typeof req === "string" ? req : req.url, res.clone()); }),
      delete: vi.fn(async (req: Request | string) => edgeStore.delete(typeof req === "string" ? req : req.url)),
    };
    const background: Promise<unknown>[] = [];
    const upstream: MoodleSessionUpstream = {
      validate: vi.fn(async () => ({ valid: true as const, sesskey: "s1", moodleUserId: 42, remainingSeconds: 7200 })),
      touch: vi.fn(async () => ({ alive: true, remainingSeconds: 7200 })),
    };

    const fileUrl = `${MOODLE_ORIGIN}/pluginfile.php/1/notes.txt`;
    let rejected = false;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const cookie = new Headers(init?.headers).get("cookie");
      if (rejected && cookie === "MoodleSession=cookie-1") {
        return Response.json([{ error: true, exception: { errorcode: "servicerequireslogin", message: "Expired" } }]);
      }
      if (url === fileUrl) {
        const res = new Response("hello", {
          headers: { "content-type": "text/plain", "content-disposition": 'attachment; filename="notes.txt"' },
        });
        Object.defineProperty(res, "url", { value: fileUrl });
        return res;
      }
      const info = new URL(url).searchParams.get("info");
      if (info === "core_enrol_get_users_courses") {
        return Response.json([{ error: false, data: [{ id: 10, shortname: "CS1", fullname: "Course 1", category: 1, visible: true, startdate: 0 }] }]);
      }
      return Response.json([
        { error: false, data: { userid: 42, username: "ada", fullname: "Ada", sitename: "LMS", siteurl: MOODLE_ORIGIN } },
      ]);
    });

    const broker = new SessionBroker(
      { storage, waitUntil: (p) => { background.push(p); } },
      { MOODLE_ORIGIN, SESSION_ENCRYPTION_KEY: "test-key" },
      { upstream, fetchImpl, edgeCache, now: () => 5_000 },
    );

    await broker.fetch(new Request("https://session-broker/session", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ moodleOrigin: MOODLE_ORIGIN, cookieName: "MoodleSession", cookieValue: "cookie-1", expectedRevision: null }),
    }));

    const callTool = (name: string, args: Record<string, unknown> = {}) => broker.fetch(new Request("https://session-broker/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        context: { protocolVersion: "2025-06-18", method: "tools/call", toolName: name },
      }),
    }));

    // Warm DO memory cache (get_user) and edge cache (get_file).
    expect((await callTool("get_user")).status).toBe(200);
    expect((await callTool("get_file", { source: fileUrl })).status).toBe(200);
    await Promise.all(background.splice(0));
    expect(edgeStore.size).toBe(1);

    // Moodle revokes cookie-1. An uncached read triggers rejection; renewal is unavailable.
    rejected = true;
    const failedUnits = await (await callTool("units")).json() as { response: { result: { isError?: boolean } } };
    expect(failedUnits.response.result.isError).toBe(true);
    await Promise.all(background.splice(0));

    // Edge cache namespace retired, readiness reports SESSION_EXPIRED, and previously cached tools fail auth.
    expect(edgeStore.size).toBe(0);
    const ready = await broker.fetch(new Request("https://session-broker/readyz"));
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({ checks: { "moodle:session": [{ code: "SESSION_EXPIRED", revision: 1 }] } });

    const staleUser = await (await callTool("get_user")).json() as { response: { result: { isError?: boolean } } };
    expect(staleUser.response.result.isError).toBe(true);

    // Concurrent replacement race: rev 2 arrives while rev 1's renewal is failing and MUST survive untouched.
    let finishMint!: (v: null) => void;
    const racingUpstream: MoodleSessionUpstream = {
      validate: vi.fn(async () => ({ valid: true as const, sesskey: "s2", moodleUserId: 42, remainingSeconds: 7200 })),
      touch: vi.fn(async () => ({ alive: true, remainingSeconds: 7200 })),
      captureMobileToken: vi.fn(async () => ({ wstoken: "ws", privatetoken: "pt" })),
      mintSession: vi.fn(() => new Promise<null>((resolve) => { finishMint = resolve; })),
    };
    const broker2 = new SessionBroker(
      { storage: new MapStorage(), waitUntil: (p) => { background.push(p); } },
      { MOODLE_ORIGIN, SESSION_ENCRYPTION_KEY: "test-key" },
      { upstream: racingUpstream, fetchImpl, edgeCache, now: () => 10_000 },
    );
    await broker2.fetch(new Request("https://session-broker/session", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ moodleOrigin: MOODLE_ORIGIN, cookieName: "MoodleSession", cookieValue: "cookie-1", expectedRevision: null }),
    }));
    const pendingUnits = broker2.fetch(new Request("https://session-broker/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "units", arguments: {} } },
        context: { protocolVersion: "2025-06-18", method: "tools/call", toolName: "units" },
      }),
    }));
    await vi.waitFor(() => expect(racingUpstream.mintSession).toHaveBeenCalledTimes(1));

    // Upload fresh cookie-2 (revision 2) while cookie-1's failing renewal is in flight.
    const uploaded = await broker2.fetch(new Request("https://session-broker/session", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ moodleOrigin: MOODLE_ORIGIN, cookieName: "MoodleSession", cookieValue: "cookie-2", expectedRevision: 1 }),
    }));
    expect(uploaded.status).toBe(201);
    finishMint(null);
    await pendingUnits;

    const ready2 = await broker2.fetch(new Request("https://session-broker/readyz"));
    expect(ready2.status).toBe(200);
    expect(await ready2.json()).toMatchObject({ checks: { "moodle:session": [{ code: "SESSION_VALID", revision: 2 }] } });
  });

  it("advances cache generation on real submitAssignment so edge files and stale in-flight reads are never reused", async () => {
    let courseVersion = 1;
    let fileVersion = 1;
    let releaseStaleCourses!: (v: Array<typeof SAMPLE_COURSE>) => void;
    let releaseStaleFile!: (v: MoodleFile) => void;

    const edgeStore = new Map<string, Response>();
    // Edge cache intentionally omits delete() to verify generation-scoped keys alone prevent stale edge reuse.
    const edgeCache = {
      match: vi.fn(async (req: Request | string) => edgeStore.get(typeof req === "string" ? req : req.url)?.clone()),
      put: vi.fn(async (req: Request | string, res: Response) => { edgeStore.set(typeof req === "string" ? req : req.url, res.clone()); }),
    };

    const inner = stubGateway({
      listCourses: vi.fn()
        .mockImplementationOnce(() => new Promise<Array<typeof SAMPLE_COURSE>>((resolve) => { releaseStaleCourses = resolve; }))
        .mockImplementation(async () => [{ ...SAMPLE_COURSE, shortname: `CS${courseVersion}` }]),
      getFile: vi.fn()
        .mockImplementationOnce(async (): Promise<MoodleFile> => ({
          name: "draft.pdf",
          mimeType: "application/pdf",
          bytes: 4,
          uri: `${MOODLE_ORIGIN}/pluginfile.php/77/draft.pdf`,
          blob: "djE=",
        }))
        .mockImplementationOnce(() => new Promise<MoodleFile>((resolve) => { releaseStaleFile = resolve; }))
        .mockImplementation(async (): Promise<MoodleFile> => ({
          name: "final.pdf",
          mimeType: "application/pdf",
          bytes: 4,
          uri: `${MOODLE_ORIGIN}/pluginfile.php/77/final.pdf`,
          blob: `dj${fileVersion}=`,
        })),
      submitAssignment: vi.fn(async () => ({ id: 1, name: "A1", action: "submitted", checked_at: new Date().toISOString() }) as never),
    });

    const background: Promise<unknown>[] = [];
    const gw = createCachedGateway(inner, {
      now: () => 1_000,
      fileCacheScope: "scope",
      edgeCache,
      waitUntil: (p) => { background.push(p); },
    });

    // Warm edge file cache at generation 0.
    expect((await gw.getFile({ source: 77 })).name).toBe("draft.pdf");
    await Promise.all(background.splice(0));
    expect(edgeStore.size).toBe(1);

    // Dry-run submit MUST NOT invalidate caches.
    await gw.submitAssignment!({ activityId: 1, files: [], dryRun: true });
    expect((await gw.getFile({ source: 77 })).name).toBe("draft.pdf");
    expect(inner.getFile).toHaveBeenCalledTimes(1);

    // Start two pre-submit reads (courses + a second file source) that remain in flight across the real submit.
    const staleCoursesPromise = gw.listCourses();
    const staleFilePromise = gw.getFile({ source: 88 });
    await vi.waitFor(() => expect(releaseStaleFile).toBeTypeOf("function"));

    // Real submit completes while both reads are still in flight.
    courseVersion = 2;
    fileVersion = 2;
    await gw.submitAssignment!({ activityId: 1, files: [] });

    // Resolving stale pre-submit reads MUST NOT poison the post-submit cache.
    releaseStaleCourses([{ ...SAMPLE_COURSE, shortname: "STALE" }]);
    releaseStaleFile({
      name: "stale.pdf",
      mimeType: "application/pdf",
      bytes: 4,
      uri: `${MOODLE_ORIGIN}/pluginfile.php/88/stale.pdf`,
      blob: "c3RhbGU=",
    });
    expect((await staleCoursesPromise)[0]?.shortname).toBe("STALE");
    expect((await staleFilePromise).name).toBe("stale.pdf");
    await Promise.all(background.splice(0));

    // Post-submit reads bypass both the stale pre-submit edge entry (source 77) and the stale in-flight results (courses, source 88).
    expect((await gw.listCourses())[0]?.shortname).toBe("CS2");
    expect((await gw.getFile({ source: 77 })).name).toBe("final.pdf");
    expect((await gw.getFile({ source: 88 })).name).toBe("final.pdf");
  });

  it("prevents a stale in-flight touch from restoring SESSION_VALID or rolling back cache_epoch after expiration", async () => {
    const storage = new MapStorage();
    let releaseTouch!: (result: { alive: boolean; remainingSeconds: number }) => void;
    const upstream: MoodleSessionUpstream = {
      validate: vi.fn(async () => ({ valid: true as const, sesskey: "s1", moodleUserId: 42, remainingSeconds: 7200 })),
      touch: vi.fn(() => new Promise<{ alive: boolean; remainingSeconds: number }>((resolve) => { releaseTouch = resolve; })),
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json([
      { error: true, exception: { errorcode: "servicerequireslogin", message: "Expired" } },
    ]));

    const broker = new SessionBroker(
      { storage },
      { MOODLE_ORIGIN, SESSION_ENCRYPTION_KEY: "test-key" },
      { upstream, fetchImpl, now: () => 5_000 },
    );

    await broker.fetch(new Request("https://session-broker/session", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ moodleOrigin: MOODLE_ORIGIN, cookieName: "MoodleSession", cookieValue: "cookie-1", expectedRevision: null }),
    }));

    // Start a slow keepalive touch while rev 1 is still live.
    const pendingTouch = broker.fetch(new Request("https://session-broker/session/touch", { method: "POST" }));
    await vi.waitFor(() => expect(upstream.touch).toHaveBeenCalledTimes(1));

    // Meanwhile, Moodle rejects cookie-1 on an MCP call and SessionBroker marks rev 1 expired (and bumps cache_epoch).
    const failedMcp = await broker.fetch(new Request("https://session-broker/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "units", arguments: {} } },
        context: { protocolVersion: "2025-06-18", method: "tools/call", toolName: "units" },
      }),
    }));
    expect(failedMcp.status).toBe(200);
    expect(((await failedMcp.json()) as { response: { result: { isError?: boolean } } }).response.result.isError).toBe(true);

    // Now the stale touch resolves with alive: true — CAS MUST reject it so SESSION_EXPIRED & cache_epoch survive.
    releaseTouch({ alive: true, remainingSeconds: 3600 });
    const touchRes = await pendingTouch;
    expect(touchRes.status).toBe(409);
    expect(await touchRes.json()).toMatchObject({ code: "SESSION_EXPIRED" });

    const ready = await broker.fetch(new Request("https://session-broker/readyz"));
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({ checks: { "moodle:session": [{ code: "SESSION_EXPIRED", revision: 1 }] } });
  });

  it("marks a minted replacement cookie SESSION_EXPIRED on /readyz when Moodle also rejects it on retry", async () => {
    const storage = new MapStorage();
    const upstream: MoodleSessionUpstream = {
      validate: vi.fn(async (candidate) => ({
        valid: true as const,
        sesskey: candidate.cookieValue === "minted-bad" ? "s2" : "s1",
        moodleUserId: 42,
        remainingSeconds: 7200,
      })),
      touch: vi.fn(async () => ({ alive: true, remainingSeconds: 7200 })),
      captureMobileToken: vi.fn(async () => ({ wstoken: "ws", privatetoken: "pt" })),
      mintSession: vi.fn(async () => ({ name: "MoodleSession", value: "minted-bad" })),
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json([
      { error: true, exception: { errorcode: "servicerequireslogin", message: "Expired" } },
    ]));

    const broker = new SessionBroker(
      { storage },
      { MOODLE_ORIGIN, SESSION_ENCRYPTION_KEY: "test-key" },
      { upstream, fetchImpl, now: () => 5_000 },
    );

    await broker.fetch(new Request("https://session-broker/session", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ moodleOrigin: MOODLE_ORIGIN, cookieName: "MoodleSession", cookieValue: "cookie-1", expectedRevision: null }),
    }));

    const callRes = await broker.fetch(new Request("https://session-broker/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "units", arguments: {} } },
        context: { protocolVersion: "2025-06-18", method: "tools/call", toolName: "units" },
      }),
    }));
    const body = await callRes.json() as { response: { result: { isError?: boolean } } };
    expect(body.response.result.isError).toBe(true);
    expect(upstream.mintSession).toHaveBeenCalledTimes(1);

    // Even though revision 2 (minted-bad) was stored before retry, its rejection on retry must expire revision 2!
    const ready = await broker.fetch(new Request("https://session-broker/readyz"));
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({ checks: { "moodle:session": [{ code: "SESSION_EXPIRED", revision: 2 }] } });
  });

  it("prevents delayed edge put from reviving stale files across gateway recreation and invalidates even when submitAssignment throws after saving draft", async () => {
    const edgeStore = new Map<string, Response>();
    let releaseDelayedPut!: () => void;
    let delayedPutStarted!: () => void;
    const onDelayedPutStarted = new Promise<void>((resolve) => { delayedPutStarted = resolve; });
    let firstPut = true;

    const edgeCache = {
      match: vi.fn(async (req: Request | string) => edgeStore.get(typeof req === "string" ? req : req.url)?.clone()),
      put: vi.fn(async (req: Request | string, res: Response) => {
        const key = typeof req === "string" ? req : req.url;
        if (firstPut) {
          firstPut = false;
          delayedPutStarted();
          await new Promise<void>((resolve) => { releaseDelayedPut = resolve; });
        }
        edgeStore.set(key, res.clone());
      }),
      delete: vi.fn(async (req: Request | string) => edgeStore.delete(typeof req === "string" ? req : req.url)),
    };

    let version = 1;
    const inner = stubGateway({
      listCourses: vi.fn(async () => [{ ...SAMPLE_COURSE, shortname: `CS${version}` }]),
      getFile: vi.fn(async (): Promise<MoodleFile> => ({
        name: version === 1 ? "draft.pdf" : "after-partial-submit.pdf",
        mimeType: "application/pdf",
        bytes: 4,
        uri: `${MOODLE_ORIGIN}/pluginfile.php/77/file.pdf`,
        blob: "djE=",
      })),
      submitAssignment: vi.fn(async () => {
        // Simulates Moodle saving a draft and then rejecting final submission for missing statement acceptance.
        version = 2;
        throw new Error("The draft was saved. Moodle requires you to accept this statement.");
      }),
    });

    let persistedEpoch = 0;
    const background: Promise<unknown>[] = [];
    const gw1 = createCachedGateway(inner, {
      now: () => 1_000,
      fileCacheScope: "scope",
      cacheEpoch: () => persistedEpoch,
      onInvalidate: () => { persistedEpoch += 1; },
      edgeCache,
      waitUntil: (p) => { background.push(p); },
    });

    // Warm courses + start a getFile whose edgeCache.put is delayed.
    expect((await gw1.listCourses())[0]?.shortname).toBe("CS1");
    expect((await gw1.getFile({ source: 77 })).name).toBe("draft.pdf");
    await onDelayedPutStarted;

    // Real submit throws after saving draft — MUST still invalidate memory caches, bump durable epoch,
    // and clean up the delayed edgeCache.put once it settles!
    const failingSubmit = gw1.submitAssignment!({ activityId: 1, files: ["report.pdf"], final: true });
    // Release the delayed put while submit invalidation is waiting/running.
    await new Promise((r) => setTimeout(r, 5));
    releaseDelayedPut();
    await expect(failingSubmit).rejects.toThrow("The draft was saved");
    await Promise.all(background.splice(0));

    expect(persistedEpoch).toBe(1);
    expect(edgeStore.size).toBe(0);
    // Warm courses cache was invalidated despite submit throwing.
    expect((await gw1.listCourses())[0]?.shortname).toBe("CS2");

    // A brand-new recreated gateway instance also never reads stale pre-submit edge files.
    const gw2 = createCachedGateway(inner, {
      now: () => 1_000,
      fileCacheScope: "scope",
      cacheEpoch: persistedEpoch,
      edgeCache,
    });
    expect((await gw2.getFile({ source: 77 })).name).toBe("after-partial-submit.pdf");
  });
});

class MapStorage implements DurableObjectStorageLike {
  private readonly values = new Map<string, unknown>();
  private tail = Promise.resolve();
  async get<T>(k: string) { return this.values.get(k) as T | undefined; }
  async put<T>(k: string, v: T) { this.values.set(k, structuredClone(v)); }
  async setAlarm() {}
  async deleteAlarm() {}
  async transaction<T>(cb: (tx: DurableObjectStorageLike) => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await prev;
    try { return await cb(this); } finally { release(); }
  }
}
