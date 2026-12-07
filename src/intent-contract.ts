import type { Intent } from "@bunizao/cli-kit/intents";
import { z } from "zod";
import { normalizeGradeType } from "./parsers.js";
import { humanDescription, intentDescription, intentMeta, intents, type ToolName } from "./intent-meta.js";

export { humanDescription, intentDescription, intents, type ToolName };

function buildShared() {
  const s = z.string().optional();
  const n = z.number().optional();
  const id = z.number().int();
  const ref = z.union([z.string().trim().min(1).max(2048), z.number().int().positive()]);
  const limit = z.number().int().min(1).max(200).default(20);
  const fields = (keys: string[]) => Object.fromEntries(keys.map(key => [key, s]));
  const file = z.object({ name: s, url: s, requires_authentication: z.boolean().optional() });
  const activityFields = { id, name: s, type: s, unit_id: n, section_id: n, hidden: z.boolean().optional(), completion: n, available: z.boolean().optional(), availability_reason: s, due: s, due_at: n, files: z.array(file).optional() };
  const activityListSchema = z.object({ ...activityFields, section: s, unit_code: s, description: s });
  const criterion = z.object({ name: s, level: s, score: s, remark: s });
  const attemptSummary = { id, status: s, started: s, completed: s, duration: s, marks: s, grade: s };
  const question = z.object({ number: id, type: s, state: s, mark: s, text: s, response: s, correct: s, feedback: s });
  const activitySchema = z.object({ ...activityFields, ...fields(["url", "target_url", "section", "unit_code", "description", "submission_status", "grading_status", "grade", "graded_on", "graded_by", "feedback_comments", "due_pretty", "opens_pretty", "closes_pretty", "attempts_allowed", "time_limit", "availability", "time_remaining", "content_text"]), content_truncated: z.boolean().optional(), content_total_chars: n, content_offset: n, due_at: z.union([z.string(), z.number()]).optional(), extension_due: s, cutoff: s, cutoff_at: s, submission_state: z.enum(["new", "draft", "submitted"]).optional(), submission: z.object({ text: s, text_html: s, links: z.array(z.object({ text: s, url: s })).optional(), files: z.array(file).optional(), comments: z.array(z.object({ author: s, text: s, time: s })).optional() }).optional(), feedback: z.object({ comments: s, files: z.array(file).optional(), criteria: z.array(criterion).optional() }).optional(), limits: z.object({ max_bytes: n, max_files: n, accepted_types: z.array(z.string()).optional() }).optional(), criteria: z.array(criterion).optional(), attempts: z.array(z.object({ ...attemptSummary, number: id })).optional(), files: z.array(file).optional(), media: z.array(z.object({ id: s, title: z.string(), url: z.string(), captions: z.array(z.object({ url: z.string(), language: s })).optional() })).optional() });
  const sectionSchema = z.object({ id, name: s, activity_count: id, hidden: z.boolean().optional(), positional: z.boolean().optional(), activities: z.array(activityListSchema).optional() });
  const current = z.object({ id, name: s });
  const unitSchema = z.object({ id, code: s, name: s, start: s, end: s, start_at: n, end_at: n, hidden: z.boolean().optional(), current_section: current.optional() });
  const dueSchema = z.object({ id, activity_id: n, name: s, type: s, unit_id: id, unit_code: s, event: s, due: s, due_at: id, actionable: z.boolean().optional(), status: s });
  const counts = z.object(Object.fromEntries(["notification_count", "unread_notification_count", "starred_message_count", "direct_message_count", "group_message_count", "self_message_count", "unread_starred_message_count", "unread_direct_message_count", "unread_group_message_count", "unread_self_message_count"].map(key => [key, n])));
  const postSchema = z.object({ id, parent_id: n, name: s, author: z.object({ id, name: s }), time_created: id, created: s, message_text: s, links: z.array(z.object({ text: s, url: s })).optional(), attachments: z.array(z.object({ name: z.string(), size: id, url: z.string() })).optional() });
  const gradeSchema = z.object({ unit_id: id, code: s, graded: id, ungraded: id, total: id, total_grade: s, total_range: s, total_percentage: s, items: z.array(z.object({ id: n, name: s, type: s, grade: s, range: s, percentage: s, weight: s, contribution: s, feedback: s, status: s, due: s, due_at: n })).optional() });
  const searchSchema = z.object({ unit_id: id, forum_id: id, discussion_id: id, name: s, post_id: id, snippet: s, time_created: n, created: s, url: s });
  const submissionFile = z.object({ name: z.string(), bytes: n, url: s });
  const receiptSchema = z.object({ id, name: s, unit_id: n, url: s, action: z.enum(["planned", "saved", "submitted"]), draft_stage: z.boolean().optional(), group: s, awaiting: z.array(z.string()).optional(), submission_status: s, submission_state: z.enum(["new", "draft", "submitted"]).optional(), text: s, grading_status: s, due: s, time_remaining: s, last_modified: s, statement: s, statement_accepted: z.boolean().optional(), statement_pending: z.boolean().optional(), files: z.array(submissionFile).optional(), uploads: z.array(z.object({ name: z.string(), bytes: id, path: s })).optional(), removed: z.array(z.string()).optional(), limits: z.object({ max_bytes: n, max_files: n, area_max_bytes: n, accepted_types: z.array(z.string()).optional() }).optional(), checked_at: z.string() });
  const input = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
  const list = <K extends string, V extends z.ZodType>(key: K, value: V) => z.object({ [key]: z.array(value).optional(), total: id });
  const messageMember = z.object({ id, name: s });
  const conversationMessage = z.object({ id, sender_id: id, text: s, created_at: id });
  const calendarEvent = z.object({ id, name: s, description: s, starts_at: id, duration: id, event_type: s, course_id: id, course_name: s, location: s, url: s });
  return { s, n, id, ref, limit, file, activityFields, activityListSchema, criterion, attemptSummary, question, activitySchema, sectionSchema, current, unitSchema, dueSchema, counts, postSchema, gradeSchema, searchSchema, submissionFile, receiptSchema, messageMember, conversationMessage, calendarEvent, input, list };
}

type SharedSchemas = ReturnType<typeof buildShared>;
let shared: SharedSchemas | undefined;

function getShared(): SharedSchemas {
  return (shared ??= buildShared());
}

// Lazily construct the activity schema on first parse/access to keep module load free of Zod work.
export const activitySchema: SharedSchemas["activitySchema"] = new Proxy({} as SharedSchemas["activitySchema"], {
  get(_target, prop) {
    const real = getShared().activitySchema as unknown as Record<PropertyKey, unknown>;
    const value = real[prop];
    return typeof value === "function" ? value.bind(real) : value;
  },
  has(_target, prop) {
    return Reflect.has(getShared().activitySchema, prop);
  },
  set(_target, prop, value) {
    return Reflect.set(getShared().activitySchema, prop, value);
  },
  getPrototypeOf() {
    return Object.getPrototypeOf(getShared().activitySchema);
  },
  ownKeys() {
    return Reflect.ownKeys(getShared().activitySchema);
  },
  getOwnPropertyDescriptor(_target, prop) {
    const desc = Reflect.getOwnPropertyDescriptor(getShared().activitySchema, prop);
    // Proxy invariant requires descriptors for properties absent on the empty target to be configurable.
    return desc ? { ...desc, configurable: true } : undefined;
  },
});

const schemaBuilders = {
  home: {
    input: () => getShared().input({ days: z.number().int().min(1).max(365).default(14) }),
    output: () => { const { s, id, unitSchema, dueSchema, calendarEvent, counts } = getShared(); return z.object({ home: z.object({ today: z.string(), timezone: z.string(), timezone_source: s, name: s, siteurl: s, units: z.array(unitSchema).optional(), due: z.array(dueSchema).optional(), total: id, calendar: z.array(calendarEvent).optional(), unread: counts.optional(), errors: z.array(z.string()).optional() }) }); },
  },
  due: {
    input: () => { const { input, ref, limit } = getShared(); return input({ unit: ref.optional(), days: z.number().int().min(1).max(365).default(14), limit }); },
    output: () => { const { list, dueSchema } = getShared(); return list("due", dueSchema); },
  },
  units: {
    input: () => { const { input, limit } = getShared(); return input({ limit: limit.default(200) }); },
    output: () => { const { list, unitSchema } = getShared(); return list("units", unitSchema); },
  },
  unit: {
    input: () => { const { input, ref } = getShared(); return input({ unit: ref, section: ref.optional(), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().nonnegative().default(0) }); },
    output: () => { const { id, n, unitSchema, sectionSchema } = getShared(); return z.object({ unit: unitSchema, sections: z.array(sectionSchema).optional(), total: id, offset: n, has_more: z.boolean().optional() }); },
  },
  find: {
    input: () => { const { input, ref, limit } = getShared(); return input({ query: z.string().trim().min(1), unit: ref.optional(), types: z.array(z.string()).optional(), limit }); },
    output: () => { const { list, activityListSchema } = getShared(); return list("results", activityListSchema); },
  },
  item: {
    input: () => { const { input, ref } = getShared(); return input({ ref, max_chars: z.number().int().min(200).max(100000).optional(), offset: z.number().int().nonnegative().default(0) }); },
    output: () => { const { id, s, n, activitySchema: realActivity } = getShared(); return z.object({ item: realActivity, threads: z.array(z.object({ id, name: s })).optional(), total: n }); },
  },
  attempt: {
    input: () => { const { input, ref } = getShared(); return input({ attempt: ref }); },
    output: () => { const { attemptSummary, n, s, question } = getShared(); return z.object({ attempt: z.object({ ...attemptSummary, quiz_id: n, unit_id: n, url: s, questions: z.array(question).optional() }) }); },
  },
  grades: {
    input: () => { const { input, ref, limit } = getShared(); return input({ unit: ref.optional(), mode: z.enum(["summary", "graded", "all"]).default("graded"), types: z.array(z.string().trim().min(1).transform(normalizeGradeType)).optional(), include_feedback: z.boolean().default(false), include_ungraded: z.boolean().default(false), limit, offset: z.number().int().nonnegative().default(0), graded_only: z.boolean().optional() }); },
    output: () => { const { id, n, gradeSchema } = getShared(); return z.object({ grades: z.array(gradeSchema).optional(), total: id, mode: z.enum(["summary", "graded", "all"]), matched: n, returned: n, offset: n, has_more: z.boolean().optional() }); },
  },
  news: {
    input: () => { const { input, ref, limit } = getShared(); return input({ unit: ref.optional(), limit: limit.default(5) }); },
    output: () => { const { list, id, s, postSchema } = getShared(); return list("news", z.object({ id, name: s, unit_id: id, unit_code: s, forum_id: id, post: postSchema.optional() })); },
  },
  thread: {
    input: () => { const { input, limit } = getShared(); return input({ discussion_id: z.number().int().positive(), limit, offset: z.number().int().nonnegative().default(0) }); },
    output: () => { const { id, s, postSchema } = getShared(); return z.object({ thread: z.object({ id, name: s, unit_id: id, forum_id: id, url: s, posts: z.array(postSchema).optional(), posts_total: id, offset: id }) }); },
  },
  search_forums: {
    input: () => { const { input, ref, limit } = getShared(); return input({ query: z.string().trim().min(1), unit: ref.optional(), courseId: z.number().int().positive().optional(), forumId: z.number().int().positive().optional(), limit, includePostText: z.boolean().default(true), titlesOnly: z.boolean().default(false), unreadOnly: z.boolean().default(false), sortBy: z.enum(["relevance", "recent"]).default("relevance"), maxForums: limit.default(20), maxDiscussionsPerForum: limit.default(50) }); },
    output: () => { const { id, searchSchema } = getShared(); return z.object({ results: z.array(searchSchema).optional(), total: id, forums: z.record(z.string(), z.string()).optional(), units: z.record(z.string(), z.string()).optional(), scope: z.object({ max_forums: id, max_discussions_per_forum: id }) }); },
  },
  submit: {
    input: () => { const { input, ref } = getShared(); return input({ ref, files: z.array(z.string().trim().min(1)).max(20).default([]), text: z.string().min(1).optional(), text_file: z.string().trim().min(1).optional(), final: z.boolean().default(false), replace: z.boolean().default(false), accept_statement: z.boolean().default(false), dry_run: z.boolean().default(true) }); },
    output: () => { const { receiptSchema } = getShared(); return z.object({ submission: receiptSchema }); },
  },
  file: {
    input: () => { const { input, ref } = getShared(); return input({ ref }); },
    output: () => { const { id, s } = getShared(); return z.object({ file: z.object({ name: z.string(), mime_type: z.string(), bytes: id, uri: z.string(), truncated: z.boolean().optional(), returned_chars: id.optional(), total_chars: id.optional(), omitted_blob: z.boolean().optional(), hint: s }) }); },
  },
  messages: {
    input: () => { const { input, limit } = getShared(); return input({ limit, offset: z.number().int().nonnegative().default(0) }); },
    output: () => { const { id, s, messageMember, conversationMessage } = getShared(); return z.object({ conversations: z.array(z.object({ id, name: s, type: z.enum(["direct", "group", "self"]), unread_count: id, members: z.array(messageMember).optional(), messages: z.array(conversationMessage).optional() })).optional(), returned: id, offset: id, timezone: z.string() }); },
  },
  conversation: {
    input: () => { const { input, limit } = getShared(); return input({ conversation_id: z.number().int().positive(), limit: limit.default(50), offset: z.number().int().nonnegative().default(0) }); },
    output: () => { const { id, messageMember, conversationMessage } = getShared(); return z.object({ conversation: z.object({ id, members: z.array(messageMember).optional(), messages: z.array(conversationMessage).optional(), offset: id }), timezone: z.string() }); },
  },
  calendar: {
    input: () => { const { input, ref, limit } = getShared(); return input({ days: z.number().int().min(1).max(365).default(14), unit: ref.optional(), limit: limit.default(50), offset: z.number().int().nonnegative().default(0) }); },
    output: () => { const { list, n, calendarEvent } = getShared(); return list("events", calendarEvent).extend({ timezone: z.string(), offset: n, has_more: z.boolean().optional() }); },
  },
};

type IntentContracts = {
  readonly [K in ToolName]: (typeof intentMeta)[K] & {
    readonly input: ReturnType<(typeof schemaBuilders)[K]["input"]>;
    readonly output: ReturnType<(typeof schemaBuilders)[K]["output"]>;
  };
};

function lazyContract<K extends ToolName>(name: K): IntentContracts[K] {
  let cachedInput: ReturnType<(typeof schemaBuilders)[K]["input"]> | undefined;
  let cachedOutput: ReturnType<(typeof schemaBuilders)[K]["output"]> | undefined;
  const entry = { ...intentMeta[name] } as IntentContracts[K];
  Object.defineProperty(entry, "input", {
    enumerable: true,
    get: () => (cachedInput ??= schemaBuilders[name].input() as ReturnType<(typeof schemaBuilders)[K]["input"]>),
  });
  Object.defineProperty(entry, "output", {
    enumerable: true,
    get: () => (cachedOutput ??= schemaBuilders[name].output() as ReturnType<(typeof schemaBuilders)[K]["output"]>),
  });
  return entry;
}

export const intentContracts = Object.fromEntries(
  (Object.keys(intentMeta) as ToolName[]).map((name) => [name, lazyContract(name)]),
) as unknown as IntentContracts & Record<ToolName, Omit<Intent, "tool"> & { readonly input: z.ZodType; readonly output: z.ZodType }>;
