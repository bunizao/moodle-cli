import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createSemaphore } from "../src/concurrency.js";
import { downloadMoodleFiles } from "../src/download.js";
import { readCalendar } from "../src/moodle-calendar-core.js";
import { createMoodleClientCore, type MoodleClientSessionSnapshot, type ReadCache } from "../src/moodle-client-core.js";
import {
  parseCourseGradesHtml,
  parseCourseGradesUrl,
  parseCourseIdFromPageHtml,
  parseCourseSectionNumbers,
  parseForumViewCmidFromDiscussionHtml,
  parseMainHtml,
  sliceMainRegion,
} from "../src/scraper.js";

const ORIGIN = "https://lms.example.edu";

function padChrome(body: string, extraHead = "", bodyClass = "format-topics", headerTag = "div"): string {
  const filler = Array.from({ length: 120 }, (_, i) => `<div class="drawer-item-${i}">Navigation chrome item ${i}</div>`).join("\n");
  return `<!doctype html><html><head><title>Course Page | LMS</title>${extraHead}</head><body class="${bodyClass}">
<nav class="navbar">${filler}</nav>
<${headerTag} id="page-header"><h1>Algorithms</h1></${headerTag}>
<div class="secondary-navigation"><a href="${ORIGIN}/mod/forum/view.php?id=555">Forum</a><a href="${ORIGIN}/grade/report/custom/index.php?id=42">Grades</a></div>
${body}
<footer id="page-footer">Footer</footer></body></html>`;
}

describe("PR #91 scraper, core, concurrency, and download regressions", () => {
  it("handles quoted '>' attributes, <textarea> raw HTML, <div id=page-header>, .secondary-navigation, and body course id", () => {
    const html = padChrome(
      `<section id="region-main" data-expr="a > b" title="1 > 0"><div role="main"><textarea name="draft"></div></section><div>ignored</textarea><p class="after">Keep me</p></div></section>`,
      "",
      "course-777 path-mod-assign",
      "div",
    );
    const sliced = sliceMainRegion(html);
    expect(sliced.length).toBeLessThan(html.length);
    expect(sliced).toContain("Keep me");
    const root = parseMainHtml(html);
    expect(root.querySelector("h1")?.textContent.trim()).toBe("Algorithms");
    expect(parseForumViewCmidFromDiscussionHtml(root)).toBe(555);
    expect(parseCourseGradesUrl(root, ORIGIN)).toBe(`${ORIGIN}/grade/report/custom/index.php?id=42`);
    expect(parseCourseIdFromPageHtml(root)).toBe(777);
  });

  it("extracts courseId from M.cfg when neither course links nor body class are present", () => {
    const html = padChrome(
      `<section id="region-main"><div role="main"><p>Quiz body</p></div></section>`,
      `<script>M.cfg = {"wwwroot":"${ORIGIN}","courseId":888};</script>`,
      "path-mod-quiz",
      "header",
    );
    expect(parseCourseIdFromPageHtml(parseMainHtml(html))).toBe(888);
  });

  it("matches courseitem, categoryitem, and toggle-category on the <th> itemCell itself", () => {
    const html = `<table class="user-grade"><tbody>
      <tr><th class="column-itemname toggle-category"><span class="rowtitle">Hidden Toggle</span></th><td class="column-grade">0</td></tr>
      <tr><th class="column-itemname categoryitem"><span class="rowtitle">Labs</span></th><td class="column-grade">45</td></tr>
      <tr><th class="column-itemname courseitem"><span class="rowtitle">Course total</span></th><td class="column-grade">91.00</td><td class="column-range">0-100</td><td class="column-percentage">91.00 %</td></tr>
    </tbody></table>`;
    const grades = parseCourseGradesHtml(html, 42, ORIGIN);
    expect(grades.total_grade).toBe("91.00");
    expect(grades.total_percentage).toBe("91.00 %");
    expect(grades.items).toHaveLength(1);
    expect(grades.items[0]).toMatchObject({ name: "Labs", item_type: "category", grade: "45" });
  });

  it("clears resolvedCourses during reauthenticate so previous user courses are never written to session cache", async () => {
    const snapshots: MoodleClientSessionSnapshot[] = [];
    const client = createMoodleClientCore(ORIGIN, {
      cookie: { name: "MoodleSession", value: "user-1-cookie" },
      sesskey: "sk-1",
      userid: 1,
      coursesCache: {
        at: Date.now(),
        courses: [{ id: 10, shortname: "USER1", fullname: "User 1 Private Course", category: 1, visible: true, startdate: 0 }],
      },
      writeSessionCache: async (snap) => { snapshots.push(snap); },
      onLoginRequired: async () => ({
        cookie: { name: "MoodleSession", value: "user-2-cookie" },
        pageContext: {
          sesskey: "sk-2",
          user_info: { userid: 2, username: "bob", fullname: "Bob", sitename: "LMS", siteurl: ORIGIN },
        },
      }),
      fetchImpl: vi.fn<typeof fetch>(async (_input, init) => {
        const cookie = new Headers(init?.headers).get("cookie");
        if (cookie === "MoodleSession=user-1-cookie") {
          return Response.json([{ error: true, exception: { errorcode: "servicerequireslogin", message: "Expired" } }]);
        }
        return Response.json([{ error: false, data: { userid: 2, username: "bob", fullname: "Bob", sitename: "LMS", siteurl: ORIGIN, sesskey: "sk-2" } }]);
      }),
    });

    const info = await client.getSiteInfo();
    expect(info.userid).toBe(2);
    expect(snapshots.length).toBeGreaterThan(0);
    for (const snap of snapshots) {
      if (snap.userid === 2) {
        expect(snap.coursesCache).toBeUndefined();
      }
    }
  });

  it("falls back to course-linked grades URL when direct user grade report returns HTTP 403", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/grade/report/user/index.php") {
        return new Response("Forbidden", { status: 403 });
      }
      if (url.pathname === "/course/view.php") {
        return new Response(`<div class="secondary-navigation"><a href="${ORIGIN}/grade/report/custom/index.php?id=42">Grades</a></div>`, { headers: { "content-type": "text/html" } });
      }
      if (url.pathname === "/grade/report/custom/index.php") {
        return new Response(`<h1>CS42</h1><table class="user-grade"><tbody><tr><th class="column-itemname courseitem"><span class="rowtitle">Course total</span></th><td class="column-grade">88.00</td></tr></tbody></table>`, { headers: { "content-type": "text/html" } });
      }
      return new Response("", { status: 404 });
    });

    const client = createMoodleClientCore(ORIGIN, {
      cookie: { name: "MoodleSession", value: "tok" },
      sesskey: "sk",
      userid: 42,
      fetchImpl,
    });
    const grades = await client.getCourseGrades(42);
    expect(grades.total_grade).toBe("88.00");
  });

  it("does not poison groupResolved or :g disk cache when resolveGroup fails to fetch HTML", async () => {
    const writes: Array<{ kind: string; key: string }> = [];
    const readCache: ReadCache = {
      get: async () => undefined,
      set: async (kind, key) => { writes.push({ kind, key }); },
    };
    let pageAttempt = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/lib/ajax/service.php")) {
        return Response.json([{
          error: false,
          data: { posts: [{ id: 1, subject: "Topic", message: "Hi", timecreated: 1700000000, author: { fullname: "Ada" } }] },
        }]);
      }
      pageAttempt += 1;
      if (pageAttempt === 1) return new Response("Server Error", { status: 500 });
      return new Response(`<a href="${ORIGIN}/mod/forum/view.php?id=321">Forum</a><form id="mformforum"><input name="groupid" value="7"/></form><select name="group"><option value="7">Group A</option></select>`, { headers: { "content-type": "text/html" } });
    });

    const client = createMoodleClientCore(ORIGIN, {
      cookie: { name: "MoodleSession", value: "tok" },
      sesskey: "sk",
      userid: 42,
      fetchImpl,
      readCache,
    });

    const first = await client.getForumDiscussion(99, { group: true });
    expect(first.group_id).toBe(0);
    expect(writes.some((w) => w.kind === "forumDiscussion" && w.key.endsWith(":g"))).toBe(false);

    // A follow-up group read retries resolveGroup and succeeds.
    const second = await client.getForumDiscussion(99, { group: true });
    expect(second.group_id).toBe(7);
    expect(second.forum_id).toBe(321);
  });

  it("enforces strict total concurrency cap with createSemaphore", async () => {
    const sem = createSemaphore(3);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        sem.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 10));
          active -= 1;
        }),
      ),
    );
    expect(peak).toBe(3);
  });

  it("re-downloads instead of falsely skipping when Content-Disposition causes a batch filename collision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-dl-collision-"));
    try {
      writeFileSync(join(dir, "slides.pdf"), "existing-file-bytes");
      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({
          id: 50,
          type: "folder",
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=50`,
          file_entries: [
            { name: "week1.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/a` },
            { name: "week2.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/b` },
          ],
        }),
        getFolder: async () => ({
          id: 50,
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=50`,
          file_entries: [
            { name: "week1.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/a` },
            { name: "week2.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/b` },
          ],
        }),
        requestAbsolute: async (url: string) => {
          const body = url.endsWith("/a") ? "existing-file-bytes" : "second-distinct-slides";
          return new Response(body, {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="slides.pdf"',
            },
          });
        },
      } as never;

      const result = await downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=50`,
        directory: dir,
      });

      expect(result.skipped).toEqual([
        expect.objectContaining({ name: "slides.pdf", reason: "exists" }),
      ]);
      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.filename).toBe("slides (2).pdf");
      expect(readFileSync(join(dir, "slides (2).pdf"), "utf8")).toBe("second-distinct-slides");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never caches Account A's in-flight course or forum reads under Account B after parallel reauthentication", async () => {
    const cacheWrites: Array<{ kind: string; key: string; value: unknown }> = [];
    const snapshots: MoodleClientSessionSnapshot[] = [];
    const readCache: ReadCache = {
      get: async () => undefined,
      set: async (kind, key, value) => { cacheWrites.push({ kind, key, value }); },
      invalidate: async () => {},
    };

    let releaseAccountACourses!: (res: Response) => void;
    let releaseAccountAForum!: (res: Response) => void;
    let coursesStarted!: () => void;
    let forumStarted!: () => void;
    const bothStarted = Promise.all([
      new Promise<void>((r) => { coursesStarted = r; }),
      new Promise<void>((r) => { forumStarted = r; }),
    ]);

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const cookie = new Headers(init?.headers).get("cookie") ?? "";
      const info = url.searchParams.get("info") ?? "";
      if (cookie === "MoodleSession=account-a") {
        if (info.includes("core_enrol_get_users_courses")) {
          coursesStarted();
          return new Promise<Response>((resolve) => { releaseAccountACourses = resolve; });
        }
        if (info.includes("mod_forum_get_discussion_posts")) {
          forumStarted();
          return new Promise<Response>((resolve) => { releaseAccountAForum = resolve; });
        }
        if (info.includes("core_webservice_get_site_info")) {
          return Response.json([{ error: true, exception: { errorcode: "servicerequireslogin", message: "Expired" } }]);
        }
      }
      if (info.includes("core_webservice_get_site_info")) {
        return Response.json([{ error: false, data: { userid: 2, username: "bob", fullname: "Bob", sitename: "LMS", siteurl: ORIGIN, sesskey: "sk-b" } }]);
      }
      if (info.includes("core_enrol_get_users_courses")) {
        return Response.json([{ error: false, data: [{ id: 20, shortname: "BOB20", fullname: "Bob Course", category: 1, visible: true, startdate: 0 }] }]);
      }
      return Response.json([{ error: false, data: {} }]);
    });

    const client = createMoodleClientCore(ORIGIN, {
      cookie: { name: "MoodleSession", value: "account-a" },
      sesskey: "sk-a",
      userid: 1,
      readCache,
      writeSessionCache: async (snap) => { snapshots.push(snap); },
      onLoginRequired: async () => ({
        cookie: { name: "MoodleSession", value: "account-b" },
        pageContext: {
          sesskey: "sk-b",
          user_info: { userid: 2, username: "bob", fullname: "Bob", sitename: "LMS", siteurl: ORIGIN },
        },
      }),
      fetchImpl,
    });

    const coursesPromise = client.getCourses();
    const forumPromise = client.getForumDiscussion(77, { group: false, forumId: 5 });
    await bothStarted;

    // Trigger reauthentication to Account B while Account A's reads are still in flight.
    const info = await client.getSiteInfo();
    expect(info.userid).toBe(2);

    // Now resolve Account A's stale reads.
    releaseAccountACourses(Response.json([{ error: false, data: [{ id: 10, shortname: "ALICE10", fullname: "Alice Private", category: 1, visible: true, startdate: 0 }] }]));
    releaseAccountAForum(Response.json([{ error: false, data: { posts: [{ id: 1, subject: "Alice Secret", message: "Private", timecreated: 1700000000, author: { fullname: "Alice" } }] } }]));
    await Promise.all([coursesPromise, forumPromise]);

    // Account B's read cache and session snapshots must NEVER contain Account A's data.
    expect(cacheWrites.some((w) => w.key.startsWith("2:") && JSON.stringify(w.value).includes("Alice"))).toBe(false);
    expect(snapshots.some((s) => s.userid === 2 && JSON.stringify(s).includes("Alice"))).toBe(false);

    // Subsequent courses read fetches Account B's real courses rather than returning Account A's.
    const bobCourses = await client.getCourses();
    expect(bobCourses.map((c) => c.shortname)).toEqual(["BOB20"]);
  });

  it("ignores fake region-main markers inside scripts, comments, and quoted attributes", () => {
    const html = padChrome(
      `<section id="region-main"><div role="main"><span data-html="</div>">ok</span><p class="real-content">Real body</p></div></section>`,
      `<script>const fake = '<div id="region-main"><p>Fake script</p></div>';</script><!-- <div id="region-main"><p>Fake comment</p></div> -->`,
      `course-321" data-tmpl='<div id="region-main"><p>Fake attr</p></div>' data-x="1`,
    );
    const sliced = sliceMainRegion(html);
    expect(sliced.length).toBeLessThan(html.length);
    expect(sliced).toContain("Real body");
    expect(sliced).not.toContain("Fake script");
    expect(sliced).not.toContain("Fake comment");
    expect(sliced).not.toContain("Fake attr");
    expect(parseMainHtml(html).querySelector(".real-content")?.textContent).toBe("Real body");
  });

  it("handles UTC+14 calendar month boundaries in Moodle timezone and falls back when timezone is unavailable", async () => {
    vi.useFakeTimers();
    // 2026-09-02T12:00:00Z -> start = 2026-09-01T12:00:00Z; in UTC+14 (Pacific/Kiritimati) it is 2026-09-02 02:00 (September),
    // whereas `now - 2 days` UTC (2026-08-31T12:00:00Z) would wrongly pick August whose UTC+14 nextperiod is 2026-08-31T10:00:00Z!
    vi.setSystemTime(new Date("2026-09-02T12:00:00Z"));
    try {
      const seenMonths: Array<[number, number]> = [];
      const getPage = vi.fn(async () => '<div class="calendarwrapper" data-view="month" data-year="2026" data-month="9"></div>');
      const call = vi.fn(async (_fn: string, args: Record<string, unknown>) => {
        const y = Number(args.year);
        const m = Number(args.month);
        seenMonths.push([y, m]);
        const nextY = m === 12 ? y + 1 : y;
        const nextM = m === 12 ? 1 : m + 1;
        // Month boundary in UTC+14 (14h earlier than UTC midnight).
        const nextTs = Math.floor(Date.UTC(nextY, nextM - 1, 1) / 1000) - 14 * 3600;
        return { weeks: [], nextperiod: { year: nextY, mon: nextM, timestamp: nextTs } };
      });

      await readCalendar(call, getPage, ORIGIN, 7, undefined, { gregorian: true, timezone: "Pacific/Kiritimati" });
      expect(getPage).not.toHaveBeenCalled();
      expect(seenMonths).toEqual([[2026, 9]]);

      // Without a known timezone, falls back to the live calendar month page instead of guessing UTC.
      seenMonths.length = 0;
      await readCalendar(call, getPage, ORIGIN, 7, undefined, { gregorian: true, timezone: "99" });
      expect(getPage).toHaveBeenCalledTimes(1);
      expect(seenMonths).toEqual([[2026, 9]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("transfers semaphore permits directly without allowing a newcomer to exceed limit=1", async () => {
    const sem = createSemaphore(1);
    let active = 0;
    let peak = 0;
    let releaseFirst!: () => void;

    const p1 = sem.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      active -= 1;
    });
    const p2 = sem.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
    });

    // Release Task 1, then synchronously submit Task 3 in the very next microtask before Task 2 runs.
    releaseFirst();
    await p1;
    const p3 = sem.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
    });

    await Promise.all([p2, p3]);
    expect(peak).toBe(1);
  });

  it("cancels unconsumed response bodies and waits for sibling workers before temp cleanup on batch failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-dl-abort-"));
    try {
      let siblingCancelled = false;
      let siblingFinishedBeforeReturn = false;
      let failWorkerFinished = false;
      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({
          id: 51,
          type: "folder",
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=51`,
          file_entries: [
            { name: "slow.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/slow.pdf` },
            { name: "broken.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/broken.pdf` },
          ],
        }),
        getFolder: async () => ({
          id: 51,
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=51`,
          file_entries: [
            { name: "slow.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/slow.pdf` },
            { name: "broken.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/broken.pdf` },
          ],
        }),
        requestAbsolute: async (url: string, init?: RequestInit) => {
          if (url.endsWith("broken.pdf")) {
            await new Promise((r) => setTimeout(r, 15));
            failWorkerFinished = true;
            throw new Error("Upstream 500 error");
          }
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("chunk-1"));
            },
            async cancel() {
              siblingCancelled = true;
              await new Promise((r) => setTimeout(r, 25));
              siblingFinishedBeforeReturn = true;
            },
          });
          return new Response(stream, { headers: { "content-type": "application/pdf" } });
        },
      } as never;

      await expect(downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=51`,
        directory: dir,
      })).rejects.toThrow("Upstream 500 error");

      expect(failWorkerFinished).toBe(true);
      expect(siblingCancelled).toBe(true);
      expect(siblingFinishedBeforeReturn).toBe(true);
      // Zero orphaned .tmp files remain after cleanup.
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks same-user reads behind pending disk cache invalidation during reauth", async () => {
    let staleDisk: unknown = [{ id: 10, shortname: "STALE10", fullname: "Stale Course", category: 1, visible: true, startdate: 0 }];
    let releaseInvalidate!: () => void;
    let invalidateStarted!: () => void;
    const onInvalidateStarted = new Promise<void>((resolve) => { invalidateStarted = resolve; });

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const cookie = new Headers(init?.headers).get("cookie");
      const info = new URL(String(input)).searchParams.get("info");
      if (cookie === "MoodleSession=old") {
        return Response.json([{ error: true, exception: { errorcode: "servicerequireslogin", message: "Expired" } }]);
      }
      if (info === "core_enrol_get_users_courses") {
        return Response.json([{ error: false, data: [{ id: 10, shortname: "FRESH10", fullname: "Fresh Course", category: 1, visible: true, startdate: 0 }] }]);
      }
      return Response.json([{ error: false, data: { userid: 42, username: "ada", fullname: "Ada", sitename: "LMS", siteurl: ORIGIN, timezone: "UTC" } }]);
    });

    const client = createMoodleClientCore(ORIGIN, {
      cookie: { name: "MoodleSession", value: "old" },
      sesskey: "sk-old",
      userid: 42,
      fetchImpl,
      readCache: {
        get: async <T,>(kind: string) => (kind === "courses" ? staleDisk as T : undefined),
        set: async () => {},
        invalidate: async () => {
          invalidateStarted();
          await new Promise<void>((resolve) => { releaseInvalidate = resolve; });
          staleDisk = undefined;
        },
      },
      onLoginRequired: async () => ({
        cookie: { name: "MoodleSession", value: "new" },
        pageContext: {
          sesskey: "sk-new",
          user_info: { userid: 42, username: "ada", fullname: "Ada", sitename: "LMS", siteurl: ORIGIN, timezone: "UTC" },
        },
      }),
    });

    const reauthTrigger = client.getSiteInfo();
    await onInvalidateStarted;

    // Start getCourses() while reauth's async disk invalidation is still pending.
    const coursesPromise = client.getCourses();
    // Give getCourses() a turn to confirm it waits instead of reading staleDisk immediately.
    await new Promise((r) => setTimeout(r, 10));
    releaseInvalidate();

    const [info, courses] = await Promise.all([reauthTrigger, coursesPromise]);
    expect(info.userid).toBe(42);
    expect(courses.map((c) => c.shortname)).toEqual(["FRESH10"]);
  });

  it("handles custom prefix tags like <div-widget data-content='</div>'> and quoted <script> attributes in sliceMainRegion", () => {
    const html = padChrome(
      `<div id="region-main"><div-widget data-content="</div>">Widget</div-widget><div data-x="<script>">Kept text</div><script>window.dropMe()</script><p class="tail">After widget</p></div>`,
    );
    const sliced = sliceMainRegion(html);
    expect(sliced).toContain("Kept text");
    expect(sliced).toContain("After widget");
    expect(sliced).not.toContain("dropMe");
    const doc = parseMainHtml(html);
    expect(doc.querySelector(".tail")?.textContent).toBe("After widget");
    expect(doc.textContent).toContain("Kept text");
  });

  it("ignores commented-out and scripted calendarwrapper markup when timezone is 99", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-02T12:00:00Z"));
    try {
      const seenMonths: Array<[number, number]> = [];
      const getPage = vi.fn(async () => [
        '<!-- <div class="calendarwrapper" data-view="month" data-year="2020" data-month="1"></div> -->',
        '<script>const tpl = \'<div class="calendarwrapper" data-view="month" data-year="2021" data-month="2"></div>\';</script>',
        '<div data-tmpl=\'<div class="calendarwrapper" data-view="month" data-year="2022" data-month="3"></div>\'></div>',
        '<div class="calendarwrapper" data-view="month" data-year="2026" data-month="9"></div>',
      ].join("\n"));
      const call = vi.fn(async (_fn: string, args: Record<string, unknown>) => {
        const y = Number(args.year);
        const m = Number(args.month);
        seenMonths.push([y, m]);
        const nextY = m === 12 ? y + 1 : y;
        const nextM = m === 12 ? 1 : m + 1;
        const nextTs = Math.floor(Date.UTC(nextY, nextM - 1, 1) / 1000);
        return { weeks: [], nextperiod: { year: nextY, mon: nextM, timestamp: nextTs } };
      });

      await readCalendar(call, getPage, ORIGIN, 7, undefined, { gregorian: true, timezone: "99" });
      expect(getPage).toHaveBeenCalledTimes(1);
      expect(seenMonths).toEqual([[2026, 9]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores data-href and dotted data.href attributes, decodes numeric entities, and ignores Object.prototype entity names", () => {
    const html = [
      '<html><body>',
      '<button data-href="/course/view.php?id=17&amp;section=99">Other</button>',
      '<a data.href="/course/view.php?id=17" href="/course/view.php?id=42&amp;note=&constructor;&amp;section=3">Week 3</a>',
      '<a href="/course/view.php?id=42&#38;section=4">Week 4</a>',
      '<a href="/course/view.php?id=42&#x26;section=5">Week 5</a>',
      '<a href="/course/view.php?id=&toString;&amp;section=6">Bad Id</a>',
      '<!-- <a href="/course/view.php?id=18&amp;section=88">Commented</a> -->',
      '</body></html>',
    ].join("");
    expect(parseCourseIdFromPageHtml(html)).toBe(42);
    expect(parseCourseSectionNumbers(html, 42)).toEqual([3, 4, 5]);
    // Verify &constructor; on region-main attribute doesn't throw or hit Object.prototype.
    expect(sliceMainRegion('<div id="region-main" data-x="&constructor;&toString;"><p>Ok</p></div>')).toContain("Ok");
  });

  it("aborts stalled deferred collision stream inside drainCommits immediately when another batch worker fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-dl-collision-abort-"));
    try {
      // Pre-populate local slides.pdf so targets 1 and 2 stage as `pending_exists`,
      // then target 2 streams directly inside drainCommits without refetching while target 3 fails.
      writeFileSync(join(dir, "slides.pdf"), "EXISTING-SLIDES");

      let file2Calls = 0;
      let retryAborted = false;
      let retryStarted!: () => void;
      const onRetryStarted = new Promise<void>((resolve) => { retryStarted = resolve; });
      let failFile3!: (error: Error) => void;

      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({
          id: 53,
          type: "folder",
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=53`,
          file_entries: [
            { name: "a.bin", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/a.bin` },
            { name: "b.bin", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/b.bin` },
            { name: "c.bin", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/c.bin` },
          ],
        }),
        getFolder: async () => ({
          id: 53,
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=53`,
          file_entries: [
            { name: "a.bin", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/a.bin` },
            { name: "b.bin", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/b.bin` },
            { name: "c.bin", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/c.bin` },
          ],
        }),
        requestAbsolute: async (url: string, init?: RequestInit) => {
          if (url.endsWith("a.bin")) {
            return new Response("FILE-1", {
              headers: {
                "content-type": "application/pdf",
                "content-disposition": 'attachment; filename="slides.pdf"',
              },
            });
          }
          if (url.endsWith("b.bin")) {
            file2Calls += 1;
            // Deferred body streams inside drainCommits (highWaterMark: 0 ensures pull runs only when consumed).
            let pulled = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(ctrl) {
                pulled += 1;
                if (pulled === 1) {
                  retryStarted();
                  ctrl.enqueue(new TextEncoder().encode("STALLED-RETRY-CHUNK"));
                }
              },
              cancel() {
                retryAborted = true;
              },
            }, { highWaterMark: 0 });
            return new Response(stream, {
              headers: {
                "content-type": "application/pdf",
                "content-disposition": 'attachment; filename="slides.pdf"',
              },
            });
          }
          // File 3 waits until file 2's deferred stream starts inside drainCommits, then fails.
          return new Promise<Response>((_resolve, reject) => {
            failFile3 = reject;
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      } as never;

      // No outer AbortSignal passed: batchAbort MUST abort file 2's stalled deferred stream when file 3 fails.
      const pending = downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=53`,
        directory: dir,
      });

      await onRetryStarted;
      failFile3(new Error("file 3 failed"));

      await expect(pending).rejects.toThrow("file 3 failed");
      expect(file2Calls).toBe(1);
      expect(retryAborted).toBe(true);
      expect(readdirSync(dir)).toEqual(["slides.pdf"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("releases suffixed filename when an exists-retry drops a byte-identical duplicate (Repro A)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-dl-repro-a-"));
    try {
      // Pre-create slides.pdf (bytes A) and unrelated slides (3).pdf.
      writeFileSync(join(dir, "slides.pdf"), "BYTES-A");
      writeFileSync(join(dir, "slides (3).pdf"), "UNRELATED-3");

      const entries = [
        { name: "first.bin", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/first.bin` },
        { name: "second.bin", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/second.bin` },
        { name: "third.bin", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/third.bin` },
      ];
      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({
          id: 54,
          type: "folder",
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=54`,
          file_entries: entries,
        }),
        getFolder: async () => ({
          id: 54,
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=54`,
          file_entries: entries,
        }),
        requestAbsolute: async (url: string) => {
          const body = url.endsWith("third.bin") ? "BYTES-B" : "BYTES-A";
          return new Response(body, {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="slides.pdf"',
            },
          });
        },
      } as never;

      const result = await downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=54`,
        directory: dir,
      });

      // Second entry (duplicate A) must release "slides (2).pdf" so third entry (B) saves there instead of colliding with "slides (3).pdf".
      expect(result.files.map((f) => f.filename)).toEqual(["slides (2).pdf"]);
      expect(readFileSync(join(dir, "slides (2).pdf"), "utf8")).toBe("BYTES-B");
      expect(readFileSync(join(dir, "slides (3).pdf"), "utf8")).toBe("UNRELATED-3");
      expect(result.skipped.map((s) => s.name)).toEqual(["slides.pdf"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks existing suffixed destination before byte-dedup on staged duplicates (Repro B)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-dl-repro-b-"));
    try {
      // Pre-create slides.pdf (bytes A) and slides (2).pdf (bytes B).
      writeFileSync(join(dir, "slides.pdf"), "BYTES-A");
      writeFileSync(join(dir, "slides (2).pdf"), "BYTES-B");

      const entries = [
        { name: "slides.pdf", url: `${ORIGIN}/pluginfile.php/11/mod_folder/content/0/slides.pdf` },
        { name: "slides.pdf", url: `${ORIGIN}/pluginfile.php/12/mod_folder/content/0/slides.pdf` },
        { name: "slides.pdf", url: `${ORIGIN}/pluginfile.php/13/mod_folder/content/0/slides.pdf` },
      ];
      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({
          id: 55,
          type: "folder",
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=55`,
          file_entries: entries,
        }),
        getFolder: async () => ({
          id: 55,
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=55`,
          file_entries: entries,
        }),
        requestAbsolute: async (url: string) => {
          const body = url.includes("/13/") ? "BYTES-C" : "BYTES-A";
          return new Response(body, {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="slides.pdf"',
            },
          });
        },
      } as never;

      const result = await downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=55`,
        directory: dir,
      });

      // Entry 2 claims slides (2).pdf and skips as existing before byte-dedup, so entry 3 (C) saves to slides (3).pdf.
      expect(result.files.map((f) => f.filename)).toEqual(["slides (3).pdf"]);
      expect(readFileSync(join(dir, "slides (3).pdf"), "utf8")).toBe("BYTES-C");
      expect(readFileSync(join(dir, "slides (2).pdf"), "utf8")).toBe("BYTES-B");
      expect(result.skipped.map((s) => s.name)).toEqual(["slides.pdf", "slides (2).pdf"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defers speculative body-stream errors when the numbered destination already exists, and fails when it does not", async () => {
    const entries = [
      { name: "slides.pdf", url: `${ORIGIN}/pluginfile.php/21/mod_folder/content/0/slides.pdf` },
      { name: "slides.pdf", url: `${ORIGIN}/pluginfile.php/22/mod_folder/content/0/slides.pdf` },
      { name: "slides.pdf", url: `${ORIGIN}/pluginfile.php/23/mod_folder/content/0/slides.pdf` },
    ];
    const makeFailingStreamResponse = (url: string) => {
      const res = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("entry 2 stream exploded"));
          },
        }),
        {
          headers: {
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="slides.pdf"',
          },
        },
      );
      Object.defineProperty(res, "url", { value: url });
      return res;
    };

    // Case 1: slides.pdf and slides (2).pdf both already exist on disk -> entry 2's speculative stream error is ignored, entry 3 saves as slides (3).pdf.
    const dirExists = mkdtempSync(join(tmpdir(), "moodle-dl-stream-exists-"));
    try {
      writeFileSync(join(dirExists, "slides.pdf"), "EXISTING-1");
      writeFileSync(join(dirExists, "slides (2).pdf"), "EXISTING-2");

      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({ id: 56, type: "folder", name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=56`, file_entries: entries }),
        getFolder: async () => ({ id: 56, name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=56`, file_entries: entries }),
        requestAbsolute: async (url: string) => {
          if (url.includes("/22/")) return makeFailingStreamResponse(url);
          return new Response(url.includes("/23/") ? "BYTES-C" : "BYTES-A", {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="slides.pdf"',
            },
          });
        },
      } as never;

      const result = await downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=56`,
        directory: dirExists,
      });

      expect(result.skipped.map((s) => ({ name: s.name, reason: s.reason }))).toEqual([
        { name: "slides.pdf", reason: "exists" },
        { name: "slides (2).pdf", reason: "exists" },
      ]);
      expect(result.files.map((f) => f.filename)).toEqual(["slides (3).pdf"]);
      expect(readFileSync(join(dirExists, "slides (3).pdf"), "utf8")).toBe("BYTES-C");
      expect(readFileSync(join(dirExists, "slides (2).pdf"), "utf8")).toBe("EXISTING-2");
    } finally {
      rmSync(dirExists, { recursive: true, force: true });
    }

    // Case 2: slides (2).pdf does NOT exist -> entry 2's stream error aborts the batch and rejects with entry 2's error.
    const dirMissing = mkdtempSync(join(tmpdir(), "moodle-dl-stream-missing-"));
    try {
      writeFileSync(join(dirMissing, "slides.pdf"), "EXISTING-1");
      let entry3Aborted = false;

      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({ id: 57, type: "folder", name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=57`, file_entries: entries }),
        getFolder: async () => ({ id: 57, name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=57`, file_entries: entries }),
        requestAbsolute: async (url: string, init?: RequestInit) => {
          if (url.includes("/22/")) return makeFailingStreamResponse(url);
          if (url.includes("/23/")) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                entry3Aborted = true;
                reject(new Error("aborted"));
              }, { once: true });
            });
          }
          return new Response("BYTES-A", {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="slides.pdf"',
            },
          });
        },
      } as never;

      await expect(downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=57`,
        directory: dirMissing,
      })).rejects.toThrow(`Download failed while reading '${ORIGIN}/pluginfile.php/22/mod_folder/content/0/slides.pdf'.`);
      expect(entry3Aborted).toBe(true);
      expect(readdirSync(dirMissing)).toEqual(["slides.pdf"]);
    } finally {
      rmSync(dirMissing, { recursive: true, force: true });
    }
  });

  it("cancels an indefinitely stalled body without reading when the numbered destination already exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-dl-stalled-exists-"));
    try {
      writeFileSync(join(dir, "slides.pdf"), "EXISTING-1");
      writeFileSync(join(dir, "slides (2).pdf"), "EXISTING-2");

      let entry2Pulled = false;
      let entry2Cancelled = false;
      const entries = [
        { name: "slides.pdf", url: `${ORIGIN}/pluginfile.php/31/mod_folder/content/0/slides.pdf` },
        { name: "slides.pdf", url: `${ORIGIN}/pluginfile.php/32/mod_folder/content/0/slides.pdf` },
        { name: "slides.pdf", url: `${ORIGIN}/pluginfile.php/33/mod_folder/content/0/slides.pdf` },
      ];
      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({ id: 58, type: "folder", name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=58`, file_entries: entries }),
        getFolder: async () => ({ id: 58, name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=58`, file_entries: entries }),
        requestAbsolute: async (url: string) => {
          if (url.includes("/32/")) {
            // Never emits or closes: would hang forever if streamed speculatively.
            const stalled = new ReadableStream<Uint8Array>({
              pull() {
                entry2Pulled = true;
                return new Promise(() => {});
              },
              cancel() {
                entry2Cancelled = true;
              },
            }, { highWaterMark: 0 });
            return new Response(stalled, {
              headers: {
                "content-type": "application/pdf",
                "content-disposition": 'attachment; filename="slides.pdf"',
              },
            });
          }
          return new Response(url.includes("/33/") ? "BYTES-C" : "BYTES-A", {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="slides.pdf"',
            },
          });
        },
      } as never;

      const result = await downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=58`,
        directory: dir,
      });

      expect(entry2Pulled).toBe(false);
      expect(entry2Cancelled).toBe(true);
      expect(result.skipped.map((s) => ({ name: s.name, reason: s.reason }))).toEqual([
        { name: "slides.pdf", reason: "exists" },
        { name: "slides (2).pdf", reason: "exists" },
      ]);
      expect(result.files.map((f) => f.filename)).toEqual(["slides (3).pdf"]);
      expect(readFileSync(join(dir, "slides (3).pdf"), "utf8")).toBe("BYTES-C");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits for earlier headers before streaming so out-of-order Content-Disposition collisions never stall on existing numbered files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-dl-out-of-order-cd-"));
    try {
      // ONLY slides (2).pdf exists on disk (slides.pdf does NOT exist yet).
      writeFileSync(join(dir, "slides (2).pdf"), "EXISTING-2");

      let entry2HeadersSent!: () => void;
      const onEntry2HeadersSent = new Promise<void>((resolve) => { entry2HeadersSent = resolve; });
      let entry2Pulled = false;
      let entry2Cancelled = false;

      const entries = [
        { name: "one.pdf", url: `${ORIGIN}/pluginfile.php/41/mod_folder/content/0/one.pdf` },
        { name: "two.pdf", url: `${ORIGIN}/pluginfile.php/42/mod_folder/content/0/two.pdf` },
        { name: "three.pdf", url: `${ORIGIN}/pluginfile.php/43/mod_folder/content/0/three.pdf` },
      ];
      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({ id: 59, type: "folder", name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=59`, file_entries: entries }),
        getFolder: async () => ({ id: 59, name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=59`, file_entries: entries }),
        requestAbsolute: async (url: string) => {
          if (url.includes("/41/")) {
            // Entry 1's headers arrive AFTER Entry 2's headers have already resolved.
            await onEntry2HeadersSent;
            return new Response("BYTES-A", {
              headers: {
                "content-type": "application/pdf",
                "content-disposition": 'attachment; filename="slides.pdf"',
              },
            });
          }
          if (url.includes("/42/")) {
            // Entry 2 returns headers FIRST and stalls its body forever.
            entry2HeadersSent();
            const stalled = new ReadableStream<Uint8Array>({
              pull() {
                entry2Pulled = true;
                return new Promise(() => {});
              },
              cancel() {
                entry2Cancelled = true;
              },
            }, { highWaterMark: 0 });
            return new Response(stalled, {
              headers: {
                "content-type": "application/pdf",
                "content-disposition": 'attachment; filename="slides.pdf"',
              },
            });
          }
          return new Response("BYTES-C", {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="slides.pdf"',
            },
          });
        },
      } as never;

      const result = await downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=59`,
        directory: dir,
      });

      expect(entry2Pulled).toBe(false);
      expect(entry2Cancelled).toBe(true);
      expect(result.files.map((f) => f.filename)).toEqual(["slides.pdf", "slides (3).pdf"]);
      expect(result.skipped.map((s) => ({ name: s.name, reason: s.reason }))).toEqual([
        { name: "slides (2).pdf", reason: "exists" },
      ]);
      expect(readFileSync(join(dir, "slides.pdf"), "utf8")).toBe("BYTES-A");
      expect(readFileSync(join(dir, "slides (2).pdf"), "utf8")).toBe("EXISTING-2");
      expect(readFileSync(join(dir, "slides (3).pdf"), "utf8")).toBe("BYTES-C");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tracks reserved numbered slots so transitive filename collisions never stall on existing suffixed files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-dl-transitive-cd-"));
    try {
      // Pre-create ONLY slides (2) (2).pdf.
      writeFileSync(join(dir, "slides (2) (2).pdf"), "EXISTING-2-2");

      let entry3HeadersSent!: () => void;
      const onEntry3HeadersSent = new Promise<void>((resolve) => { entry3HeadersSent = resolve; });
      let entry3Pulled = false;
      let entry3Cancelled = false;

      const entries = [
        { name: "first.pdf", url: `${ORIGIN}/pluginfile.php/51/mod_folder/content/0/first.pdf` },
        { name: "second.pdf", url: `${ORIGIN}/pluginfile.php/52/mod_folder/content/0/second.pdf` },
        { name: "third.pdf", url: `${ORIGIN}/pluginfile.php/53/mod_folder/content/0/third.pdf` },
      ];
      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({ id: 60, type: "folder", name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=60`, file_entries: entries }),
        getFolder: async () => ({ id: 60, name: "Lectures", url: `${ORIGIN}/mod/folder/view.php?id=60`, file_entries: entries }),
        requestAbsolute: async (url: string) => {
          if (url.includes("/51/")) {
            await onEntry3HeadersSent;
            return new Response("BYTES-A", {
              headers: {
                "content-type": "application/pdf",
                "content-disposition": 'attachment; filename="slides.pdf"',
              },
            });
          }
          if (url.includes("/52/")) {
            await onEntry3HeadersSent;
            return new Response("BYTES-B", {
              headers: {
                "content-type": "application/pdf",
                "content-disposition": 'attachment; filename="slides.pdf"',
              },
            });
          }
          // Entry 3 returns slides (2).pdf headers FIRST and stalls its body forever.
          entry3HeadersSent();
          const stalled = new ReadableStream<Uint8Array>({
            pull() {
              entry3Pulled = true;
              return new Promise(() => {});
            },
            cancel() {
              entry3Cancelled = true;
            },
          }, { highWaterMark: 0 });
          return new Response(stalled, {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="slides (2).pdf"',
            },
          });
        },
      } as never;

      const result = await downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=60`,
        directory: dir,
      });

      expect(entry3Pulled).toBe(false);
      expect(entry3Cancelled).toBe(true);
      expect(result.files.map((f) => f.filename)).toEqual(["slides.pdf", "slides (2).pdf"]);
      expect(result.skipped.map((s) => ({ name: s.name, reason: s.reason }))).toEqual([
        { name: "slides (2) (2).pdf", reason: "exists" },
      ]);
      expect(readFileSync(join(dir, "slides.pdf"), "utf8")).toBe("BYTES-A");
      expect(readFileSync(join(dir, "slides (2).pdf"), "utf8")).toBe("BYTES-B");
      expect(readFileSync(join(dir, "slides (2) (2).pdf"), "utf8")).toBe("EXISTING-2-2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves already-committed files when cancelling a multi-file folder download mid-flight", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moodle-dl-preserve-"));
    try {
      const controller = new AbortController();
      let secondStarted!: () => void;
      const onSecondStarted = new Promise<void>((resolve) => { secondStarted = resolve; });
      let secondCancelled = false;

      const mockClient = {
        baseUrl: ORIGIN,
        getActivity: async () => ({
          id: 52,
          type: "folder",
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=52`,
          file_entries: [
            { name: "first.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/first.pdf` },
            { name: "second.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/second.pdf` },
          ],
        }),
        getFolder: async () => ({
          id: 52,
          name: "Lectures",
          url: `${ORIGIN}/mod/folder/view.php?id=52`,
          file_entries: [
            { name: "first.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/first.pdf` },
            { name: "second.pdf", url: `${ORIGIN}/pluginfile.php/1/mod_folder/content/0/second.pdf` },
          ],
        }),
        requestAbsolute: async (url: string) => {
          if (url.endsWith("first.pdf")) {
            return new Response("FIRST-FILE-BYTES", { headers: { "content-type": "application/pdf" } });
          }
          secondStarted();
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(new TextEncoder().encode("PARTIAL-SECOND"));
            },
            cancel() {
              secondCancelled = true;
            },
          });
          return new Response(stream, { headers: { "content-type": "application/pdf" } });
        },
      } as never;

      const pending = downloadMoodleFiles(mockClient, {
        source: `${ORIGIN}/mod/folder/view.php?id=52`,
        directory: dir,
      }, controller.signal);

      await onSecondStarted;
      await vi.waitFor(() => expect(existsSync(join(dir, "first.pdf"))).toBe(true));
      controller.abort();

      await expect(pending).rejects.toThrow(/cancel/iu);
      expect(secondCancelled).toBe(true);
      // File 1 already committed before cancellation MUST survive; file 2's partial temp MUST be cleaned up.
      expect(readdirSync(dir)).toEqual(["first.pdf"]);
      expect(readFileSync(join(dir, "first.pdf"), "utf8")).toBe("FIRST-FILE-BYTES");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
