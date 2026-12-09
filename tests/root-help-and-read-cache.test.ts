import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { runCli as runCommanderCli } from "../src/cli.js";
import { runCli as runEntryCli } from "../src/cli-entry.js";
import { loadConfig } from "../src/config.js";
import { activitySchema } from "../src/intent-contract.js";
import { MacOSKeychainV2CredentialBackend, type CredentialCommandRunner } from "../src/mcp/credentials/node-store.js";
import { createFileReadCache } from "../src/read-cache.js";
import { renderRootHelp } from "../src/root-help.js";

function buffer(isTTY: boolean, columns?: number) {
  let out = "";
  return {
    isTTY,
    ...(columns !== undefined ? { columns } : {}),
    write(chunk: string) { out += chunk; return true; },
    text() { return out; },
  };
}

describe("Fast-path root --help parity", () => {
  it("matches Commander plain non-TTY output byte-for-byte", async () => {
    const expected = buffer(false);
    const prevForce = process.env.FORCE_COLOR;
    const prevNo = process.env.NO_COLOR;
    try {
      delete process.env.FORCE_COLOR;
      process.env.NO_COLOR = "1";
      await runCommanderCli(["node", "moodle", "--help"], { stdout: expected, stderr: buffer(false) });
    } finally {
      if (prevForce === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = prevForce;
      if (prevNo === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNo;
    }

    expect(renderRootHelp(false, false, 80)).toBe(expected.text());

    const fastOut = buffer(false);
    await expect(runEntryCli(["node", "moodle", "--help"], { stdout: fastOut, stderr: buffer(false), env: { NO_COLOR: "1" } })).resolves.toBe(0);
    expect(fastOut.text()).toBe(expected.text());
  });

  it("matches Commander colored TTY output byte-for-byte at 80 and 120 columns", async () => {
    for (const columns of [80, 120]) {
      const expected = buffer(true, columns);
      const prevForce = process.env.FORCE_COLOR;
      const prevNo = process.env.NO_COLOR;
      try {
        delete process.env.NO_COLOR;
        process.env.FORCE_COLOR = "1";
        await runCommanderCli(["node", "moodle", "--help"], { stdout: expected, stderr: buffer(false) });
      } finally {
        if (prevForce === undefined) delete process.env.FORCE_COLOR;
        else process.env.FORCE_COLOR = prevForce;
        if (prevNo === undefined) delete process.env.NO_COLOR;
        else process.env.NO_COLOR = prevNo;
      }

      const fastOut = buffer(true, columns);
      await expect(runEntryCli(["node", "moodle", "--help"], { stdout: fastOut, stderr: buffer(false), env: { FORCE_COLOR: "1" } })).resolves.toBe(0);
      expect(fastOut.text()).toBe(expected.text());
    }
  });
});

describe("Zero-DB flat-file read cache", () => {
  it("persists 0o600 JSON entries across instances, enforces TTL, and clears on invalidation", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "moodle-read-cache-"));
    try {
      let now = 10_000;
      const c1 = createFileReadCache({
        origin: "https://lms.example.edu",
        homeDir,
        now: () => now,
      });
      c1.set("courses", "all", [{ id: 1, shortname: "CS101" }]);
      await c1.flush();

      const cacheDir = join(homeDir, ".cache", "moodle-cli", "http-cache");
      const files = readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
      expect(files).toHaveLength(1);
      if (process.platform !== "win32") {
        expect(statSync(join(cacheDir, files[0]!)).mode & 0o777).toBe(0o600);
      }

      // Cold second process reads from flat JSON file.
      const c2 = createFileReadCache({
        origin: "https://lms.example.edu",
        homeDir,
        now: () => now,
      });
      expect(await c2.get<Array<{ id: number }>>("courses", "all", 60_000)).toEqual([{ id: 1, shortname: "CS101" }]);
      expect(c2.hits).toBe(1);

      // Expired TTL returns undefined and deletes the expired file on miss.
      now += 61_000;
      expect(await c2.get("courses", "all", 60_000)).toBeUndefined();
      await c2.flush();
      expect(readdirSync(cacheDir).filter((f) => f.endsWith(".json"))).toHaveLength(0);

      // Enforces maxFiles GC cap.
      const c3 = createFileReadCache({
        origin: "https://lms.example.edu",
        homeDir,
        now: () => now,
        maxFiles: 3,
      });
      for (let i = 0; i < 6; i += 1) {
        await c3.set("grades", String(i), { id: i });
      }
      await c3.flush();
      // Force prune pass on a new cache instance (seq === 1).
      const c4 = createFileReadCache({
        origin: "https://lms.example.edu",
        homeDir,
        now: () => now,
        maxFiles: 3,
      });
      await c4.set("grades", "latest", { id: 99 });
      await c4.flush();
      expect(readdirSync(cacheDir).filter((f) => f.endsWith(".json")).length).toBeLessThanOrEqual(3);

      // Invalidation removes cached files cleanly (even without awaiting invalidate directly).
      void c4.invalidate?.();
      await c4.flush();
      expect(() => readdirSync(cacheDir)).toThrow();
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("activates flat-file read cache in runCli and lets --fresh refresh stale cache files", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "moodle-cli-read-cache-"));
    const origin = "https://lms.example.edu";
    try {
      let version = 1;
      let coursesCalls = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/lib/ajax/service.php")) {
          const body = init?.body ? JSON.parse(String(init.body)) as Array<{ methodname: string }> : [];
          return Response.json(body.map((item) => {
            if (item.methodname === "core_webservice_get_site_info") {
              return { error: false, data: { userid: 42, username: "ada", fullname: "Ada", sitename: "LMS", siteurl: origin, timezone: "UTC" } };
            }
            if (item.methodname === "core_enrol_get_users_courses") {
              coursesCalls += 1;
              return { error: false, data: [{ id: 10, shortname: `CS${version}`, fullname: `Course v${version}`, category: 1, visible: true, startdate: 0 }] };
            }
            return { error: false, data: [] };
          }));
        }
        return new Response(
          `<html><body data-userid="42"><script>M.cfg = {"sesskey":"sk","wwwroot":"${origin}"};</script><div data-userid="42">Ada</div></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      });

      const runCourses = async (extra: string[] = []) => {
        const out = buffer(false);
        const err = buffer(false);
        const code = await runCommanderCli(["node", "moodle", "courses", "--json", ...extra], {
          stdout: out,
          stderr: err,
          homeDir,
          env: { MOODLE_BASE_URL: origin, MOODLE_SESSION: "fixture", MOODLE_NO_UPDATE_CHECK: "1" },
          fetchImpl,
        });
        expect(code, err.text()).toBe(0);
        return JSON.parse(out.text()) as { units: Array<{ code: string }> };
      };

      // 1. Cold run populates flat-file read cache on disk.
      expect((await runCourses()).units[0]?.code).toBe("CS1");
      expect(coursesCalls).toBe(1);

      // 2. Warm run serves courses from flat-file read cache with 0 courses API calls.
      coursesCalls = 0;
      version = 2;
      expect((await runCourses()).units[0]?.code).toBe("CS1");
      expect(coursesCalls).toBe(0);

      // 3. --fresh bypasses cache reads AND writes refreshed v2 data back to disk.
      expect((await runCourses(["--fresh"])).units[0]?.code).toBe("CS2");
      expect(coursesCalls).toBe(1);

      // 4. Subsequent normal run serves refreshed CS2 from disk with 0 courses API calls.
      coursesCalls = 0;
      version = 3;
      expect((await runCourses()).units[0]?.code).toBe("CS2");
      expect(coursesCalls).toBe(0);
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe("PR #92 hardening regressions", () => {
  it("supports 'in', Object.keys, spread, and parse on lazy activitySchema Proxy", () => {
    expect("_zod" in activitySchema).toBe(true);
    expect(Object.keys(activitySchema).length).toBeGreaterThan(0);
    expect(() => ({ ...activitySchema })).not.toThrow();
    expect(activitySchema.parse({ id: 7, name: "Lab 1" })).toMatchObject({ id: 7, name: "Lab 1" });
  });

  it("uses insert-only v1->v2 migration, preserves concurrent newer v2 winners, and propagates legacy delete errors", async () => {
    const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
    const creds = {
      mcpAccessToken: "a",
      sessionSyncToken: "s",
      sessionEncryptionKey: "e",
    };
    const newerCreds = {
      mcpAccessToken: "new-a",
      sessionSyncToken: "new-s",
      sessionEncryptionKey: "new-e",
    };
    let storedV2: string | null = null;
    let failLegacyDelete = false;
    const runner: CredentialCommandRunner = {
      run: async (cmd, args, input) => {
        calls.push({ cmd, args, input });
        if (cmd === "/usr/bin/security" && args[0] === "find-generic-password") {
          if (!storedV2) {
            throw Object.assign(new Error("not found"), { code: 44 });
          }
          return { stdout: `${storedV2}\n` };
        }
        if (cmd === "/usr/bin/security" && args[0] === "-i" && input) {
          const isUpdate = input.includes(" -U ");
          const match = /-w\s+(\S+)/u.exec(input);
          if (!isUpdate && storedV2) {
            throw Object.assign(new Error("duplicate item"), { code: 45 });
          }
          storedV2 = match?.[1] ?? null;
          return { stdout: "" };
        }
        if (cmd === "osascript" && input?.includes('"operation":"read"')) {
          return { stdout: `${JSON.stringify(creds)}\n` };
        }
        if (cmd === "osascript" && input?.includes('"operation":"delete"') && failLegacyDelete) {
          throw Object.assign(new Error("keychain locked"), { code: 1 });
        }
        return { stdout: "" };
      },
    };

    const backend = new MacOSKeychainV2CredentialBackend(runner);
    const migrated = await backend.read("prof-1");
    expect(migrated).toEqual(creds);
    // Migration used insert-only (no -U), verified v2 matched, and cleaned up legacy v1.
    const migrationWrite = calls.find((c) => c.cmd === "/usr/bin/security" && c.args[0] === "-i");
    expect(migrationWrite?.input).toContain("add-generic-password -s ");
    expect(migrationWrite?.input).not.toContain(" -U ");
    expect(calls.some((c) => c.cmd === "osascript" && c.input?.includes('"operation":"delete"'))).toBe(true);

    // Concurrent race: v2 misses first, another writer stores newerCreds before insert runs.
    calls.length = 0;
    storedV2 = null;
    let findCalls = 0;
    const racingRunner: CredentialCommandRunner = {
      run: async (cmd, args, input) => {
        calls.push({ cmd, args, input });
        if (cmd === "/usr/bin/security" && args[0] === "find-generic-password") {
          findCalls += 1;
          if (findCalls === 1) throw Object.assign(new Error("not found"), { code: 44 });
          return { stdout: `b64:${Buffer.from(JSON.stringify(newerCreds), "utf8").toString("base64url")}\n` };
        }
        if (cmd === "/usr/bin/security" && args[0] === "-i") {
          expect(input).not.toContain(" -U ");
          throw Object.assign(new Error("duplicate item"), { code: 45 });
        }
        if (cmd === "osascript" && input?.includes('"operation":"read"')) {
          return { stdout: `${JSON.stringify(creds)}\n` };
        }
        return { stdout: "" };
      },
    };
    const winner = await new MacOSKeychainV2CredentialBackend(racingRunner).read("prof-race");
    expect(winner).toEqual(newerCreds);
    // Must not delete legacy v1 when the stored v2 entry differs from the migrated value.
    expect(calls.some((c) => c.cmd === "osascript" && c.input?.includes('"operation":"delete"'))).toBe(false);

    // Explicit write() still uses -U to overwrite v2.
    calls.length = 0;
    await backend.write("prof-1", newerCreds);
    expect(calls.find((c) => c.cmd === "/usr/bin/security" && c.args[0] === "-i")?.input).toContain(" -U ");

    // Delete removes legacy v1 FIRST: when v1 deletion fails, v2 is NOT deleted so stale v1 cannot resurrect.
    calls.length = 0;
    failLegacyDelete = true;
    await expect(backend.delete("prof-1")).rejects.toThrow("keychain locked");
    expect(calls.some((c) => c.cmd === "/usr/bin/security" && c.args[0] === "delete-generic-password")).toBe(false);
    expect(await backend.read("prof-1")).toEqual(newerCreds);

    // Once v1 delete succeeds, v2 is deleted right after.
    calls.length = 0;
    failLegacyDelete = false;
    await backend.delete("prof-1");
    expect(calls.map((c) => c.cmd)).toEqual(["osascript", "/usr/bin/security"]);
    expect(calls[1]?.args[0]).toBe("delete-generic-password");
  });

  it("falls back to full yaml parser on edge-case YAML constructs, rejects duplicate keys and prototype keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-cfg-yaml-"));
    try {
      const cfgDir = join(dir, ".config", "moodle-cli");
      mkdirSync(cfgDir, { recursive: true });
      const cfgPath = join(cfgDir, "config.yaml");

      // YAML 1.2 typed literals (True, 0x10, 1e3) and comment-only files delegate cleanly to yaml.
      writeFileSync(cfgPath, "base_url: https://lms.example.edu\nflag: True\nhex: 0x10\nsci: 1e3\n");
      const loaded = await loadConfig({ homeDir: dir, cwd: dir, env: {} });
      expect(loaded.baseUrl).toBe("https://lms.example.edu");
      expect(loaded.flag).toBe(true);
      expect(loaded.hex).toBe(16);
      expect(loaded.sci).toBe(1000);

      // Duplicate keys (including numeric/reserved YAML 1.2 keys) must bail to yaml and throw DUPLICATE_KEY.
      writeFileSync(cfgPath, "base_url: https://first.example.edu\nbase_url: https://second.example.edu\n");
      await expect(loadConfig({ homeDir: dir, cwd: dir, env: {} })).rejects.toThrow(/unique|duplicate/iu);

      writeFileSync(cfgPath, "base_url: https://lms.example.edu\n42: one\n0042: two\n");
      await expect(loadConfig({ homeDir: dir, cwd: dir, env: {} })).rejects.toThrow(/unique|duplicate/iu);

      writeFileSync(cfgPath, "base_url: https://lms.example.edu\ntrue: one\nTrue: two\n");
      await expect(loadConfig({ homeDir: dir, cwd: dir, env: {} })).rejects.toThrow(/unique|duplicate/iu);

      // Empty/comment-only file falls back to yaml and surfaces missing base_url cleanly.
      writeFileSync(cfgPath, "# just a comment\n");
      await expect(loadConfig({ homeDir: dir, cwd: dir, env: {}, stdin: { isTTY: false } })).rejects.toThrow(/No base_url configured/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still invalidates disk read cache on mutations when --no-cache or MOODLE_NO_CACHE=1 is set", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "moodle-nocache-invalidate-"));
    const origin = "https://lms.example.edu";
    try {
      const cacheDir = join(homeDir, ".cache", "moodle-cli", "http-cache");
      const seed = createFileReadCache({ origin, homeDir });
      await seed.set("courses", "42:all", [{ id: 10, shortname: "STALE" }]);
      await seed.flush();
      expect(readdirSync(cacheDir).filter((f) => f.endsWith(".json"))).toHaveLength(1);

      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/lib/ajax/service.php")) {
          const body = init?.body ? JSON.parse(String(init.body)) as Array<{ methodname: string }> : [];
          return Response.json(body.map((item) => {
            if (item.methodname === "core_completion_update_activity_completion_status_manually") {
              return { error: false, data: { status: true } };
            }
            return { error: false, data: [] };
          }));
        }
        return new Response(
          `<html><body data-userid="42"><script>M.cfg = {"sesskey":"sk","wwwroot":"${origin}"};</script></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      });

      const out = buffer(false);
      const err = buffer(false);
      const code = await runCommanderCli(["node", "moodle", "complete", "5", "--yes", "--no-cache", "--json"], {
        stdout: out,
        stderr: err,
        homeDir,
        env: { MOODLE_BASE_URL: origin, MOODLE_SESSION: "fixture", MOODLE_NO_UPDATE_CHECK: "1" },
        fetchImpl,
      });
      expect(code, err.text()).toBe(0);
      // Stale disk read cache was invalidated even though --no-cache disabled cache reads/writes.
      expect(() => readdirSync(cacheDir)).toThrow();
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("bypasses warm session.json coursesCache when MOODLE_NO_CACHE=1 is set", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "moodle-env-nocache-"));
    const origin = "https://lms.example.edu";
    try {
      let version = 1;
      let coursesCalls = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/lib/ajax/service.php")) {
          const body = init?.body ? JSON.parse(String(init.body)) as Array<{ methodname: string }> : [];
          return Response.json(body.map((item) => {
            if (item.methodname === "core_webservice_get_site_info") {
              return { error: false, data: { userid: 42, username: "ada", fullname: "Ada", sitename: "LMS", siteurl: origin, timezone: "UTC" } };
            }
            if (item.methodname === "core_enrol_get_users_courses") {
              coursesCalls += 1;
              return { error: false, data: [{ id: 10, shortname: `CS${version}`, fullname: `Course v${version}`, category: 1, visible: true, startdate: 0 }] };
            }
            return { error: false, data: [] };
          }));
        }
        return new Response(
          `<html><body data-userid="42"><script>M.cfg = {"sesskey":"sk","wwwroot":"${origin}"};</script><div data-userid="42">Ada</div></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      });

      const run = async (extraEnv: Record<string, string> = {}) => {
        const out = buffer(false);
        const err = buffer(false);
        const code = await runCommanderCli(["node", "moodle", "courses", "--json"], {
          stdout: out,
          stderr: err,
          homeDir,
          env: { MOODLE_BASE_URL: origin, MOODLE_SESSION: "fixture", MOODLE_NO_UPDATE_CHECK: "1", ...extraEnv },
          fetchImpl,
        });
        expect(code, err.text()).toBe(0);
        return JSON.parse(out.text()) as { units: Array<{ code: string }> };
      };

      // Warm session.json coursesCache + http-cache with CS1.
      expect((await run()).units[0]?.code).toBe("CS1");
      expect(coursesCalls).toBe(1);

      // With MOODLE_NO_CACHE=1, must bypass session.json coursesCache too and hit upstream live.
      coursesCalls = 0;
      version = 2;
      expect((await run({ MOODLE_NO_CACHE: "1" })).units[0]?.code).toBe("CS2");
      expect(coursesCalls).toBe(1);
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("never repopulates memory cache from an in-flight disk read that raced with invalidation", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "moodle-read-cache-race-"));
    const origin = "https://lms.example.edu";
    try {
      const seed = createFileReadCache({ origin, homeDir, now: () => 10_000 });
      await seed.set("courses", "42:all", [{ id: 10, shortname: "STALE" }]);
      await seed.flush();

      let readCaptured!: () => void;
      const onReadCaptured = new Promise<void>((resolve) => { readCaptured = resolve; });
      let releaseRead!: () => void;
      let firstRead = true;

      const cache = createFileReadCache({
        origin,
        homeDir,
        now: () => 10_000,
        readFile: async (filePath, encoding) => {
          const content = readFileSync(filePath, encoding);
          if (firstRead) {
            firstRead = false;
            readCaptured();
            await new Promise<void>((resolve) => { releaseRead = resolve; });
          }
          return content;
        },
      });

      // Start an async disk read that captures stale bytes before invalidation.
      const staleReadPromise = cache.get<Array<{ shortname: string }>>("courses", "42:all", 60_000);
      await onReadCaptured;

      // Invalidate (e.g. during same-user reauthentication) while the stale disk read is paused.
      await cache.invalidate!();

      // Release the paused disk read: it MUST return undefined and MUST NOT repopulate memory cache.
      releaseRead();
      expect(await staleReadPromise).toBeUndefined();
      expect(cache.hits).toBe(0);

      // Subsequent read MUST miss cleanly instead of returning stale bytes from memory.
      expect(await cache.get("courses", "42:all", 60_000)).toBeUndefined();
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
