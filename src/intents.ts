import type { Course, Overview } from "./models.js";
import { mapLimit } from "./concurrency.js";
import { MoodleGatewayError, type MoodleGateway } from "./mcp/gateway.js";
import { intentContracts, type ToolName } from "./intent-contract.js";
import { currentSection, ReferenceError, resolveSection, resolveUnit, searchSections, sectionLabels, sectionTree, splitUnitPhrase, tokensMatch, withChildSections, type SearchMatch } from "./resolve.js";
import { activityRow, compactFileEntry, dueRow, isoTime, itemRow, postRow, stripEmpty, timezoneFor, unitRow } from "./results.js";
import { hasGrade, pageGradeReports } from "./grades.js";
import { isSiteUrl } from "./site-root.js";

// Bounded sliding-window fan-out so slow Moodle units never stall faster ones.
const inParallel = mapLimit;

type CourseDetail = Awaited<ReturnType<MoodleGateway["getCourse"]>>;

export type IntentService = ReturnType<typeof createIntentService>;

export function createIntentService(gateway: MoodleGateway, now = () => Date.now()) {
  // Cache only within one request/CLI invocation; long-lived MCP servers create a fresh service per call.
  let coursesPromise: Promise<Course[]> | undefined;
  let userPromise: ReturnType<MoodleGateway["getUser"]> | undefined;
  const courses = () => coursesPromise ??= gateway.listCourses();
  const details = new Map<number, Promise<CourseDetail>>();
  // One screen asks for the same unit several times; one fetch per unit is enough.
  const courseDetail = (courseId: number) => {
    const pending = details.get(courseId) ?? gateway.getCourse({ courseId });
    details.set(courseId, pending);
    return pending;
  };
  const user = () => userPromise ??= gateway.getUser();
  const timezone = async () => timezoneFor((await user()).timezone).timezone;
  const course = async (ref: string | number) => {
    if (String(ref).includes("://")) {
      const url = new URL(String(ref));
      if (!isSiteUrl((await user()).siteurl, url)) throw new ReferenceError("not_found", "The URL belongs to a different Moodle site.", []);
    }
    return resolveUnit(ref, await courses());
  };
  const selected = async (ref?: string | number) => ref === undefined ? courses() : [await course(ref)];
  const overview = async (days: number): Promise<Overview> => gateway.getOverview({ todoDays: days, todoLimit: Number.MAX_SAFE_INTEGER, alertsLimit: 1 });
  // One unit's deadlines: the per-course calendar when the gateway offers it, else the whole timeline filtered.
  const unitDeadlines = async (unitId: number, days: number) => gateway.getDue ? gateway.getDue(days, unitId) : (await overview(days)).todo.filter(t => t.course_id === unitId);
  const compactCurrent = (sections: CourseDetail["sections"]) => {
    const current = currentSection(sections);
    return current ? { id: current.id, name: sectionLabels(sections).get(current.id) } : undefined;
  };

  async function find(query: string, ref?: string | number, types?: string[], threads = true): Promise<SearchMatch[]> {
    const units = await selected(ref);
    const rows: SearchMatch[] = [];
    for (const [index, { sections }] of (await inParallel(units, 6, c => courseDetail(c.id))).entries()) {
      rows.push(...searchSections(units[index], sections, query === "*" ? "" : query));
    }
    // Thread subjects are a fallback to avoid a forum crawl for ordinary file/activity queries.
    if (!rows.length && threads && (!types || types.includes("thread"))) {
      const unitForums = await inParallel(units, 6, async c => ({ c, forums: await gateway.listForums({ courseId: c.id }) }));
      const pairs = unitForums.flatMap(({ c, forums }) => forums.map(forum => ({ c, forum })));
      const threadBatches = await inParallel(pairs, 6, async ({ c, forum }) => ({
        c,
        threads: await gateway.listThreads?.(forum.id) ?? [],
      }));
      for (const { c, threads: forumThreads } of threadBatches) {
        const unitCode = c.shortname || c.fullname;
        for (const thread of forumThreads) {
          if (tokensMatch(thread.subject, query)) rows.push({ id: thread.id, name: thread.subject, type: "thread", unit_id: c.id, unit_code: unitCode, section_id: 0, section: "", score: 50 });
        }
      }
    }
    const filtered = types?.length ? rows.filter(r => types.includes(r.type ?? "")) : rows;
    const useful = filtered.filter(r => r.score > 1);
    return (useful.length ? useful : filtered).sort((a, b) => b.score - a.score || a.id - b.id);
  }

  async function resolveItem(ref: string | number): Promise<number> {
    const raw = String(ref).trim();
    if (/^\d+$/u.test(raw)) return Number(raw);
    if (raw.includes("://")) {
      const url = new URL(raw);
      if (!isSiteUrl((await user()).siteurl, url) || !/\/mod\/[^/]+\/view.php$/u.test(url.pathname)) throw new ReferenceError("not_found", "Use an activity URL from the configured Moodle site.", []);
      const id = Number(url.searchParams.get("id"));
      if (Number.isSafeInteger(id) && id > 0) return id;
      throw new ReferenceError("not_found", "The activity URL has no valid id.", []);
    }
    const parsed = splitUnitPhrase(raw, await courses());
    // Items are activities; a miss must not trigger the discussion-subject crawl.
    const matches = (await find(parsed?.query || raw, parsed?.course.id, undefined, false)).filter(r => r.type !== "section");
    // An item named exactly what was typed wins over ones that merely contain the words.
    const exact = matches.filter(m => m.score === 100);
    if (matches.length === 1 || exact.length === 1) return (exact[0] ?? matches[0]).id;
    throw new ReferenceError(matches.length ? "ambiguous" : "not_found", `${matches.length ? "Several items match" : "No item matches"} '${raw}'.`, matches.map(({ id, name, type, unit_code }) => ({ id, name, type, code: unit_code })));
  }

  async function run(name: ToolName, args: Record<string, unknown> = {}, options?: { parsed?: boolean }): Promise<Record<string, unknown>> {
    const input = (options?.parsed ? args : intentContracts[name].input.parse(args)) as Record<string, unknown>;
    const ref = input.unit as string | number | undefined;
    const limit = Number(input.limit ?? 20);
    let result: unknown;
    switch (name) {
      case "messages": {
        if (!gateway.getConversations) throw new ReferenceError("not_found", "This gateway cannot read messages.", []);
        const [conversations, tz] = await Promise.all([gateway.getConversations(limit, Number(input.offset)), timezone()]);
        result = { timezone: tz, conversations, returned: conversations.length, offset: Number(input.offset) }; break;
      }
      case "conversation": {
        if (!gateway.getConversation) throw new ReferenceError("not_found", "This gateway cannot read messages.", []);
        const [conversation, tz] = await Promise.all([gateway.getConversation(Number(input.conversation_id), limit, Number(input.offset)), timezone()]);
        result = { timezone: tz, conversation }; break;
      }
      case "calendar": {
        if (!gateway.getCalendar) throw new ReferenceError("not_found", "This gateway cannot read the calendar.", []);
        const tzPromise = timezone();
        const courseId = ref === undefined ? undefined : (await course(ref)).id;
        const [events, tz] = await Promise.all([gateway.getCalendar(Number(input.days), courseId), tzPromise]);
        const offset = Number(input.offset ?? 0);
        const page = events.slice(offset, offset + limit);
        const paginated = offset > 0 || events.length > limit;
        result = {
          timezone: tz,
          events: page,
          total: events.length,
          ...(paginated ? { offset, has_more: offset + page.length < events.length } : {}),
        };
        break;
      }
      case "units": { const [rows, tz] = await Promise.all([courses(), timezone()]); result = { units: rows.slice(0, limit).map(c => unitRow(c, tz)), total: rows.length }; break; }
      case "unit": {
        const tzPromise = timezone();
        const c = await course(ref!);
        const [{ sections }, tz] = await Promise.all([courseDetail(c.id), tzPromise]);
        const chosen = input.section !== undefined ? resolveSection(input.section as string | number, sections) : undefined;
        // The index lists what the course page shows at the top level, counting nested
        // children in their parent; a chosen section brings its children, whose labels
        // name the parent because nested formats repeat child names in every week.
        const labels = sectionLabels(sections);
        const offset = Number(input.offset ?? 0);
        const pageLimit = input.limit !== undefined ? Number(input.limit) : undefined;
        const rows = chosen
          ? withChildSections(chosen.section, sections).map(s => ({ s, count: s.activities.length }))
          : sectionTree(sections).map(({ section, children }) => ({ s: section, count: [section, ...children].reduce((n, x) => n + x.activities.length, 0) }));
        if (!chosen) {
          const pageRows = pageLimit !== undefined || offset > 0
            ? rows.slice(offset, pageLimit !== undefined ? offset + pageLimit : undefined)
            : rows;
          const paginated = offset > 0 || pageRows.length < rows.length;
          result = {
            unit: { ...unitRow(c, tz), current_section: compactCurrent(sections) },
            sections: pageRows.map(({ s, count }) => ({ id: s.id, name: labels.get(s.id), activity_count: count, hidden: s.visible === false ? true : undefined })),
            total: rows.length,
            ...(paginated ? { offset, has_more: offset + pageRows.length < rows.length } : {}),
          };
          break;
        }
        const paginateActivities = pageLimit !== undefined || offset > 0;
        let seenActivities = 0;
        let emittedActivities = 0;
        let totalActivities = 0;
        const mappedSections = rows.map(({ s, count }) => {
          const allActivities = s.activities.filter(a => a.modname !== "label").map(a => activityRow(a, s));
          totalActivities += allActivities.length;
          let activities = allActivities;
          if (paginateActivities) {
            const start = Math.max(0, offset - seenActivities);
            const remaining = pageLimit !== undefined ? Math.max(0, pageLimit - emittedActivities) : allActivities.length;
            activities = start < allActivities.length && remaining > 0 ? allActivities.slice(start, start + remaining) : [];
            seenActivities += allActivities.length;
            emittedActivities += activities.length;
          }
          return {
            id: s.id,
            name: labels.get(s.id),
            activity_count: count,
            hidden: s.visible === false ? true : undefined,
            positional: chosen.positional,
            activities,
          };
        });
        result = {
          unit: { ...unitRow(c, tz), current_section: compactCurrent(sections) },
          sections: mappedSections,
          total: rows.length,
          ...(paginateActivities ? { offset, has_more: offset + emittedActivities < totalActivities } : {}),
        };
        break;
      }
      case "find": { const rows = await find(String(input.query), ref, input.types as string[] | undefined); result = { results: rows.slice(0, limit).map(({ activity, ...row }) => ({ ...row, files: activity?.file_entries?.map(compactFileEntry) })), total: rows.length }; break; }
      case "item": {
        const id = await resolveItem(input.ref as string | number);
        const activity = await gateway.getActivity({ activityId: id });
        const threads = activity.type === "forum" ? await gateway.listThreads?.(id) : undefined;
        let due: Record<string, unknown> = {};
        if (["assign", "quiz"].includes(activity.type)) {
          const existingDueAt = (activity as { due_at?: string | number }).due_at;
          if (existingDueAt) {
            const epoch = typeof existingDueAt === "number" ? existingDueAt : Date.parse(existingDueAt) / 1000;
            if (Number.isFinite(epoch) && epoch > 0) due = { due: isoTime(epoch, await timezone()) };
          } else {
            const unitId = (activity as { course_id?: number }).course_id;
            const [todo, tz] = await Promise.all([
              (unitId ? unitDeadlines(unitId, 365) : overview(365).then(o => o.todo)).catch(() => []),
              timezone().catch(() => "UTC"),
            ]);
            const dates = todo.filter(t => dueRow(t, []).activity_id === id);
            if (dates.length === 1) due = { due_at: dates[0].due_at, due: isoTime(dates[0].due_at, tz) };
          }
        }
        const maxChars = input.max_chars !== undefined ? Number(input.max_chars) : undefined;
        const offset = Number(input.offset ?? 0);
        const projected = { ...itemRow(activity), ...due } as Record<string, unknown>;
        const shouldSlice = maxChars !== undefined || offset > 0;
        const textField = shouldSlice
          ? typeof projected.content_text === "string" && projected.content_text.length
            ? "content_text"
            : typeof projected.description === "string" && (offset > 0 || (maxChars !== undefined && projected.description.length > maxChars))
              ? "description"
              : undefined
          : undefined;
        if (textField) {
          const full = projected[textField] as string;
          if (offset > 0 || (maxChars !== undefined && full.length > maxChars)) {
            const end = maxChars !== undefined ? offset + maxChars : full.length;
            projected[textField] = full.slice(offset, end);
            projected.content_total_chars = full.length;
            if (offset > 0) projected.content_offset = offset;
            if (end < full.length) projected.content_truncated = true;
          }
        }
        result = { item: projected, threads: threads?.slice(0, 20).map(t => ({ id: t.id, name: t.subject })), total: threads?.length };
        break;
      }
      case "attempt": {
        if (!gateway.getQuizAttempt) throw new ReferenceError("not_found", "This gateway cannot read quiz attempts.", []);
        const raw = String(input.attempt);
        const id = raw.includes("://") ? Number(new URL(raw).searchParams.get("attempt")) : Number(raw);
        if (!Number.isInteger(id) || id <= 0) throw new ReferenceError("not_found", "Use a quiz attempt id or a review URL with ?attempt=.", []);
        const { course_id, questions, ...attempt } = await gateway.getQuizAttempt(id);
        result = { attempt: { ...attempt, unit_id: course_id || undefined, questions } };
        break;
      }
      case "home": case "due": {
        const data: Overview = name === "due" && gateway.getDue
          ? await Promise.all([user(), courses(), gateway.getDue(Number(input.days))]).then(([u, c, todo]): Overview => ({ user: u, courses: c, todo, errors: [] }))
          : await overview(Number(input.days));
        const tz = timezoneFor(data.user?.timezone);
        const target = ref === undefined ? undefined : await course(ref);
        const todos = data.todo.filter(t => target === undefined || t.course_id === target.id);
        const due = todos.slice(0, name === "home" ? 5 : limit).map(t => dueRow(t, data.courses, tz.timezone));
        if (name === "due") { if (data.errors.length) throw new Error("Moodle could not load the complete deadline list."); result = { due, total: todos.length }; break; }
        const errors = [...data.errors];
        const units = await inParallel(data.courses, 6, async c => {
          try { return { id: c.id, code: c.shortname, name: c.fullname, current_section: compactCurrent((await courseDetail(c.id)).sections) }; }
          catch { errors.push(`Could not load sections for unit ${c.id}.`); return { id: c.id, code: c.shortname, name: c.fullname }; }
        });
        const unread = Object.fromEntries(Object.entries(data.alerts ?? {}).filter(([, v]) => typeof v === "number" && v > 0));
        // The dashboard lists events by name; descriptions belong to the calendar intent.
        result = { home: { today: isoTime(now() / 1000, tz.timezone)!.slice(0, 10), ...tz, name: data.user?.fullname, siteurl: data.user?.siteurl, units, due, total: todos.length, calendar: data.calendar?.map(({ description: _, ...event }) => event), unread, errors } };
        break;
      }
      case "grades": {
        const units = await selected(ref);
        const mode = input.graded_only ? "graded" : input.mode;
        const types = input.types as string[] | undefined;
        const reports = await inParallel(units, 6, async c => {
          const g = await gateway.getGrades({ courseId: c.id });
          const scoped = g.items.filter(i => !types?.length || types.includes(i.modname));
          const graded = scoped.filter(i => hasGrade(i.grade)).length;
          const items = scoped.filter(i => mode === "all" || input.include_ungraded || hasGrade(i.grade));
          return { c, summary: { unit_id: c.id, code: c.shortname || c.fullname, graded, ungraded: scoped.length - graded, total: scoped.length, total_grade: g.total_grade, total_range: g.total_range, total_percentage: g.total_percentage }, items };
        });
        if (mode === "summary") {
          result = { grades: reports.map(r => r.summary), total: units.length, mode }; break;
        }
        const { pages, ...pagination } = pageGradeReports(reports, limit, Number(input.offset));
        const needsDue = pages.some(r => r.items.some(i => !hasGrade(i.grade)));
        const tzPromise = needsDue ? timezone() : Promise.resolve("UTC");
        const rows = await inParallel(pages, 6, async r => {
          const todo = r.items.some(i => !hasGrade(i.grade)) ? await unitDeadlines(r.c.id, 365) : [];
          const tz = await tzPromise;
          const items = r.items.map(i => {
            const matches = todo.filter(t => (t.activity_name || t.name) === i.name);
            const due = matches.length === 1 && !hasGrade(i.grade) ? matches[0].due_at : undefined;
            return { ...i, type: i.modname, id: i.cmid, feedback: input.include_feedback ? i.feedback : undefined, due_at: due, due: isoTime(due, tz) };
          });
          return { ...r.summary, items };
        });
        result = { grades: rows, total: units.length, mode, ...pagination }; break;
      }
      case "news": {
        const tzPromise = timezone();
        let units: Course[];
        let rawForums: Awaited<ReturnType<NonNullable<MoodleGateway["listNewsForums"]>>>;
        let tz: string;
        if (ref === undefined) {
          [units, rawForums, tz] = await Promise.all([
            courses(),
            gateway.listNewsForums?.(undefined) ?? Promise.resolve([]),
            tzPromise,
          ]);
        } else {
          const c = await course(ref);
          units = [c];
          [rawForums, tz] = await Promise.all([
            gateway.listNewsForums?.(c.id) ?? Promise.resolve([]),
            tzPromise,
          ]);
        }
        const byUnit = new Map(units.map(c => [c.id, c]));
        // One forum listing call covers every unit; the site answers with an array.
        const forums = rawForums.filter(f => byUnit.has(f.course_id));
        const listings = (await inParallel(forums, 6, async forum => ({ c: byUnit.get(forum.course_id)!, forum, threads: await gateway.listThreads?.(forum.id) ?? [] }))).filter(l => l.threads.length);
        const total = listings.reduce((sum, listing) => sum + listing.threads.length, 0);
        // Forum views are newest first. Read one head per forum, then always take the
        // newest head and advance only that forum, so a page costs about forums + limit
        // thread reads instead of forums × limit. A pinned old thread delays its forum
        // by one step, which is acceptable.
        const load = async (listing: typeof listings[number], index: number) => {
          const t = listing.threads[index];
          const thread = await gateway.getThread({ discussionId: t.id });
          const first = [...thread.posts].sort((a, b) => a.time_created - b.time_created)[0];
          return { time: first?.time_created ?? 0, row: { id: t.id, name: t.subject, unit_id: listing.c.id, unit_code: listing.c.shortname || listing.c.fullname, forum_id: listing.forum.id, post: first ? postRow(first, t.subject, tz) : undefined } };
        };
        const cursors = listings.map(() => 0);
        const heads: Array<Awaited<ReturnType<typeof load>> | undefined> = await inParallel(listings, 6, l => load(l, 0));
        const rows: Array<Awaited<ReturnType<typeof load>>["row"]> = [];
        while (rows.length < limit) {
          let best = -1;
          for (let i = 0; i < heads.length; i++) if (heads[i] && (best < 0 || heads[i]!.time > heads[best]!.time)) best = i;
          if (best < 0) break;
          rows.push(heads[best]!.row);
          cursors[best] += 1;
          heads[best] = cursors[best] < listings[best].threads.length ? await load(listings[best], cursors[best]) : undefined;
        }
        result = { news: rows, total }; break;
      }
      case "thread": {
        const [thread, tz] = await Promise.all([gateway.getThread({ discussionId: Number(input.discussion_id) }), timezone()]);
        result = { thread: { id: thread.id, name: thread.subject, unit_id: thread.course_id, forum_id: thread.forum_id, url: thread.url, posts: thread.posts.slice(Number(input.offset), Number(input.offset) + limit).map(p => postRow(p, thread.subject, tz)), posts_total: thread.posts.length, offset: input.offset } }; break;
      }
      case "search_forums": {
        const unitId = ref === undefined ? input.courseId as number | undefined : (await course(ref)).id;
        const [rows, units] = await Promise.all([
          gateway.searchForums({ query: String(input.query), courseId: unitId, forumId: input.forumId as number | undefined, includePostText: true, titlesOnly: Boolean(input.titlesOnly), unreadOnly: Boolean(input.unreadOnly), sortBy: input.sortBy as "relevance" | "recent", maxForums: Number(input.maxForums), maxDiscussionsPerForum: Number(input.maxDiscussionsPerForum), limit: Number.MAX_SAFE_INTEGER }),
          courses(),
        ]);
        const page = rows.slice(0, limit);
        result = { results: page.map(r => ({ unit_id: r.course_id, forum_id: r.forum_id, discussion_id: r.discussion_id, name: r.discussion_subject, post_id: r.post_id, snippet: input.includePostText ? r.snippet : undefined, url: r.url, time_created: r.time_created })), total: rows.length, forums: Object.fromEntries(page.map(r => [r.forum_id, r.forum_name])), units: Object.fromEntries(page.map(r => [r.course_id, units.find(c => c.id === r.course_id)?.shortname || r.course_name])), scope: { max_forums: input.maxForums, max_discussions_per_forum: input.maxDiscussionsPerForum } }; break;
      }
      case "file": {
        const source = await fileSource(input.ref as string | number);
        const file = await gateway.getFile({ source });
        result = { file: { name: file.name, mime_type: file.mimeType, bytes: file.bytes, uri: file.uri } }; break;
      }
      case "submit": {
        if (!gateway.submitAssignment) throw new MoodleGatewayError("MOODLE_TOOL_UNAVAILABLE", "Submitting needs local files; run moodle submit or the local MCP server on the machine that holds them.");
        const activityId = await resolveItem(input.ref as string | number);
        result = { submission: await gateway.submitAssignment({ activityId, files: input.files as string[], ...(typeof input.text === "string" ? { text: input.text } : {}), ...(typeof input.text_file === "string" ? { textFile: input.text_file } : {}), final: Boolean(input.final), replace: Boolean(input.replace), acceptStatement: Boolean(input.accept_statement), dryRun: Boolean(input.dry_run) }) };
        break;
      }
    }
    return intentContracts[name].output.parse(stripEmpty(result)) as Record<string, unknown>;
  }
  async function fileSource(ref: string | number): Promise<string | number> {
    return String(ref).includes("://") ? ref : resolveItem(ref);
  }
  const sections = async (unitId: number) => (await courseDetail(unitId)).sections;
  return { run, resolveItem, fileSource, find, sections };
}
