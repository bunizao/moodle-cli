import { FORUM_DISCUSS_PATH, FORUM_VIEW_PATH, FUNC_GET_DISCUSSION_POSTS } from "./constants.js";
import { mapLimit } from "./concurrency.js";
import type { Course, ForumActivityRef, ForumDiscussion, ForumDiscussionRef, Section } from "./models.js";
import { parseForumDiscussion } from "./parsers.js";
import {
  parseForumDiscussionGroupHtml,
  parseForumDiscussionHtml,
  parseForumDiscussionRefsHtml,
  parseForumGroupsHtml,
  parseForumViewCmidFromDiscussionHtml,
  parseHtml,
} from "./scraper.js";

export interface ForumReadCache {
  get<T>(kind: string, key: string, ttlMs: number): Promise<T | undefined>;
  set(kind: string, key: string, value: unknown): Promise<void>;
}

const FORUM_DISK_CACHE_TTL_MS = 3 * 60 * 1000;

export interface ForumAdapter {
  baseUrl: string;
  call: (functionName: string, args: Record<string, unknown>) => Promise<unknown>;
  getPage: (path: string, params: Record<string, string | number>) => Promise<string>;
  getCourses?: () => Promise<Course[]>;
  getCourseContents?: (courseId: number) => Promise<Section[]>;
  now?: () => number;
  cacheTtlMs?: number;
  readCache?: ForumReadCache;
  cacheScope?: () => string;
  cacheVersion?: () => string;
}

export class ForumModule {
  readonly baseUrl: string;
  private readonly callMoodle: ForumAdapter["call"];
  private readonly loadPage: ForumAdapter["getPage"];
  private readonly loadCourses?: () => Promise<Course[]>;
  private readonly loadCourseContents?: (courseId: number) => Promise<Section[]>;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly readCache?: ForumReadCache;
  private readonly cacheScope: () => string;
  private readonly cacheVersion: () => string;
  private generation = 0;
  private readonly forumDiscussionCache = new Map<number, { at: number; value: ForumDiscussion }>();
  private readonly groupResolved = new Set<number>();
  private readonly forumDiscussionRefsCache = new Map<number, { at: number; value: ForumDiscussionRef[] }>();
  // The forum view page answers both "what type is this forum" and "which
  // discussions does it list"; load it once per forum.
  private readonly forumViewCache = new Map<number, { at: number; value: Promise<string> }>();
  // Instance id -> module id. The pair never changes, so it survives clearCache and
  // lets every later thread in the same forum skip the discussion page.
  private readonly forumCmids = new Map<number, number>();

  constructor(options: ForumAdapter) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.callMoodle = options.call;
    this.loadPage = options.getPage;
    this.loadCourses = options.getCourses;
    this.loadCourseContents = options.getCourseContents;
    this.now = options.now ?? Date.now;
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
    this.readCache = options.readCache;
    this.cacheScope = options.cacheScope ?? (() => "0");
    this.cacheVersion = options.cacheVersion ?? (() => "0");
  }

  private isFresh(at: number): boolean {
    return this.now() - at <= this.cacheTtlMs;
  }

  private versionToken(): string {
    return `${this.generation}:${this.cacheVersion()}`;
  }

  clearCache(): void {
    this.generation += 1;
    this.forumDiscussionCache.clear();
    this.forumDiscussionRefsCache.clear();
    this.forumViewCache.clear();
    this.groupResolved.clear();
  }

  // The posts service returns an instance id; the discussion page carries the module
  // id accepted by every public forum command, as well as optional group details.
  // mod_forum_get_forums_by_courses would map the two, but stock Moodle keeps it off AJAX.
  async getForumDiscussion(discussionId: number, options: { group?: boolean; forumId?: number } = {}): Promise<ForumDiscussion> {
    const wantGroup = options.group !== false;
    const cachedEntry = this.forumDiscussionCache.get(discussionId);
    if (cachedEntry && this.isFresh(cachedEntry.at)) {
      const cached = cachedEntry.value;
      if (!cached.forum_id && options.forumId) cached.forum_id = options.forumId;
      if ((!cached.forum_id || (wantGroup && cached.group_id <= 0)) && !this.groupResolved.has(discussionId)) {
        await this.resolveGroup(cached, this.versionToken());
      }
      return cached;
    }

    const diskToken = this.versionToken();
    const diskScope = this.cacheScope();
    if (this.readCache && diskScope !== "0") {
      const fromDisk = (await this.readCache.get<ForumDiscussion>("forumDiscussion", `${diskScope}:${discussionId}:g`, FORUM_DISK_CACHE_TTL_MS))
        ?? (!wantGroup ? await this.readCache.get<ForumDiscussion>("forumDiscussion", `${diskScope}:${discussionId}:n`, FORUM_DISK_CACHE_TTL_MS) : undefined);
      if (fromDisk && this.versionToken() === diskToken && this.cacheScope() === diskScope) {
        if (!fromDisk.forum_id && options.forumId) fromDisk.forum_id = options.forumId;
        this.forumDiscussionCache.set(discussionId, { at: this.now(), value: fromDisk });
        if (wantGroup) this.groupResolved.add(discussionId);
        return fromDisk;
      }
    }

    const startToken = this.versionToken();
    const startScope = this.cacheScope();
    try {
      const data = await this.callMoodle(FUNC_GET_DISCUSSION_POSTS, {
        discussionid: discussionId,
        sortby: "created",
        sortdirection: "ASC",
        includeinlineattachments: true,
      });
      const discussion = parseForumDiscussion(data, discussionId, this.baseUrl);
      const instanceId = Number((data as { forumid?: unknown } | null)?.forumid) || 0;
      discussion.forum_id ||= options.forumId ?? this.forumCmids.get(instanceId) ?? 0;
      if (!discussion.forum_id || (wantGroup && discussion.group_id <= 0)) {
        await this.resolveGroup(discussion, startToken);
      } else if (wantGroup && discussion.forum_id > 0 && discussion.group_id > 0 && this.versionToken() === startToken) {
        this.groupResolved.add(discussionId);
      }
      if (instanceId && discussion.forum_id) this.forumCmids.set(instanceId, discussion.forum_id);
      if (this.versionToken() === startToken && this.cacheScope() === startScope) {
        this.forumDiscussionCache.set(discussionId, { at: this.now(), value: discussion });
        if (this.readCache && startScope !== "0") {
          const suffix = this.groupResolved.has(discussionId) ? "g" : "n";
          void this.readCache.set("forumDiscussion", `${startScope}:${discussionId}:${suffix}`, discussion);
        }
      }
      return discussion;
    } catch (error) {
      if (!shouldFallbackForumAjax(error)) {
        throw error;
      }
    }

    const fallbackToken = this.versionToken();
    const fallbackScope = this.cacheScope();
    const html = await this.loadPage(FORUM_DISCUSS_PATH, { d: discussionId });
    const discussion = parseForumDiscussionHtml(html, this.baseUrl, discussionId);
    if (!discussion.forum_id && options.forumId) discussion.forum_id = options.forumId;
    if (this.versionToken() === fallbackToken && this.cacheScope() === fallbackScope) {
      this.groupResolved.add(discussionId);
      this.forumDiscussionCache.set(discussionId, { at: this.now(), value: discussion });
      if (this.readCache && fallbackScope !== "0") {
        void this.readCache.set("forumDiscussion", `${fallbackScope}:${discussionId}:g`, discussion);
      }
    }
    return discussion;
  }

  private async resolveGroup(discussion: ForumDiscussion, expectedToken: string): Promise<void> {
    const html = await this.loadPage(FORUM_DISCUSS_PATH, { d: discussion.id }).catch(() => "");
    if (!html) return;
    const root = parseHtml(html);
    discussion.forum_id = parseForumViewCmidFromDiscussionHtml(root) ?? 0;
    const [groupId, groupName] = parseForumDiscussionGroupHtml(root);
    discussion.group_id = groupId;
    discussion.group_name = groupName;
    if (this.versionToken() === expectedToken) {
      this.groupResolved.add(discussion.id);
    }
  }

  async getForumViewCmid(discussionId: number): Promise<number | null> {
    const html = await this.loadPage(FORUM_DISCUSS_PATH, { d: discussionId });
    return parseForumViewCmidFromDiscussionHtml(html);
  }

  async getForumDiscussionRefs(forumCmid: number): Promise<ForumDiscussionRef[]> {
    const cached = this.forumDiscussionRefsCache.get(forumCmid);
    if (cached && this.isFresh(cached.at)) {
      return cached.value;
    }
    const diskToken = this.versionToken();
    const diskScope = this.cacheScope();
    if (this.readCache && diskScope !== "0") {
      const fromDisk = await this.readCache.get<ForumDiscussionRef[]>("forumRefs", `${diskScope}:${forumCmid}`, FORUM_DISK_CACHE_TTL_MS);
      if (fromDisk && this.versionToken() === diskToken && this.cacheScope() === diskScope) {
        this.forumDiscussionRefsCache.set(forumCmid, { at: this.now(), value: fromDisk });
        return fromDisk;
      }
    }

    const startToken = this.versionToken();
    const startScope = this.cacheScope();
    const html = await this.forumViewHtml(forumCmid);
    const root = parseHtml(html);
    const groups = parseForumGroupsHtml(root);
    const refs = groups.length ? [] : parseForumDiscussionRefsHtml(root, this.baseUrl);
    const seenIds = new Set(refs.map((ref) => ref.id));

    if (groups.length) {
      const groupPages = await mapLimit(groups, 6, async ([groupId, groupName]) => ({
        groupId,
        groupName,
        refs: parseForumDiscussionRefsHtml(await this.loadPage(FORUM_VIEW_PATH, { id: forumCmid, group: groupId }), this.baseUrl),
      }));
      for (const { groupId, groupName, refs: groupRefs } of groupPages) {
        for (const ref of groupRefs) {
          if (seenIds.has(ref.id)) {
            continue;
          }
          seenIds.add(ref.id);
          refs.push({ ...ref, group_id: groupId, group_name: groupName });
        }
      }
    }

    if (this.versionToken() === startToken && this.cacheScope() === startScope) {
      this.forumDiscussionRefsCache.set(forumCmid, { at: this.now(), value: refs });
      if (this.readCache && startScope !== "0") {
        void this.readCache.set("forumRefs", `${startScope}:${forumCmid}`, refs);
      }
    }
    return refs;
  }

  private forumViewHtml(forumCmid: number): Promise<string> {
    const cached = this.forumViewCache.get(forumCmid);
    if (cached && this.isFresh(cached.at)) {
      return cached.value;
    }
    const startToken = this.versionToken();
    const pending = this.loadPage(FORUM_VIEW_PATH, { id: forumCmid });
    this.forumViewCache.set(forumCmid, { at: this.now(), value: pending });
    pending.then(() => {
      if (this.versionToken() !== startToken && this.forumViewCache.get(forumCmid)?.value === pending) {
        this.forumViewCache.delete(forumCmid);
      }
    }, () => {
      if (this.forumViewCache.get(forumCmid)?.value === pending) this.forumViewCache.delete(forumCmid);
    });
    return pending;
  }

  async isNewsForum(forumCmid: number): Promise<boolean> {
    return /\bforumtype-news\b|data-forumtype=["']news["']/u.test(await this.forumViewHtml(forumCmid));
  }

  private async getCourseForums(courseId: number, courseName = ""): Promise<ForumActivityRef[]> {
    if (!this.loadCourseContents) {
      throw new Error("getCourseContents loader is required to list course forums");
    }
    const sections = await this.loadCourseContents(courseId);
    return sections.flatMap((section) =>
      section.activities
        .filter((activity) => activity.modname === "forum")
        .map((activity) => ({
          id: activity.id,
          name: activity.name,
          course_id: courseId,
          course_name: courseName,
          url: activity.url,
        })),
    );
  }

  async getForums(courseId?: number): Promise<ForumActivityRef[]> {
    const cacheKey = courseId === undefined ? "all" : String(courseId);
    const diskToken = this.versionToken();
    const diskScope = this.cacheScope();
    if (this.readCache && diskScope !== "0") {
      const fromDisk = await this.readCache.get<ForumActivityRef[]>("forums", `${diskScope}:${cacheKey}`, FORUM_DISK_CACHE_TTL_MS);
      if (fromDisk && this.versionToken() === diskToken && this.cacheScope() === diskScope) return fromDisk;
    }
    const startToken = this.versionToken();
    const startScope = this.cacheScope();
    let result: ForumActivityRef[];
    if (courseId !== undefined) {
      const courseName = await this.courseName(courseId);
      result = await this.getCourseForums(courseId, courseName);
    } else {
      if (!this.loadCourses) {
        throw new Error("getCourses loader is required to list all forums");
      }
      // Units are independent; list concurrently with a sliding-window concurrency pool.
      const courses = await this.loadCourses();
      const batches = await mapLimit(courses, 6, (course) => this.getCourseForums(course.id, course.fullname || course.shortname));
      result = batches.flat();
    }
    if (this.readCache && startScope !== "0" && this.versionToken() === startToken && this.cacheScope() === startScope) {
      void this.readCache.set("forums", `${startScope}:${cacheKey}`, result);
    }
    return result;
  }

  private async courseName(courseId: number): Promise<string> {
    if (!this.loadCourses) {
      return "";
    }
    const course = (await this.loadCourses()).find((item) => item.id === courseId);
    return course ? course.fullname || course.shortname : "";
  }
}

function shouldFallbackForumAjax(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  const code = typeof error.moodleErrorCode === "string" ? error.moodleErrorCode : "";
  return (
    code === "servicenotavailable" ||
    code === "accessexception" ||
    (error instanceof Error && error.message.includes("Web service is not available"))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
