import { htmlToStructuredContent } from "./html-utils.js";
import { decodeHeaderText } from "./content-disposition.js";
import { mapLimit } from "./concurrency.js";
import { listConversations, getConversation, sendMessage, markConversationRead } from "./moodle-messages-core.js";
import { readCalendar, readCalendarMonth, calendarMonthOf } from "./moodle-calendar-core.js";
import { resolveUnit } from "./resolve.js";
import { fetchWithSession } from "./session-fetch.js";
import type { ExtraCookie } from "./extra-cookies.js";
import {
  AJAX_SERVICE_PATH,
  ASSIGN_VIEW_PATH,
  COURSE_PATH,
  DASHBOARD_PATH,
  FOLDER_VIEW_PATH,
  FUNC_GET_ACTION_EVENTS,
  FUNC_GET_ACTION_EVENTS_BY_COURSE,
  FUNC_GET_CONVERSATION_COUNTS,
  FUNC_GET_COURSE_CONTENTS,
  FUNC_GET_COURSE_FORMAT_STATE,
  FUNC_GET_COURSE_MODULE,
  FUNC_GET_COURSES,
  FUNC_GET_COURSES_BY_TIMELINE,
  FUNC_GET_POPUP_NOTIFICATIONS,
  FUNC_MARK_NOTIFICATION_READ,
  FUNC_MARK_ALL_NOTIFICATIONS_READ,
  FUNC_GET_SITE_INFO,
  FUNC_GET_STRINGS,
  FUNC_UPDATE_ACTIVITY_COMPLETION,
  FUNC_GET_UNREAD_CONVERSATION_COUNTS,
  GRADE_REPORT_INDEX_PATH,
  GRADE_REPORT_OVERVIEW_PATH,
  GRADE_REPORT_PATH,
  PAGE_VIEW_PATH,
  QUIZ_REVIEW_PATH,
  QUIZ_VIEW_PATH,
  RESOURCE_VIEW_PATH,
  URL_VIEW_PATH,
} from "./constants.js";
import { submitAssignmentFiles, removeAssignmentSubmission, parseSubmissionForm, describeLimits, type SubmissionReceipt, type SubmitAssignmentRequest } from "./moodle-assign-core.js";
import { answerQuizQuestion, finishQuizAttempt, getAttemptPage, getAttemptSummary, planQuizStart, startQuizAttempt, type AnswerRequest, type AttemptFinishReceipt, type AttemptPage, type AttemptSummary, type QuizDeps, type QuizStartPlan, type StartOptions } from "./moodle-quiz-core.js";
import { createForumDiscussion, replyForumPost, setForumSubscription, type ForumWriteDeps, type ForumPostReceipt } from "./moodle-forum-write-core.js";
import type { SubmitFile } from "./moodle-assign-core.js";
import { ForumModule } from "./moodle-forum-core.js";
import { labelRequests, siteLabelsFrom, type SiteLabels } from "./site-labels.js";
import { parseLabelMedia } from "./label-media.js";
import { searchForumContent as searchForumModule } from "./moodle-forum-search-core.js";
import type {
  Activity,
  AlertSummary,
  ActivityDetail,
  Assignment,
  CalendarEvent,
  Conversation,
  ConversationDetail,
  Course,
  CourseGrades,
  Folder,
  ForumActivityRef,
  ForumDiscussion,
  ForumDiscussionRef,
  ForumSearchHit,
  Link,
  Overview,
  Page,
  PageContext,
  Quiz,
  QuizAttemptReview,
  Resource,
  Section,
  TodoItem,
  UserInfo,
} from "./models.js";
import {
  parseAlertSummary,
  parseCourseContents,
  parseCourseFormatState,
  parseCourses,
  parseTodoItems,
  parseUserInfo,
} from "./parsers.js";
import {
  hasCourseGradesHtml,
  isOtherMoodlePage,
  parseAssignmentHtml,
  assignmentCommentUrl,
  parseCourseContentsHtml,
  parseCourseGradesHtml,
  parseCourseGradesUrl,
  parseCourseIdFromPageHtml,
  parseCourseSectionNumbers,
  parseFolderHtml,
  parseGradeOverviewRows,
  parseLinkHtml,
  parseMainHtml,
  parseMoodleErrorHtml,
  parsePageContext,
  parsePageHtml,
  parseQuizHtml,
  parseQuizReviewHtml,
  parseResourceHtml,
  parseUnavailableNotice,
} from "./scraper.js";
import { isSiteLoginUrl } from "./site-root.js";

// Moodle's own activity modules. Anything else without a reader may be an alias whose
// page redirects to the real activity.
const STANDARD_MODULES = new Set([
  "assign", "bigbluebuttonbn", "book", "chat", "choice", "data", "feedback", "folder", "forum", "glossary",
  "h5pactivity", "imscp", "label", "lesson", "lti", "page", "qbank", "quiz", "resource", "scorm",
  "subsection", "survey", "url", "wiki", "workshop",
]);

export interface AjaxCall {
  methodname: string;
  args?: Record<string, unknown>;
}

export type AjaxBatchResult =
  | { ok: true; data: unknown }
  | { ok: false; error: MoodleApiErrorLike };

type OptionalAjaxBatchResult = AjaxBatchResult | undefined;

export interface MoodleApiErrorLike extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly moodleErrorCode?: string;
}

export interface MoodleClientErrorAdapter {
  api(message: string, moodleErrorCode?: string): MoodleApiErrorLike;
  notFound(message: string): Error;
  /** The caller asked for something the site cannot do as given; defaults to a usage-coded core error. */
  usage?(message: string, hint?: string): Error;
  isApi(error: unknown): error is MoodleApiErrorLike;
  isLoginRequired(error: unknown): boolean;
}

const ACTIVITY_SEARCH_BATCH_SIZE = 20;

export class MoodleClientCoreError extends Error {
  readonly code: string;
  readonly hint?: string;

  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "MoodleClientCoreError";
    this.code = code;
    this.hint = hint;
  }
}

export class MoodleClientCoreApiError extends MoodleClientCoreError implements MoodleApiErrorLike {
  readonly moodleErrorCode?: string;

  constructor(message: string, moodleErrorCode?: string) {
    const auth = isLoginErrorCode(moodleErrorCode);
    const notFound = ["invalidrecord", "invalidcoursemodule"].includes(moodleErrorCode ?? "")
      || /\bHTTP 404\b/.test(message);
    super(
      auth ? "auth" : notFound ? "not_found" : "upstream",
      message,
      auth ? "Refresh the Moodle session." : undefined,
    );
    this.name = "MoodleClientCoreApiError";
    this.moodleErrorCode = moodleErrorCode;
  }
}

const DEFAULT_ERROR_ADAPTER: MoodleClientErrorAdapter = {
  api: (message, moodleErrorCode) => new MoodleClientCoreApiError(message, moodleErrorCode),
  notFound: (message) => new MoodleClientCoreError("not_found", message),
  isApi: (error): error is MoodleApiErrorLike => error instanceof MoodleClientCoreApiError,
  isLoginRequired: (error) => error instanceof MoodleClientCoreApiError && isLoginErrorCode(error.moodleErrorCode),
};

export interface MoodleSessionCookie {
  source?: string;
  name: string;
  value: string;
}

export interface MoodleClientSessionSnapshot {
  baseUrl: string;
  cookieSource?: string;
  cookieName: string;
  cookieValue: string;
  sesskey: string;
  userid: number;
  // Services the site has reported as disabled, so later commands skip the dead calls.
  unavailable?: string[];
  user?: UserInfo;
  siteLabels?: SiteLabels;
  coursesCache?: { at: number; courses: Course[] };
}

export interface ReadCache {
  get<T>(kind: string, key: string, ttlMs: number): Promise<T | undefined>;
  set(kind: string, key: string, value: unknown): Promise<void>;
  invalidate?(kind?: string): Promise<void>;
}

const READ_CACHE_TTL_MS = {
  siteInfo: 5 * 60 * 1000,
  courses: 5 * 60 * 1000,
  courseContents: 5 * 60 * 1000,
  grades: 5 * 60 * 1000,
  newsForums: 3 * 60 * 1000,
  calendar: 2 * 60 * 1000,
  todo: 2 * 60 * 1000,
  overview: 2 * 60 * 1000,
} as const;

export interface MoodleClientCoreOptions {
  fetchImpl?: typeof fetch;
  cookie: MoodleSessionCookie;
  extraCookies?: ExtraCookie[];
  pageContext?: PageContext;
  sesskey?: string;
  userid?: number;
  userInfo?: UserInfo;
  unavailable?: string[];
  siteLabels?: SiteLabels;
  coursesCache?: { at: number; courses: Course[] };
  readCache?: ReadCache;
  now?: () => number;
  cacheTtlMs?: number;
  errorAdapter?: MoodleClientErrorAdapter;
  clearSessionCache?: () => Promise<void>;
  writeSessionCache?: (session: MoodleClientSessionSnapshot) => Promise<void>;
  onLoginRequired?: () => Promise<{ cookie: MoodleSessionCookie; pageContext: PageContext; extraCookies?: ExtraCookie[] }>;
  /** Invoked when a session cookie is still rejected after reauthentication retry (no retry remaining). */
  onSessionRejected?: (cookie: MoodleSessionCookie) => Promise<void> | void;
}

interface AjaxEnvelopeItem {
  index?: number;
  error?: boolean;
  data?: unknown;
  exception?: {
    message?: string;
    errorcode?: string;
  };
}

function parseAjaxEnvelope(value: unknown): AjaxEnvelopeItem[] {
  if (!Array.isArray(value)) throw new Error("Expected Moodle AJAX envelope array.");
  for (const item of value) {
    if (!isRecord(item)) throw new Error("Expected object entry in Moodle AJAX envelope.");
    if (item.index !== undefined && (typeof item.index !== "number" || !Number.isInteger(item.index) || item.index < 0)) {
      throw new Error("Invalid index in Moodle AJAX envelope.");
    }
    if (item.error !== undefined && typeof item.error !== "boolean") {
      throw new Error("Invalid error flag in Moodle AJAX envelope.");
    }
    if (item.exception !== undefined) {
      if (!isRecord(item.exception)) throw new Error("Invalid exception in Moodle AJAX envelope.");
      if (item.exception.message !== undefined && typeof item.exception.message !== "string") {
        throw new Error("Invalid exception message in Moodle AJAX envelope.");
      }
      if (item.exception.errorcode !== undefined && typeof item.exception.errorcode !== "string") {
        throw new Error("Invalid exception errorcode in Moodle AJAX envelope.");
      }
    }
  }
  return value as AjaxEnvelopeItem[];
}

export class MoodleClientCore {
  readonly baseUrl: string;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly readCache?: ReadCache;
  private siteInfoCache?: { at: number; info: Promise<UserInfo> };
  private coursesCache?: { at: number; courses: Promise<Course[]> };
  private readonly contentsCache = new Map<number, { at: number; sections: Promise<Section[]> }>();
  private readonly unavailable: Set<string>;
  private readonly unavailableListeners = new Set<(name: string) => void>();
  private fetchImpl: typeof fetch;
  private cookie: MoodleSessionCookie;
  private extraCookies: ExtraCookie[];
  private sesskey: string | null;
  private userid: number | null;
  private userInfo: UserInfo | null;
  private clearSessionCache?: () => Promise<void>;
  private writeSessionCache?: (session: MoodleClientSessionSnapshot) => Promise<void>;
  private readonly errors: MoodleClientErrorAdapter;
  private onLoginRequired?: () => Promise<{ cookie: MoodleSessionCookie; pageContext: PageContext; extraCookies?: ExtraCookie[] }>;
  private onSessionRejected?: (cookie: MoodleSessionCookie) => Promise<void> | void;
  // Reads run in parallel and Moodle rejects them all at once; they must share one
  // reauthentication. The generation tells a late rejection that a newer session exists.
  private authGeneration = 0;
  private cacheGeneration = 0;
  private diskInvalidation: Promise<void> = Promise.resolve();
  private reauthInFlight?: Promise<void>;
  private readonly forum: ForumModule;
  private labels?: Promise<SiteLabels>;
  private resolvedLabels?: SiteLabels;
  private resolvedCourses?: { at: number; courses: Course[] };
  private calendarGregorian?: boolean;
  private gradeOverviewCache?: { at: number; rows: Promise<Record<number, { course_name: string; grade: string; url: string }>> };

  constructor(baseUrl: string, options: MoodleClientCoreOptions | string) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    const resolvedOptions: MoodleClientCoreOptions = typeof options === "string"
      ? { cookie: { name: "MoodleSession", value: options } }
      : options;
    this.now = resolvedOptions.now ?? Date.now;
    this.cacheTtlMs = resolvedOptions.cacheTtlMs ?? 60_000;
    const rawReadCache = resolvedOptions.readCache;
    this.readCache = rawReadCache
      ? {
          get: async <T>(kind: string, key: string, ttlMs: number): Promise<T | undefined> => {
            await this.awaitDiskInvalidation();
            return rawReadCache.get<T>(kind, key, ttlMs);
          },
          set: async <T>(kind: string, key: string, value: T): Promise<void> => {
            const gen = this.cacheGeneration;
            const authGen = this.authGeneration;
            await this.awaitDiskInvalidation();
            if (this.cacheGeneration !== gen || this.authGeneration !== authGen) return;
            await rawReadCache.set(kind, key, value);
          },
          ...(rawReadCache.invalidate ? { invalidate: () => rawReadCache.invalidate!() } : {}),
        }
      : undefined;
    this.fetchImpl = resolvedOptions.fetchImpl ?? ((input, init) => fetch(input, init));
    this.cookie = resolvedOptions.cookie;
    this.extraCookies = resolvedOptions.extraCookies ?? [];
    this.sesskey = resolvedOptions.pageContext?.sesskey ?? resolvedOptions.sesskey ?? null;
    this.userid = resolvedOptions.pageContext?.user_info.userid ?? resolvedOptions.userid ?? null;
    this.userInfo = resolvedOptions.pageContext?.user_info
      ?? resolvedOptions.userInfo
      ?? (this.userid ? placeholderUserInfo(this.baseUrl, this.userid) : null);
    this.unavailable = new Set(resolvedOptions.unavailable ?? []);
    if (resolvedOptions.siteLabels && Object.keys(resolvedOptions.siteLabels).length) {
      this.resolvedLabels = resolvedOptions.siteLabels;
      this.labels = Promise.resolve(resolvedOptions.siteLabels);
    }
    if (resolvedOptions.coursesCache) {
      this.resolvedCourses = resolvedOptions.coursesCache;
      this.coursesCache = { at: resolvedOptions.coursesCache.at, courses: Promise.resolve(resolvedOptions.coursesCache.courses) };
    }
    this.clearSessionCache = resolvedOptions.clearSessionCache;
    this.writeSessionCache = resolvedOptions.writeSessionCache;
    this.errors = resolvedOptions.errorAdapter ?? DEFAULT_ERROR_ADAPTER;
    this.onLoginRequired = resolvedOptions.onLoginRequired;
    this.onSessionRejected = resolvedOptions.onSessionRejected;
    this.forum = new ForumModule({
      baseUrl: this.baseUrl,
      call: async (functionName, args) => {
        await this.ensureSession();
        return this.call(functionName, args);
      },
      getPage: (path, params) => this.get(path, params),
      getCourses: () => this.getCourses(),
      getCourseContents: (courseId) => this.getCourseContents(courseId),
      now: this.now,
      cacheTtlMs: this.cacheTtlMs,
      readCache: this.readCache,
      cacheScope: () => String(this.userid ?? 0),
      cacheVersion: () => `${this.authGeneration}:${this.cacheGeneration}:${this.userid ?? 0}`,
    });
  }

  private async cachedRead<T>(
    kind: string,
    key: string,
    ttlMs: number,
    load: () => Promise<T>,
    shouldCache: (value: T) => boolean = () => true,
  ): Promise<T> {
    if (this.readCache) {
      await this.ensureSession();
      const diskAuthGen = this.authGeneration;
      const diskCacheGen = this.cacheGeneration;
      const diskUserId = this.userid;
      if (diskUserId) {
        const hit = await this.readCache.get<T>(kind, `${diskUserId}:${key}`, ttlMs);
        if (
          hit !== undefined
          && this.authGeneration === diskAuthGen
          && this.cacheGeneration === diskCacheGen
          && this.userid === diskUserId
        ) {
          return hit;
        }
      }
    }
    const startAuthGen = this.authGeneration;
    const startCacheGen = this.cacheGeneration;
    const startUserId = this.userid;
    const value = await load();
    const currentUserId = this.userid;
    if (
      this.readCache
      && currentUserId
      && this.authGeneration === startAuthGen
      && this.cacheGeneration === startCacheGen
      && (startUserId === null || currentUserId === startUserId)
      && shouldCache(value)
    ) {
      void this.readCache.set(kind, `${currentUserId}:${key}`, value);
    }
    return value;
  }

  private clearInMemoryCaches(): void {
    this.cacheGeneration += 1;
    this.coursesCache = undefined;
    this.resolvedCourses = undefined;
    this.contentsCache.clear();
    this.gradeOverviewCache = undefined;
    this.forum.clearCache();
  }

  private invalidateDiskReadCache(): Promise<void> {
    if (!this.readCache?.invalidate) return Promise.resolve();
    const pending = this.diskInvalidation
      .catch(() => {})
      .then(() => this.readCache?.invalidate?.())
      .catch(() => {});
    this.diskInvalidation = pending;
    return pending;
  }

  private async awaitDiskInvalidation(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.diskInvalidation;
      await current;
    } while (this.diskInvalidation !== current);
  }

  private async invalidateReadCaches(): Promise<void> {
    this.clearInMemoryCaches();
    await this.invalidateDiskReadCache();
  }

  async getSiteInfo(): Promise<UserInfo> {
    const now = this.now();
    if (!this.siteInfoCache || now - this.siteInfoCache.at > this.cacheTtlMs) {
      const startAuthGen = this.authGeneration;
      const entry = { at: now, info: this.fetchSiteInfo() };
      this.siteInfoCache = entry;
      entry.info.then(() => {
        if (this.authGeneration !== startAuthGen && this.siteInfoCache === entry) {
          this.siteInfoCache = undefined;
        }
      }, () => {
        if (this.siteInfoCache === entry) this.siteInfoCache = undefined;
      });
    }
    return this.siteInfoCache.info;
  }

  private async fetchSiteInfo(): Promise<UserInfo> {
    await this.ensureSession();
    const diskAuthGen = this.authGeneration;
    const diskCacheGen = this.cacheGeneration;
    const diskUserId = this.userid;
    if (this.readCache && diskUserId) {
      const hit = await this.readCache.get<UserInfo>("siteInfo", `${diskUserId}:self`, READ_CACHE_TTL_MS.siteInfo);
      if (
        hit?.fullname
        && this.authGeneration === diskAuthGen
        && this.cacheGeneration === diskCacheGen
        && this.userid === diskUserId
      ) {
        this.userInfo = hit;
        return hit;
      }
    }
    const startAuthGen = this.authGeneration;
    const startCacheGen = this.cacheGeneration;
    const startUserId = this.userid;
    try {
      if (this.noteIfUnavailable(FUNC_GET_SITE_INFO) && this.userInfo?.fullname) return this.userInfo;
      const data = await this.call(FUNC_GET_SITE_INFO);
      if (isRecord(data) && "userid" in data) {
        const info = parseUserInfo(data);
        if (this.authGeneration === startAuthGen && (startUserId === null || this.userid === startUserId)) {
          this.sesskey = typeof data.sesskey === "string" ? data.sesskey : this.sesskey;
          this.userid = info.userid;
          this.userInfo = info;
          if (this.readCache && this.userid && this.cacheGeneration === startCacheGen) {
            void this.readCache.set("siteInfo", `${this.userid}:self`, info);
          }
          await this.writeCache(startAuthGen, info.userid);
        }
        return info;
      }
    } catch (error) {
      if (!this.errors.isApi(error) || error.moodleErrorCode !== "servicenotavailable") {
        throw error;
      }
    }
    // Some sites disable the service; use the authenticated dashboard context.
    if (this.userInfo?.fullname) {
      return this.userInfo;
    }
    const dashAuthGen = this.authGeneration;
    const dashCacheGen = this.cacheGeneration;
    const dashUserId = this.userid;
    const html = await this.get(DASHBOARD_PATH);
    const context = parsePageContext(html, this.baseUrl);
    if (!context.user_info.fullname && this.userInfo) {
      return this.userInfo;
    }
    if (this.authGeneration === dashAuthGen && (dashUserId === null || this.userid === dashUserId)) {
      this.applyContext(context);
      if (this.readCache && this.userid && this.cacheGeneration === dashCacheGen) {
        void this.readCache.set("siteInfo", `${this.userid}:self`, context.user_info);
      }
      await this.writeCache(dashAuthGen, this.userid);
    }
    return context.user_info;
  }

  // Resolution, forum listing and every screen ask for the unit list, and sites that
  // disable the enrolment service pay three requests for each answer. A short memo
  // keeps one command to one round trip without pinning a server to stale enrolments.
  async getCourses(): Promise<Course[]> {
    const now = this.now();
    if (!this.coursesCache || now - this.coursesCache.at > this.cacheTtlMs) {
      const startAuthGen = this.authGeneration;
      const startCacheGen = this.cacheGeneration;
      const startUserId = this.userid;
      const entry = {
        at: now,
        courses: this.fetchCourses().then((courses) => {
          if (
            this.coursesCache === entry
            && this.authGeneration === startAuthGen
            && this.cacheGeneration === startCacheGen
            && (startUserId === null || this.userid === startUserId)
          ) {
            this.resolvedCourses = { at: now, courses };
            void this.writeCache(startAuthGen, this.userid);
          }
          return courses;
        }),
      };
      this.coursesCache = entry;
      try {
        return await entry.courses;
      } catch (error) {
        if (this.coursesCache === entry) this.coursesCache = undefined;
        throw error;
      }
    }
    const entry = this.coursesCache;
    try {
      return await entry.courses;
    } catch (error) {
      if (this.coursesCache === entry) this.coursesCache = undefined;
      throw error;
    }
  }

  private async fetchCourses(): Promise<Course[]> {
    return this.cachedRead("courses", "all", READ_CACHE_TTL_MS.courses, async () => {
      await this.ensureSession();
      try {
        const data = await this.call(FUNC_GET_COURSES, { userid: this.userid });
        return parseCourses(data);
      } catch (error) {
        if (!this.errors.isApi(error) || error.moodleErrorCode !== "servicenotavailable") {
          throw error;
        }
        return this.getCoursesTimeline();
      }
    });
  }

  async resolveCourseReference(value: string): Promise<number> {
    return resolveUnit(value, await this.getCourses()).id;
  }

  // One command asks for the same unit's sections from several places (resolution,
  // forum listing, screens); fetch once per client and let a failure retry next time.
  async getCourseContents(courseId: number): Promise<Section[]> {
    const now = this.now();
    const cached = this.contentsCache.get(courseId);
    const pending = cached && now - cached.at <= this.cacheTtlMs
      ? cached.sections
      : this.fetchCourseContents(courseId);
    if (!cached || cached.sections !== pending) {
      this.contentsCache.set(courseId, { at: now, sections: pending });
    }
    try {
      return await pending;
    } catch (error) {
      if (this.contentsCache.get(courseId)?.sections === pending) this.contentsCache.delete(courseId);
      throw error;
    }
  }

  private async fetchCourseContents(courseId: number): Promise<Section[]> {
    return this.cachedRead("courseContents", String(courseId), READ_CACHE_TTL_MS.courseContents, async () => {
      await this.ensureSession();
      try {
        return this.fillAvailabilityReasons(courseId, parseCourseContents(await this.call(FUNC_GET_COURSE_CONTENTS, { courseid: courseId })));
      } catch (error) {
        if (!this.errors.isApi(error) || error.moodleErrorCode !== "servicenotavailable") {
          throw error;
        }
      }
      try {
        const sections = parseCourseFormatState(
          await this.call(FUNC_GET_COURSE_FORMAT_STATE, { courseid: courseId }),
          this.baseUrl,
        );
        if (sections.length) return this.fillAvailabilityReasons(courseId, sections);
      } catch (error) {
        if (!this.errors.isApi(error) || error.moodleErrorCode !== "servicenotavailable") {
          throw error;
        }
      }
      const response = await this.get(COURSE_PATH, { id: courseId });
      return this.scrapeCourseContents(courseId, response);
    });
  }

  private async fillAvailabilityReasons(courseId: number, sections: Section[]): Promise<Section[]> {
    const missing = sections.flatMap(section => section.activities).filter(activity => activity.available === false && !activity.availability_reason);
    if (!missing.length) return sections;
    const rendered = await this.renderedActivities(courseId);
    for (const activity of missing) {
      const reason = rendered.find(item => item.id === activity.id)?.availability_reason;
      if (reason) activity.availability_reason = reason;
    }
    return sections;
  }

  // The rendered course page is the only place some sites explain a restriction. Reading it
  // is best effort: the AJAX answer is already complete without the reasons.
  private async renderedActivities(courseId: number, sectionPages = true): Promise<Activity[]> {
    try {
      const html = await this.get(COURSE_PATH, { id: courseId });
      const sections = sectionPages ? await this.scrapeCourseContents(courseId, html) : parseCourseContentsHtml(html, this.baseUrl);
      return sections.flatMap(section => section.activities);
    } catch (error) {
      if (this.errors.isLoginRequired(error)) throw error;
      return [];
    }
  }

  async getActivities(courseId: number): Promise<Section["activities"]> {
    return (await this.getCourseContents(courseId)).flatMap((section) => section.activities);
  }

  async getActivity(id: number): Promise<ActivityDetail & { type: string }> {
    return this.readActivity(id, true);
  }

  private async readActivity(id: number, followAlias: boolean): Promise<ActivityDetail & { type: string }> {
    await this.ensureSession();
    let activity: Activity | null = null;
    let courseId: number | undefined;
    let type = "";
    let moduleName = "";
    let moduleDates: Record<string, unknown> = {};
    try {
      const data = await this.call(FUNC_GET_COURSE_MODULE, { cmid: id });
      const module = isRecord(data) && isRecord(data.cm) ? data.cm : data;
      type = isRecord(module) && typeof module.modname === "string" ? module.modname : "";
      courseId = isRecord(module) && typeof module.course === "number" ? module.course : undefined;
      moduleName = isRecord(module) && typeof module.name === "string" ? module.name : "";
      if (isRecord(module) && module.customdata) {
        try {
          const data = typeof module.customdata === "string" ? JSON.parse(module.customdata) : module.customdata;
          if (isRecord(data)) moduleDates = data;
        } catch { /* Older modules may return custom data that is not JSON. */ }
      }
      // Checked first: Moodle leaves a fully hidden activity out of the course contents.
      if (isRecord(module) && module.uservisible === false) {
        return { id, name: moduleName, modname: type, type, visible: module.visible !== 0, description: "", url: `${this.baseUrl}/mod/${type}/view.php?id=${id}`, available: false, availability_reason: htmlToStructuredContent(String(module.availabilityinfo ?? ""), this.baseUrl).text };
      }
      if (isRecord(module) && Number(module.completion) > 0 && courseId) activity = await this.findActivity(id, courseId);
    } catch (error) {
      if (!this.errors.isApi(error) || error.moodleErrorCode !== "servicenotavailable") {
        throw error;
      }
      activity = await this.findActivity(id);
      type = activity.modname;
      courseId = activity.course_id;
      moduleName = activity.name;
    }
    if (activity?.available === false) {
      if (!activity.availability_reason && courseId) {
        activity.availability_reason = (await this.renderedActivities(courseId, false)).find(item => item.id === id)?.availability_reason;
      }
      return { ...activity, type };
    }
    const loaders: Record<string, () => Promise<ActivityDetail>> = {
      assign: () => this.getAssignment(id),
      quiz: () => this.getQuiz(id),
      resource: () => this.getResource(id),
      url: () => this.getLink(id),
      page: () => this.getPage(id),
      folder: () => this.getFolder(id),
      label: () => this.getLabel(id, courseId),
    };
    const load = loaders[type];
    if (!load) {
      // Some plugins only place a shortcut to another activity in a second section, and
      // their page redirects there; describe the real activity, which has the due date
      // and files. Standard modules are real content, so their pages are not fetched.
      const alias = followAlias && /^[a-z][a-z0-9_]*$/u.test(type) && !STANDARD_MODULES.has(type)
        ? await this.redirectedActivity(type, id)
        : undefined;
      if (alias) return this.readActivity(alias, false);
      activity ??= await this.findActivity(id, courseId);
      return { ...activity, type: type || activity.modname || "unknown" };
    }
    try {
      const detail = await load();
      if (type === "assign") {
        for (const [source, target] of [["duedate", "due_at"], ["cutoffdate", "cutoff_at"]] as const) {
          const at = Number(moduleDates[source]);
          if (Number.isFinite(at) && at > 0) Object.assign(detail, { [target]: new Date(at * 1000).toISOString() });
        }
      }
      return { ...detail, ...(activity?.completion !== undefined ? { completion: activity.completion } : {}), ...(type === "resource" ? { name: moduleName || activity?.name || detail.name, ...(courseId ? { course_id: courseId } : {}) } : {}), type: type === "url" ? "link" : type };
    } catch (error) {
      if (!this.errors.isApi(error) || error.moodleErrorCode !== "requireloginerror") throw error;
      return { ...(activity ?? { id, name: moduleName, modname: type, visible: true, description: "", url: `${this.baseUrl}/mod/${type}/view.php?id=${id}` }), type, available: false, availability_reason: error.message };
    }
  }

  async completeActivity(id: number, completed = true): Promise<{ id: number; completion: number }> {
    await this.ensureSession();
    const result = await this.call(FUNC_UPDATE_ACTIVITY_COMPLETION, { cmid: id, completed });
    if (isRecord(result) && result.status === false) throw this.errors.api("Moodle did not change the activity's completion state.");
    await this.invalidateReadCaches();
    return { id, completion: completed ? 1 : 0 };
  }

  private async redirectedActivity(type: string, id: number): Promise<number | undefined> {
    const response = await this.requestAbsolute(`${this.baseUrl}/mod/${type}/view.php?id=${id}`, {}, { allowErrorStatus: true });
    await response.body?.cancel().catch(() => undefined);
    const match = /\/mod\/\w+\/view\.php\?(?:.*&)?id=(\d+)/u.exec(response.url);
    const target = match ? Number(match[1]) : undefined;
    return target && target !== id ? target : undefined;
  }

  async getTodo(limit = 20, days?: number, courseId?: number): Promise<TodoItem[]> {
    return this.cachedRead("todo", `${limit}:${days ?? 0}:${courseId ?? "all"}`, READ_CACHE_TTL_MS.todo, async () => {
      await this.ensureSession();
      const now = Math.floor(Date.now() / 1000);
      const window = { timesortfrom: now - 14 * 86400, timesortto: days ? now + days * 86400 : 0 };
      const timeline = () => this.readActionEvents(FUNC_GET_ACTION_EVENTS, { ...window, limittononsuspendedevents: true }, limit);
      const unit = (id: number) => this.readActionEvents(FUNC_GET_ACTION_EVENTS_BY_COURSE, { courseid: id, ...window }, limit);
      // Each calendar service covers for the other when a site disables it: one unit
      // prefers the per-course service, every unit the timeline. Neither fallback falls
      // back again, so a site that disables both reports the refusal instead of looping.
      if (courseId !== undefined) {
        try {
          return await unit(courseId);
        } catch (error) {
          if (!this.errors.isApi(error) || error.moodleErrorCode !== "servicenotavailable") throw error;
        }
        return (await timeline()).filter((item) => item.course_id === courseId);
      }
      try {
        return await timeline();
      } catch (error) {
        if (!this.errors.isApi(error) || error.moodleErrorCode !== "servicenotavailable") throw error;
      }
      // Every unit's first `limit` events hold its share of the overall first `limit`.
      // A unit that fails fails the list: a deadline list missing a unit reads as complete.
      const perUnit = await mapLimit(await this.getCourses(), 6, (course) => unit(course.id));
      const merged = new Map(perUnit.flat().map((item) => [item.id, item]));
      return [...merged.values()].sort((a, b) => a.due_at - b.due_at || a.id - b.id).slice(0, limit);
    });
  }

  // Moodle caps a calendar page at 50 events and pages by the last event's id.
  private async readActionEvents(functionName: string, args: Record<string, unknown>, limit: number): Promise<TodoItem[]> {
    const items: TodoItem[] = [];
    const seen = new Set<number>();
    let aftereventid = 0;
    while (items.length < limit) {
      const batchSize = Math.min(50, limit - items.length);
      const data = await this.call(functionName, { ...args, aftereventid, limitnum: batchSize });
      const events = isRecord(data) && Array.isArray(data.events) ? data.events : [];
      for (const item of parseTodoItems(events)) if ((!item.overdue || item.actionable) && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
      if (events.length < batchSize) break;
      const last = events.at(-1);
      const next = isRecord(last) && typeof last.id === "number" ? last.id : undefined;
      if (!next || next === aftereventid) throw this.errors.api("Moodle repeated a calendar page; refine the date window.");
      aftereventid = next;
    }
    return items;
  }

  async getConversations(limit = 20, offset = 0): Promise<Conversation[]> {
    await this.ensureSession();
    return listConversations((name, args) => this.call(name, args), this.userid!, this.baseUrl, limit, offset);
  }

  async getConversation(id: number, limit = 50, offset = 0): Promise<ConversationDetail> {
    await this.ensureSession();
    return getConversation((name, args) => this.call(name, args), this.userid!, this.baseUrl, id, limit, offset);
  }

  async sendMessage(id: number, text: string, options: { user?: boolean } = {}): Promise<{ id: number }> {
    if (!text.trim()) throw this.errors.usage?.("Message text cannot be empty.") ?? new MoodleClientCoreError("usage", "Message text cannot be empty.");
    await this.ensureSession();
    const sent = { id: await sendMessage((name, args) => this.call(name, args), id, text, Boolean(options.user)) };
    await this.invalidateReadCaches();
    return sent;
  }

  async markMessagesRead(conversationId?: number): Promise<{ conversations: number[] }> {
    await this.ensureSession();
    const ids: number[] = [];
    if (conversationId !== undefined) ids.push(conversationId);
    else {
      for (let offset = 0; ; offset += 100) {
        const page = await this.getConversations(100, offset);
        ids.push(...page.filter(c => c.unread_count > 0).map(c => c.id));
        if (page.length < 100) break;
      }
    }
    await mapLimit(ids, 6, (id) => markConversationRead((name, args) => this.call(name, args), this.userid!, id));
    await this.invalidateReadCaches();
    return { conversations: ids };
  }

  async getCalendar(days = 14, courseId?: number): Promise<CalendarEvent[]> {
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new MoodleClientCoreError("usage", "Calendar days must be between 1 and 365.");
    return this.cachedRead("calendar", `${days}:${courseId ?? "all"}`, READ_CACHE_TTL_MS.calendar, async () => {
      await this.ensureSession();
      const startAuthGen = this.authGeneration;
      return readCalendar(
        (name, args) => this.call(name, args),
        params => this.get("/calendar/view.php", params),
        this.baseUrl,
        days,
        courseId,
        {
          gregorian: this.calendarGregorian,
          timezone: this.userInfo?.timezone,
          onGregorian: (isGregorian) => {
            if (this.authGeneration === startAuthGen) {
              this.calendarGregorian = isGregorian;
            }
          },
        },
      );
    });
  }

  async getAlerts(limit = 20): Promise<AlertSummary> {
    await this.ensureSession();
    const [notifications, counts, unread] = await this.callBatchValues([
      { methodname: FUNC_GET_POPUP_NOTIFICATIONS, args: { useridto: this.userid, limit, offset: 0 } },
      { methodname: FUNC_GET_CONVERSATION_COUNTS, args: { userid: this.userid } },
      { methodname: FUNC_GET_UNREAD_CONVERSATION_COUNTS, args: { userid: this.userid } },
    ]);
    return parseAlertSummary(notifications, counts, unread);
  }

  async markAlertsRead(notificationId?: number): Promise<void> {
    await this.ensureSession();
    if (notificationId === undefined) await this.call(FUNC_MARK_ALL_NOTIFICATIONS_READ, { useridto: this.userid });
    else await this.call(FUNC_MARK_NOTIFICATION_READ, { notificationid: notificationId });
    await this.invalidateReadCaches();
  }

  async getOverview(todoLimit = 5, todoDays?: number, alertsLimit = 5): Promise<Overview> {
    return this.cachedRead(
      "overview",
      `${todoLimit}:${todoDays ?? 0}:${alertsLimit}`,
      READ_CACHE_TTL_MS.overview,
      async () => this.fetchOverview(todoLimit, todoDays, alertsLimit),
      (value) => value.errors.length === 0,
    );
  }

  private async fetchOverview(todoLimit = 5, todoDays?: number, alertsLimit = 5): Promise<Overview> {
    await this.ensureSession();
    if (todoLimit > 50) {
      const snapshot = await this.getOverview(50, todoDays, alertsLimit);
      if (snapshot.todo.length === 50) snapshot.todo = await this.getTodo(todoLimit, todoDays);
      return snapshot;
    }
    const now = Math.floor(Date.now() / 1000);
    const results = await this.callBatch([
      { methodname: FUNC_GET_COURSES, args: { userid: this.userid } },
      {
        methodname: FUNC_GET_ACTION_EVENTS,
        args: {
          limitnum: todoLimit,
          timesortfrom: now - 14 * 86400,
          timesortto: todoDays ? now + todoDays * 24 * 60 * 60 : 0,
          aftereventid: 0,
          limittononsuspendedevents: true,
        },
      },
      { methodname: FUNC_GET_POPUP_NOTIFICATIONS, args: { useridto: this.userid, limit: alertsLimit, offset: 0 } },
      { methodname: FUNC_GET_CONVERSATION_COUNTS, args: { userid: this.userid } },
      { methodname: FUNC_GET_UNREAD_CONVERSATION_COUNTS, args: { userid: this.userid } },
    ]);
    const [coursesData, todoData, notifications, counts, unread] = results;
    const userPromise = this.userInfo?.fullname ? Promise.resolve(this.userInfo) : this.getSiteInfo();
    const coursesPromise = coursesData?.ok ? Promise.resolve(parseCourses(coursesData.data)) : this.getCourses();
    const batchedTodo = todoData?.ok ? parseTodoPayload(todoData.data) : [];
    const visibleTodo = batchedTodo.filter(item => !item.overdue || item.actionable);
    const todoPromise = todoData?.ok
      ? batchedTodo.length >= todoLimit && visibleTodo.length < todoLimit
        ? this.getTodo(todoLimit, todoDays)
        : Promise.resolve(visibleTodo)
      : todoData && todoData.error.moodleErrorCode !== "servicenotavailable"
        ? Promise.reject(todoData.error)
        : this.getTodo(todoLimit, todoDays);
    const alertResults = [notifications, counts, unread];
    const alertFailureIndex = alertResults.findIndex((result) => result !== undefined && !result.ok);
    const alertFailure = alertFailureIndex >= 0 ? alertResults[alertFailureIndex] : undefined;
    const alertsPromise = alertFailure && !alertFailure.ok
      ? Promise.reject(alertFailure.error)
      : alertResults.every((result) => result?.ok)
        ? Promise.resolve(parseAlertSummary(
            notifications && notifications.ok ? notifications.data : undefined,
            counts && counts.ok ? counts.data : undefined,
            unread && unread.ok ? unread.data : undefined,
          ))
        : this.getAlerts(alertsLimit);
    const settled = await Promise.allSettled([userPromise, coursesPromise, todoPromise, alertsPromise, this.getCalendar(todoDays ?? 14)] as const);
    const labels = [
      "user",
      "courses",
      "todo",
      alertFailureIndex >= 0
        ? ["notifications", "conversation counts", "unread conversation counts"][alertFailureIndex]!
        : "alerts",
      "calendar",
    ];
    const errors = settled.flatMap((result, index) => result.status === "rejected"
      ? [`${labels[index]}: ${errorMessage(result.reason)}`]
      : []);
    const [userResult, coursesResult, todoResult, alertsResult, calendarResult] = settled;
    return {
      user: userResult.status === "fulfilled" ? userResult.value : this.userInfo!,
      courses: coursesResult.status === "fulfilled" ? coursesResult.value : [],
      todo: todoResult.status === "fulfilled" ? todoResult.value : [],
      ...(alertsResult.status === "fulfilled" ? { alerts: alertsResult.value } : {}),
      ...(calendarResult.status === "fulfilled" ? { calendar: calendarResult.value } : {}),
      errors,
    };
  }

  async getCourseGrades(courseId: number): Promise<CourseGrades> {
    return this.cachedRead("grades", String(courseId), READ_CACHE_TTL_MS.grades, async () => this.fetchCourseGrades(courseId));
  }

  private async fetchCourseGrades(courseId: number): Promise<CourseGrades> {
    await this.ensureSession();
    const overviewUrl = `${this.baseUrl}${GRADE_REPORT_OVERVIEW_PATH}`;
    const seen = new Set<string>();
    const tryGradeUrl = async (url: string, allowFallbackOnError = false): Promise<{ grades?: CourseGrades; followUrl?: string }> => {
      if (!url || seen.has(url)) return {};
      seen.add(url);
      if (url === overviewUrl) {
        const overviewRows = await this.getGradeOverviewRows();
        const row = overviewRows[courseId];
        if (!row) return {};
        if (row.url && !seen.has(row.url)) return { followUrl: row.url };
        return {
          grades: {
            course_id: courseId,
            course_name: row.course_name,
            learner_name: "",
            total_grade: row.grade,
            total_range: "",
            total_percentage: "",
            items: [],
          },
        };
      }
      let html = "";
      try {
        html = await this.getAbsolute(url);
      } catch (error) {
        if (this.errors.isApi(error) && (allowFallbackOnError || error.message.startsWith("HTTP 404") || error.message.startsWith("HTTP 403"))) {
          return {};
        }
        throw error;
      }
      const root = parseMainHtml(html);
      if (hasCourseGradesHtml(root)) {
        return { grades: parseCourseGradesHtml(root, courseId, this.baseUrl) };
      }
      const overviewRows = parseGradeOverviewRows(root, this.baseUrl);
      const row = overviewRows[courseId];
      if (row) {
        if (row.url && !seen.has(row.url)) return { followUrl: row.url };
        return {
          grades: {
            course_id: courseId,
            course_name: row.course_name,
            learner_name: "",
            total_grade: row.grade,
            total_range: "",
            total_percentage: "",
            items: [],
          },
        };
      }
      return {};
    };

    // Standard Moodle serves the user grade report directly; skip the extra course page round trip when it answers.
    const direct = await tryGradeUrl(`${this.baseUrl}${GRADE_REPORT_PATH}?id=${courseId}`, true);
    if (direct.grades) return direct.grades;

    const candidates: string[] = [];
    if (direct.followUrl) candidates.push(direct.followUrl);
    const courseHtml = await this.get(COURSE_PATH, { id: courseId });
    const linkedGradesUrl = parseCourseGradesUrl(courseHtml, this.baseUrl);
    if (linkedGradesUrl) candidates.push(linkedGradesUrl);
    candidates.push(
      `${this.baseUrl}/course/user.php?mode=grade&id=${courseId}&user=${this.userid}`,
      overviewUrl,
      `${this.baseUrl}${GRADE_REPORT_INDEX_PATH}?id=${courseId}`,
    );

    for (let index = 0; index < candidates.length; index += 1) {
      const outcome = await tryGradeUrl(candidates[index]!);
      if (outcome.grades) return outcome.grades;
      if (outcome.followUrl && !seen.has(outcome.followUrl)) candidates.push(outcome.followUrl);
    }
    return {
      course_id: courseId,
      course_name: "",
      learner_name: "",
      total_grade: "",
      total_range: "",
      total_percentage: "",
      items: [],
    };
  }

  private getGradeOverviewRows(): Promise<Record<number, { course_name: string; grade: string; url: string }>> {
    const now = this.now();
    if (!this.gradeOverviewCache || now - this.gradeOverviewCache.at > this.cacheTtlMs) {
      const rows = (async () => {
        try {
          const html = await this.getAbsolute(`${this.baseUrl}${GRADE_REPORT_OVERVIEW_PATH}`);
          return parseGradeOverviewRows(html, this.baseUrl);
        } catch (error) {
          if (this.errors.isApi(error) && error.message.startsWith("HTTP 404")) {
            return {};
          }
          throw error;
        }
      })();
      this.gradeOverviewCache = { at: now, rows };
      rows.catch(() => {
        if (this.gradeOverviewCache?.rows === rows) this.gradeOverviewCache = undefined;
      });
    }
    return this.gradeOverviewCache.rows;
  }

  async getAssignment(id: number, options: { includeLimits?: boolean } = {}): Promise<Assignment> {
    const [html, labels] = await Promise.all([this.getActivityPage(ASSIGN_VIEW_PATH, "assign", id), this.siteLabels()]);
    const root = parseMainHtml(html);
    const assignment = parseAssignmentHtml(root, id, this.baseUrl, labels);
    const month = !assignment.due_at ? calendarMonthOf(assignment.due_pretty, this.userInfo?.lang) : undefined;
    const commentUrl = assignment.submission ? assignmentCommentUrl(root, this.baseUrl) : null;
    const shouldFetchLimits = options.includeLimits !== false && html.includes("editsubmission");

    const tasks: Array<Promise<void>> = [];
    if (month) {
      tasks.push((async () => {
        try {
          const events = await readCalendarMonth((name, args) => this.call(name, args), this.baseUrl, month.year, month.month, assignment.course_id || undefined);
          const baseOrigin = new URL(this.baseUrl).origin;
          const assignPathname = new URL(assignment.url).pathname;
          const matching = events.filter(event => {
            const url = new URL(event.url);
            return event.event_type === "due" && url.origin === baseOrigin && url.pathname === assignPathname && Number(url.searchParams.get("id")) === id;
          });
          const dates = new Set(matching.map(event => event.starts_at));
          if (dates.size === 1) assignment.due_at = new Date(matching[0].starts_at * 1000).toISOString();
        } catch (error) {
          // Best effort: a refused or mismatched month leaves the page's own date in place.
          if (this.errors.isLoginRequired(error) || !this.errors.isApi(error)) throw error;
        }
      })());
    }
    // Limits belong to the edit form; locked submissions should remain readable.
    if (shouldFetchLimits) {
      tasks.push((async () => {
        try {
          const editHtml = await this.getAbsolute(`${this.baseUrl}${ASSIGN_VIEW_PATH}?id=${id}&action=editsubmission`);
          const form = parseSubmissionForm(editHtml, { baseUrl: this.baseUrl, fail: message => this.errors.api(message) });
          assignment.limits = describeLimits(form);
        } catch (error) {
          if (!this.errors.isApi(error) || this.errors.isLoginRequired(error)) throw error;
        }
      })());
    }
    if (commentUrl && assignment.submission) {
      tasks.push((async () => {
        const commentsHtml = await this.getAbsolute(commentUrl);
        assignment.submission!.comments = parseAssignmentHtml(commentsHtml, id, this.baseUrl, labels).submission?.comments ?? [];
      })());
    }
    if (tasks.length) await Promise.all(tasks);
    return assignment;
  }

  async removeAssignmentSubmission(id: number, dryRun = false) {
    await this.ensureSession();
    const receipt = await removeAssignmentSubmission({
      baseUrl: this.baseUrl,
      labels: await this.siteLabels(),
      request: (url, init, options) => this.requestAbsolute(url, init, options),
      fail: (message, code) => this.errors.api(message, code),
      usage: (message, hint) => this.errors.usage ? this.errors.usage(message, hint) : new MoodleClientCoreError("usage", message, hint),
    }, id, dryRun);
    if (!dryRun) await this.invalidateReadCaches();
    return receipt;
  }

  async getQuiz(id: number): Promise<Quiz> {
    const [html, labels] = await Promise.all([this.getActivityPage(QUIZ_VIEW_PATH, "quiz", id), this.siteLabels()]);
    return parseQuizHtml(html, id, this.baseUrl, labels);
  }

  /**
   * The site's own text for the labels the page readers look for, in the session's
   * language and with any strings the site customised. One call per client; a site that
   * refuses it leaves the readers on the English labels. A request that failed before
   * Moodle answered reads this page in English and asks again for the next one, so one
   * dropped request does not fix a long-lived client on English.
   */
  private siteLabels(): Promise<SiteLabels> {
    if (!this.labels) {
      const startAuthGen = this.authGeneration;
      const startCacheGen = this.cacheGeneration;
      const pending = (async () => {
        await this.ensureSession();
        const loaded = siteLabelsFrom(await this.call(FUNC_GET_STRINGS, { strings: labelRequests() }));
        if (
          Object.keys(loaded).length
          && this.authGeneration === startAuthGen
          && this.cacheGeneration === startCacheGen
        ) {
          this.resolvedLabels = loaded;
          void this.writeCache(startAuthGen, this.userid);
        }
        return loaded;
      })().catch(error => {
        if (this.errors.isLoginRequired(error)) { if (this.labels === pending) this.labels = undefined; throw error; }
        if (!this.errors.isApi(error) || !error.moodleErrorCode) { if (this.labels === pending) this.labels = undefined; }
        return {};
      });
      this.labels = pending;
    }
    return this.labels;
  }

  async getQuizAttempt(attemptId: number): Promise<QuizAttemptReview> {
    await this.ensureSession();
    // Without showall Moodle pages a long review and the later questions would be silently missing.
    const [html, labels] = await Promise.all([this.get(QUIZ_REVIEW_PATH, { attempt: attemptId, showall: 1 }), this.siteLabels()]);
    return parseQuizReviewHtml(html, attemptId, this.baseUrl, labels);
  }

  async getResource(id: number): Promise<Resource> {
    const url = `${this.baseUrl}${RESOURCE_VIEW_PATH}?id=${id}`;
    const response = await this.requestAbsolute(url);
    const type = response.headers.get("content-type") ?? "";
    if (type && !/html/iu.test(type)) {
      const finalUrl = response.url || url;
      const disposition = response.headers.get("content-disposition") ?? "";
      const encodedName = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/iu)?.[1];
      const plainName = disposition.match(/filename\s*=\s*"([^"\r\n]+)"/iu)?.[1] || disposition.match(/filename\s*=\s*([^;\r\n]+)/iu)?.[1];
      let filename = (plainName && decodeHeaderText(plainName)) || new URL(finalUrl).pathname.split("/").at(-1) || `resource-${id}`;
      try { filename = decodeURIComponent(encodedName || filename); } catch { /* Keep the server's undecoded filename. */ }
      filename = filename.split(/[\\/]/u).at(-1) || `resource-${id}`;
      await response.body?.cancel();
      return { id, name: filename, course_id: 0, course_name: "", section_name: "", target_name: filename, target_url: url, file_entries: [{ name: filename, url, requires_authentication: true }], url };
    }
    const html = await response.text();
    this.assertActivityPage(html, "resource", id);
    const resource = parseResourceHtml(html, id, this.baseUrl);
    if (!resource.name) {
      const activity = await this.findActivity(id);
      resource.name = activity.name;
      if (!resource.file_entries.length && activity.file_entries?.length) resource.file_entries = activity.file_entries;
    }
    return resource;
  }

  async getLink(id: number): Promise<Link> {
    // Without forceview a link set to open directly redirects to its target, which may be
    // another Moodle page, and the link's own page with the target is never seen.
    return parseLinkHtml(await this.getActivityPage(URL_VIEW_PATH, "url", id, { forceview: 1 }), id, this.baseUrl);
  }

  async getPage(id: number): Promise<Page> {
    return parsePageHtml(await this.getActivityPage(PAGE_VIEW_PATH, "page", id), id, this.baseUrl);
  }

  async getFolder(id: number): Promise<Folder> {
    return parseFolderHtml(await this.getActivityPage(FOLDER_VIEW_PATH, "folder", id), id, this.baseUrl);
  }

  private async getLabel(id: number, courseId?: number): Promise<Activity> {
    const activity = await this.findActivity(id, courseId);
    const html = await this.get("/mod/label/view.php", { id });
    const label = parseLabelMedia(html, id, this.baseUrl);
    if (!label || (label.restriction && !label.media.length)) {
      const reason = label?.restriction || parseUnavailableNotice(html);
      throw this.errors.api(`Activity ${id} is not available to you${reason ? `. ${reason}` : "."}`, "requireloginerror");
    }
    return { ...activity, media: label.media };
  }

  private async getActivityPage(pathname: string, type: string, id: number, params: Record<string, number> = {}): Promise<string> {
    const html = await this.get(pathname, { id, ...params });
    this.assertActivityPage(html, type, id);
    return html;
  }

  // requireloginerror is what Moodle's own services raise for the same refusal.
  private assertActivityPage(html: string, type: string, id: number): void {
    if (!isOtherMoodlePage(html, type, id)) return;
    const reason = parseUnavailableNotice(html);
    throw this.errors.api(`Activity ${id} is not available to you${reason ? `. ${reason}` : "."}`, "requireloginerror");
  }

  async requestAbsolute(url: string, init: RequestInit = {}, options: { allowErrorStatus?: boolean } = {}): Promise<Response> {
    return this.requestAbsoluteInternal(url, init, true, Boolean(options.allowErrorStatus));
  }

  /** Uploads files into an assignment and reads the receipt back from the site. */
  async submitAssignment(request: SubmitAssignmentRequest): Promise<SubmissionReceipt> {
    await this.ensureSession();
    try {
      return await submitAssignmentFiles({
        baseUrl: this.baseUrl,
        labels: await this.siteLabels(),
        request: (url, init, options) => this.requestAbsolute(url, init, options),
        fail: (message, moodleErrorCode) => this.errors.api(message, moodleErrorCode),
        usage: (message, hint) => this.errors.usage ? this.errors.usage(message, hint) : new MoodleClientCoreError("usage", message, hint),
      }, request);
    } finally {
      if (!request.dryRun) await this.invalidateReadCaches();
    }
  }

  /** Starts a new attempt, or resumes the one already in progress, and returns its first page. */
  async planQuizStart(quizId: number): Promise<QuizStartPlan> {
    return planQuizStart(await this.quizDeps(), quizId);
  }

  async startQuizAttempt(quizId: number, options: StartOptions = {}): Promise<AttemptPage> {
    const page = await startQuizAttempt(await this.quizDeps(), quizId, options);
    await this.invalidateReadCaches();
    return page;
  }

  async getQuizAttemptPage(attemptId: number, quizId: number, page?: number, options: { advance?: boolean } = {}): Promise<AttemptPage> {
    return getAttemptPage(await this.quizDeps(), attemptId, quizId, page, options);
  }

  async getQuizAttemptSummary(attemptId: number, quizId: number): Promise<AttemptSummary> {
    return getAttemptSummary(await this.quizDeps(), attemptId, quizId);
  }

  async answerQuizQuestion(request: AnswerRequest): Promise<AttemptPage> {
    const page = await answerQuizQuestion(await this.quizDeps(), request);
    await this.invalidateReadCaches();
    return page;
  }

  /** Submits the attempt for grading. Moodle treats this as final. */
  async finishQuizAttempt(attemptId: number, quizId: number): Promise<AttemptFinishReceipt> {
    const receipt = await finishQuizAttempt(await this.quizDeps(), attemptId, quizId);
    await this.invalidateReadCaches();
    return receipt;
  }

  private async quizDeps(): Promise<QuizDeps> {
    await this.ensureSession();
    return {
      baseUrl: this.baseUrl,
      request: (url, init, options) => this.requestAbsolute(url, init, options),
      fail: (message, moodleErrorCode) => this.errors.api(message, moodleErrorCode),
      usage: (message, hint) => this.errors.usage ? this.errors.usage(message, hint) : new MoodleClientCoreError("usage", message, hint),
    };
  }

  async getNewsForums(courseId?: number): Promise<ForumActivityRef[]> {
    return this.cachedRead("newsForums", courseId === undefined ? "all" : String(courseId), READ_CACHE_TTL_MS.newsForums, async () => {
      const units = courseId === undefined ? await this.getCourses() : (await this.getCourses()).filter(c => c.id === courseId);
      const forums: ForumActivityRef[] = [];
      if (!units.length) return forums;
      try {
        await this.ensureSession();
        const data = await this.call("mod_forum_get_forums_by_courses", { courseids: units.map(c => c.id) });
        for (const f of Array.isArray(data) ? data : []) {
          if (!isRecord(f) || f.type !== "news" || typeof f.cmid !== "number") continue;
          const c = units.find(c => c.id === f.course);
          forums.push({ id: f.cmid, name: String(f.name || ""), course_id: Number(f.course), course_name: c?.fullname || "", url: `${this.baseUrl}/mod/forum/view.php?id=${f.cmid}` });
        }
        return forums;
      } catch (error) {
        if (!this.errors.isApi(error) || error.moodleErrorCode !== "servicenotavailable") throw error;
      }
      const candidates = await this.getForums(courseId);
      // Bounded sliding-window fan-out: the forum pages are cached for the discussion listing that follows.
      const flags = await mapLimit(candidates, 6, (forum) => this.forum.isNewsForum(forum.id));
      return candidates.filter((_, index) => flags[index]);
    });
  }

  async replyForumPost(postId: number, text: string, files: SubmitFile[] = []): Promise<ForumPostReceipt> {
    const receipt = await replyForumPost(await this.forumWriteDeps(), postId, text, files);
    await this.invalidateReadCaches();
    return receipt;
  }

  async createForumDiscussion(forumCmid: number, subject: string, text: string): Promise<ForumPostReceipt> {
    const receipt = await createForumDiscussion(await this.forumWriteDeps(), forumCmid, subject, text);
    await this.invalidateReadCaches();
    return receipt;
  }

  async setForumSubscription(forumCmid: number, subscribed: boolean): Promise<{ forum_id: number; subscribed: boolean }> {
    const receipt = await setForumSubscription(await this.forumWriteDeps(), forumCmid, subscribed);
    await this.invalidateReadCaches();
    return receipt;
  }

  private async forumWriteDeps(): Promise<ForumWriteDeps> {
    return {
      ...await this.quizDeps(),
      call: (name, args) => this.call(name, args),
      getDiscussion: (discussionId) => {
        this.forum.clearCache();
        return this.forum.getForumDiscussion(discussionId, { group: false });
      },
    };
  }

  async getForumDiscussion(discussionId: number, options: { group?: boolean; forumId?: number } = {}): Promise<ForumDiscussion> {
    return this.forum.getForumDiscussion(discussionId, options);
  }

  async getForumViewCmid(discussionId: number): Promise<number | null> {
    return this.forum.getForumViewCmid(discussionId);
  }

  async resolveCourseIdForUrl(url: string): Promise<number | null> {
    return parseCourseIdFromPageHtml(await this.getAbsolute(url));
  }

  async getForumDiscussionRefs(forumCmid: number): Promise<ForumDiscussionRef[]> {
    return this.forum.getForumDiscussionRefs(forumCmid);
  }

  async getForums(courseId?: number): Promise<ForumActivityRef[]> {
    return this.forum.getForums(courseId);
  }

  async searchForumContent(options: {
    query: string;
    limit?: number;
    courseId?: number;
    forumCmid?: number;
    includePostText?: boolean;
    titlesOnly?: boolean;
    unreadOnly?: boolean;
    sortBy?: "relevance" | "recent";
    maxForums?: number;
    maxDiscussionsPerForum?: number;
  }): Promise<ForumSearchHit[]> {
    const { query, ...searchOptions } = options;
    return searchForumModule(this.forum, query, { ...searchOptions, baseUrl: this.baseUrl });
  }

  /**
   * Hears every call the site refuses as disabled, whether it says so now or said so
   * earlier, so a caller can tell which fallback a command took.
   */
  onServiceUnavailable(listener: (name: string) => void): () => void {
    this.unavailableListeners.add(listener);
    return () => this.unavailableListeners.delete(listener);
  }

  /** Forgets which services earlier sessions found disabled, so the next calls ask the site again. */
  async forgetUnavailableServices(): Promise<void> {
    this.unavailable.clear();
    await this.invalidateReadCaches();
    await this.writeCache();
  }

  async callBatch(requests: AjaxCall[]): Promise<OptionalAjaxBatchResult[]> {
    await this.ensureSession();
    return this.callBatchInternal(requests, true);
  }

  private async call(functionName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const [result] = await this.callBatchValues([{ methodname: functionName, args }]);
    return result;
  }

  private async callBatchValues(requests: AjaxCall[]): Promise<unknown[]> {
    const results = await this.callBatchInternal(requests, true);
    const missing = results.findIndex((result) => result === undefined);
    if (missing >= 0) {
      throw this.errors.api(`Moodle returned an incomplete AJAX batch response at index ${missing}.`, "incompletebatch");
    }
    const completeResults = results as AjaxBatchResult[];
    const failed = completeResults.find((result) => !result.ok);
    if (failed && !failed.ok) {
      throw failed.error;
    }
    return completeResults.map((result) => (result.ok ? result.data : undefined));
  }

  // Moodle stops a batch at its first failing function, so a service the site has
  // disabled would void every call queued behind it. Known-disabled functions are
  // answered locally and only the rest travel.
  private async callBatchInternal(requests: AjaxCall[], allowRetry: boolean): Promise<OptionalAjaxBatchResult[]> {
    const live = requests.map((request, index) => ({ request, index })).filter(({ request }) => !this.unavailable.has(request.methodname));
    if (live.length < requests.length) {
      const results = Array<OptionalAjaxBatchResult>(requests.length).fill(undefined);
      for (const [index, request] of requests.entries()) {
        if (live.some((entry) => entry.index === index)) continue;
        this.noteIfUnavailable(request.methodname);
        results[index] = { ok: false, error: this.errors.api(`${request.methodname} is disabled on this site.`, "servicenotavailable") };
      }
      if (live.length) {
        const sent = await this.callBatchInternal(live.map(({ request }) => request), allowRetry);
        for (const [position, { index }] of live.entries()) results[index] = sent[position];
      }
      return results;
    }
    const payload = requests.map((request, index) => ({ index, methodname: request.methodname, args: request.args ?? {} }));
    const sentGeneration = this.authGeneration;
    const sentCookie = this.cookie;
    const response = await fetchWithSession(`${this.baseUrl}${AJAX_SERVICE_PATH}?sesskey=${encodeURIComponent(this.sesskey ?? "")}&info=${requests.map((request) => request.methodname).join(",")}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${sentCookie.name}=${sentCookie.value}`,
      },
      body: JSON.stringify(payload),
    }, this.baseUrl, sentCookie, this.fetchImpl, this.extraCookies);
    if (isSiteLoginUrl(this.baseUrl, response.url)) {
      if (this.onLoginRequired && allowRetry) {
        await this.reauthenticate(sentGeneration);
        return this.callBatchInternal(requests, false);
      }
      await this.onSessionRejected?.(sentCookie);
      throw this.errors.api("Session expired", "servicerequireslogin");
    }
    const body = await response.json();
    const envelope = parseAjaxEnvelope(body);
    const results = Array<OptionalAjaxBatchResult>(requests.length).fill(undefined);
    for (const [position, item] of envelope.entries()) {
      const index = item.index ?? position;
      if (index >= requests.length || results[index] !== undefined) continue;
      results[index] = item.error
        ? {
          ok: false,
          error: this.errors.api(item.exception?.message ?? "Unknown API error", item.exception?.errorcode),
        }
        : { ok: true, data: item.data ?? item };
    }
    let learned = false;
    for (const [position, item] of envelope.entries()) {
      const name = requests[item.index ?? position]?.methodname;
      if (!name || !item.error || item.exception?.errorcode !== "servicenotavailable") continue;
      for (const listener of this.unavailableListeners) listener(name);
      if (this.unavailable.has(name)) continue;
      this.unavailable.add(name);
      learned = true;
    }
    if (learned) await this.writeCache();
    const hasLoginRequired = results.some((result) => result !== undefined && !result.ok && this.errors.isLoginRequired(result.error));
    if (hasLoginRequired) {
      if (allowRetry && this.onLoginRequired) {
        await this.reauthenticate(sentGeneration);
        return this.callBatchInternal(requests, false);
      }
      await this.onSessionRejected?.(sentCookie);
    }
    return results;
  }

  /** Whether the site is known to refuse name; telling the listeners it was gone around. */
  private noteIfUnavailable(name: string): boolean {
    if (!this.unavailable.has(name)) return false;
    for (const listener of this.unavailableListeners) listener(name);
    return true;
  }

  private async ensureSession(): Promise<void> {
    if (this.sesskey && this.userid) {
      return;
    }
    const startAuthGen = this.authGeneration;
    const html = await this.get(DASHBOARD_PATH);
    if (this.authGeneration !== startAuthGen) return;
    const context = parsePageContext(html, this.baseUrl);
    this.applyContext(context);
    await this.writeCache(startAuthGen, this.userid);
  }

  private async get(pathname: string, params: Record<string, string | number> = {}): Promise<string> {
    const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])).toString();
    return this.getAbsolute(`${this.baseUrl}${pathname}${query ? `?${query}` : ""}`);
  }

  private async getAbsolute(url: string): Promise<string> {
    return (await this.requestAbsolute(url)).text();
  }

  private async requestAbsoluteInternal(url: string, init: RequestInit, allowRetry: boolean, allowErrorStatus = false): Promise<Response> {
    const sentGeneration = this.authGeneration;
    const sentCookie = this.cookie;
    const response = await fetchWithSession(url, init, this.baseUrl, sentCookie, this.fetchImpl, this.extraCookies);
    if (isSiteLoginUrl(this.baseUrl, response.url)) {
      if (this.onLoginRequired && allowRetry) {
        await this.reauthenticate(sentGeneration);
        return this.requestAbsoluteInternal(url, init, false, allowErrorStatus);
      }
      await this.onSessionRejected?.(sentCookie);
      throw this.errors.api("Session expired", "servicerequireslogin");
    }
    if (!response.ok && !allowErrorStatus) {
      const context = `HTTP ${response.status} loading ${safeUrl(url)}`;
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("text/html") || contentType.includes("application/xhtml+xml")) {
        const moodleError = await response.text().then(parseMoodleErrorHtml).catch(() => null);
        if (moodleError) {
          throw this.errors.api(`${moodleError.message} (${context})`, moodleError.code);
        }
      }
      throw this.errors.api(context);
    }
    return response;
  }

  private async getCoursesTimeline(): Promise<Course[]> {
    const courses: unknown[] = [];
    let offset = 0;
    while (true) {
      const data = await this.call(FUNC_GET_COURSES_BY_TIMELINE, { classification: "all", limit: 100, offset });
      if (!isRecord(data) || !Array.isArray(data.courses) || !data.courses.length) {
        break;
      }
      courses.push(...data.courses);
      const nextOffset = typeof data.nextoffset === "number" ? data.nextoffset : offset;
      if (nextOffset <= offset || data.courses.length < 100) {
        break;
      }
      offset = nextOffset;
    }
    return parseCourses(courses);
  }

  private async findActivity(activityId: number, courseId?: number): Promise<Activity> {
    if (courseId !== undefined) {
      const activity = (await this.getActivities(courseId)).find((item) => item.id === activityId);
      if (activity) return { ...activity, course_id: courseId };
      throw this.errors.notFound(`Activity ${activityId} was not found in course ${courseId}.`);
    }

    let unresolved = (await this.getCourses()).map((course) => course.id);
    // Check any already-loaded course contents in memory before hitting the network.
    const uncached: number[] = [];
    const now = this.now();
    for (const id of unresolved) {
      const cached = this.contentsCache.get(id);
      if (!cached || now - cached.at > this.cacheTtlMs) {
        uncached.push(id);
        continue;
      }
      try {
        const sections = await cached.sections;
        const found = sections.flatMap((section) => section.activities).find((item) => item.id === activityId);
        if (found) return { ...found, course_id: id };
      } catch {
        uncached.push(id);
      }
    }
    unresolved = uncached;
    let lastError: unknown;
    let searchedCourses = 0;

    const stateFallbacks: number[] = [];
    for (const courseIds of chunks(unresolved, ACTIVITY_SEARCH_BATCH_SIZE)) {
      const results = await this.callBatch(
        courseIds.map((id) => ({ methodname: FUNC_GET_COURSE_CONTENTS, args: { courseid: id } })),
      );
      for (const [index, id] of courseIds.entries()) {
        const result = results[index];
        if (!result?.ok) {
          if (!result) {
            stateFallbacks.push(id);
          } else if (this.errors.isLoginRequired(result.error)) {
            throw result.error;
          } else {
            lastError = result.error;
            if (result.error.moodleErrorCode === "servicenotavailable") stateFallbacks.push(id);
          }
          continue;
        }
        searchedCourses += 1;
        const activity = parseCourseContents(result.data)
          .flatMap((section) => section.activities)
          .find((item) => item.id === activityId);
        if (activity) return { ...activity, course_id: id };
      }
    }

    const htmlFallbacks: number[] = [];
    unresolved = stateFallbacks;
    for (const courseIds of chunks(unresolved, ACTIVITY_SEARCH_BATCH_SIZE)) {
      const results = await this.callBatch(
        courseIds.map((id) => ({ methodname: FUNC_GET_COURSE_FORMAT_STATE, args: { courseid: id } })),
      );
      for (const [index, id] of courseIds.entries()) {
        const result = results[index];
        if (!result?.ok) {
          if (!result) {
            htmlFallbacks.push(id);
          } else if (this.errors.isLoginRequired(result.error)) {
            throw result.error;
          } else {
            lastError = result.error;
            if (result.error.moodleErrorCode === "servicenotavailable") htmlFallbacks.push(id);
          }
          continue;
        }
        const sections = parseCourseFormatState(result.data, this.baseUrl);
        if (!sections.length) {
          htmlFallbacks.push(id);
          continue;
        }
        searchedCourses += 1;
        const activity = sections.flatMap((section) => section.activities)
          .find((item) => item.id === activityId);
        if (activity) return { ...activity, course_id: id };
      }
    }

    if (htmlFallbacks.length) {
      let found: Activity | undefined;
      let loginError: unknown;
      let next = 0;
      const workerCount = Math.min(6, htmlFallbacks.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (!found && !loginError && next < htmlFallbacks.length) {
          const id = htmlFallbacks[next++]!;
          try {
            const activity = (await this.scrapeCourseContents(
              id,
              await this.get(COURSE_PATH, { id }),
            )).flatMap((section) => section.activities).find((item) => item.id === activityId);
            searchedCourses += 1;
            if (activity && !found) found = { ...activity, course_id: id };
          } catch (error) {
            if (this.errors.isLoginRequired(error)) {
              loginError = error;
              return;
            }
            lastError = error;
          }
        }
      }));
      if (loginError) throw loginError;
      if (found) return found;
    }
    if (!searchedCourses && lastError) throw lastError;
    throw this.errors.notFound(`Activity ${activityId} was not found in the authenticated user's courses.`);
  }

  private async scrapeCourseContents(courseId: number, rootHtml: string): Promise<Section[]> {
    const root = parseMainHtml(rootHtml);
    const extraSections = parseCourseSectionNumbers(rootHtml, courseId).filter((section) => section !== 0);
    const extraPages = extraSections.length
      ? await mapLimit(extraSections, 6, (section) => this.get(COURSE_PATH, { id: courseId, section }))
      : [];
    const seen = new Set<string>();
    const sections: Section[] = [];
    const collect = (parsed: Section[]) => {
      for (const section of parsed) {
        // Section 0 has no number to key on; its id and another section's number are
        // different namespaces, and on a young site they collide (id 1, section 1).
        const key = section.id ? `id:${section.id}` : `number:${section.section}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        sections.push(section);
      }
    };
    collect(parseCourseContentsHtml(root, this.baseUrl));
    for (const html of extraPages) {
      collect(parseCourseContentsHtml(html, this.baseUrl));
    }
    return sections;
  }

  private reauthenticate(sentGeneration: number): Promise<void> {
    // The request was sent with a session that has since been replaced, so retrying is enough.
    if (sentGeneration !== this.authGeneration) return Promise.resolve();
    if (!this.reauthInFlight) {
      const pending = this.performReauthentication().finally(() => {
        if (this.reauthInFlight === pending) this.reauthInFlight = undefined;
      });
      this.reauthInFlight = pending;
    }
    return this.reauthInFlight;
  }

  private async performReauthentication(): Promise<void> {
    if (!this.onLoginRequired) {
      throw this.errors.api("Session expired", "servicerequireslogin");
    }
    await this.clearSessionCache?.();
    const auth = await this.onLoginRequired();
    // Advance session & cache generations synchronously before publishing the new identity
    // so in-flight reads from the previous session discard any stale cache or snapshot writes.
    this.authGeneration += 1;
    const nextAuthGen = this.authGeneration;
    this.cookie = auth.cookie;
    if (auth.extraCookies) this.extraCookies = auth.extraCookies;
    this.applyContext(auth.pageContext);
    this.siteInfoCache = undefined;
    this.labels = undefined;
    this.resolvedLabels = undefined;
    this.calendarGregorian = undefined;
    this.clearInMemoryCaches();
    // Schedule disk invalidation synchronously before awaiting so any concurrent
    // same-user read waits for stale disk entries to be cleared first.
    await this.invalidateDiskReadCache();
    await this.writeCache(nextAuthGen, this.userid);
  }

  private applyContext(context: PageContext): void {
    this.sesskey = context.sesskey;
    this.userid = context.user_info.userid;
    this.userInfo = context.user_info;
  }

  private async writeCache(expectedAuthGen?: number, expectedUserId?: number | null): Promise<void> {
    if (expectedAuthGen !== undefined && this.authGeneration !== expectedAuthGen) return;
    if (expectedUserId !== undefined && expectedUserId !== null && this.userid !== expectedUserId) return;
    if (this.writeSessionCache && this.sesskey && this.userid) {
      try {
        await this.writeSessionCache({
          baseUrl: this.baseUrl,
          cookieName: this.cookie.name,
          cookieSource: this.cookie.source,
          cookieValue: this.cookie.value,
          sesskey: this.sesskey,
          userid: this.userid,
          ...(this.unavailable.size ? { unavailable: [...this.unavailable].sort() } : {}),
          ...(this.userInfo?.fullname ? { user: this.userInfo } : {}),
          ...(this.resolvedLabels ? { siteLabels: this.resolvedLabels } : {}),
          ...(this.resolvedCourses ? { coursesCache: this.resolvedCourses } : {}),
        });
      } catch {
        return;
      }
    }
  }
}

export function createMoodleClientCore(
  baseUrl: string,
  options: MoodleClientCoreOptions | string,
): MoodleClientCore {
  return new MoodleClientCore(baseUrl, options);
}

function placeholderUserInfo(baseUrl: string, userid: number): UserInfo {
  return {
    userid,
    username: "",
    fullname: "",
    sitename: "",
    siteurl: baseUrl,
    lang: "",
  };
}

function queryMatches(text: string, query: string): boolean {
  const haystack = text.toLowerCase().split(/\s+/).join(" ");
  const needle = query.toLowerCase().split(/\s+/).join(" ");
  return needle ? haystack.includes(needle) || needle.split(" ").every((token) => haystack.includes(token)) : true;
}

function parseTodoPayload(value: unknown): TodoItem[] {
  return parseTodoItems(isRecord(value) && Array.isArray(value.events) ? value.events : []);
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : "Unknown Moodle error";
}

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isLoginErrorCode(code: string | undefined): boolean {
  return ["servicerequireslogin", "sitepolicynotagreed"].includes(code ?? "");
}

function safeUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/(?:auth|credential|key|secret|sess|signature|token)/iu.test(key)) {
        url.searchParams.delete(key);
      }
    }
    return url.toString();
  } catch {
    return "the requested Moodle URL";
  }
}
