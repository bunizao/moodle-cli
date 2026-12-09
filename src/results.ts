import { htmlToStructuredContent } from "./html-utils.js";
import type { Activity, ActivityDetail, Course, ForumPost, Section, TodoItem } from "./models.js";

export function stripEmpty(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(stripEmpty).filter(v => v !== undefined);
    return items.length ? items : undefined;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .map(([k, v]) => [k, stripEmpty(v)] as const)
      .filter(([, v]) => v !== undefined);
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  return value === "" || value === undefined || value === null ? undefined : value;
}

export function compactFileEntry<T extends { name?: string; url?: string; requires_authentication?: boolean }>(entry: T): Omit<T, "requires_authentication"> & { requires_authentication?: false } {
  const { requires_authentication, ...rest } = entry;
  return requires_authentication === false ? { ...rest, requires_authentication: false } : rest;
}

const VALID_TIMEZONES = new Map<string, boolean>();
const ISO_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function getIsoFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = ISO_FORMATTERS.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("sv-SE", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
    if (ISO_FORMATTERS.size > 64) ISO_FORMATTERS.clear();
    ISO_FORMATTERS.set(timezone, formatter);
  }
  return formatter;
}

export function timezoneFor(value?: string): { timezone: string; timezone_source: string } {
  if (value && value !== "99") {
    let valid = VALID_TIMEZONES.get(value);
    if (valid === undefined) {
      try {
        getIsoFormatter(value);
        valid = true;
      } catch {
        valid = false;
      }
      if (VALID_TIMEZONES.size > 64) VALID_TIMEZONES.clear();
      VALID_TIMEZONES.set(value, valid);
    }
    if (valid) return { timezone: value, timezone_source: "site" };
  }
  // Most profiles leave the site timezone unset, so the machine clock is the honest
  // default; a Worker resolves to UTC here and reports it as a fallback.
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return host && host !== "UTC" ? { timezone: host, timezone_source: "local" } : { timezone: "UTC", timezone_source: "fallback" };
}

export function isoTime(epoch: number | undefined, timezone = "UTC"): string | undefined {
  if (!epoch) return undefined;
  const parts = getIsoFormatter(timezone).formatToParts(new Date(epoch * 1000));
  let year = "", month = "", day = "", hour = "", minute = "", second = "", offset = "";
  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") month = p.value;
    else if (p.type === "day") day = p.value;
    else if (p.type === "hour") hour = p.value;
    else if (p.type === "minute") minute = p.value;
    else if (p.type === "second") second = p.value;
    else if (p.type === "timeZoneName") offset = p.value;
  }
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${offset.replace("GMT", "") || "+00:00"}`;
}
export function unitRow(c: Course, tz = "UTC") { return { id: c.id, code: c.shortname, name: c.fullname, start: isoTime(c.startdate, tz), start_at: c.startdate || undefined, end: isoTime(c.enddate, tz), end_at: c.enddate, hidden: c.visible === false ? true : undefined }; }
export function activityRow(a: Activity, section?: Section) {
  return {
    id: a.id,
    name: a.name,
    type: a.modname,
    section_id: section?.id,
    description: a.description,
    files: a.file_entries?.map(compactFileEntry),
    completion: a.completion,
    available: a.available,
    availability_reason: a.availability_reason,
    hidden: a.visible === false ? true : undefined,
  };
}
// Require strict whitespace or angle-bracket boundaries on both sides so no distinct URL
// (including RFC 3986 punctuation or Unicode/IRI suffixes like `notes!` or `notes中文.pdf`)
// can ever hide a shorter link.
const URL_BOUNDARY_RE = /[\s<>]/u;

function textContainsExactUrl(text: string, url: string): boolean {
  if (!url) return false;
  let from = 0;
  while (from <= text.length - url.length) {
    const idx = text.indexOf(url, from);
    if (idx < 0) return false;
    const end = idx + url.length;
    const beforeOk = idx === 0 || URL_BOUNDARY_RE.test(text[idx - 1]!);
    const afterOk = end === text.length || URL_BOUNDARY_RE.test(text[end]!);
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
  return false;
}

function extractSubmissionLinks(
  text: string | undefined,
  textHtml: string | undefined,
  activityUrl: string | undefined,
): Array<{ text: string; url: string }> | undefined {
  if (!textHtml || !/<a\b/iu.test(textHtml)) return undefined;
  let baseUrl = "";
  if (activityUrl) {
    try {
      // Resolve relative links against the full activity/module URL (preserving subpaths like
      // /elearning/moodle/mod/assign/view.php) rather than truncating to host origin.
      baseUrl = new URL(activityUrl).toString();
    } catch {
      baseUrl = "";
    }
  }
  const { links } = htmlToStructuredContent(textHtml, baseUrl);
  const missing = text ? links.filter((link) => !textContainsExactUrl(text, link.url)) : links;
  return missing.length ? missing : undefined;
}

export function itemRow(a: ActivityDetail & { type: string }) {
  const {
    course_id,
    file_entries,
    feedback_comments,
    criteria,
    submission,
    feedback,
    completion,
    ...detail
  } = a as ActivityDetail & {
    type: string;
    course_id?: number;
    file_entries?: Array<{ name?: string; url?: string; requires_authentication?: boolean }>;
    feedback_comments?: string;
    criteria?: unknown[];
    completion?: number;
    submission?: {
      text?: string;
      text_html?: string;
      links?: Array<{ text: string; url: string }>;
      files?: Array<{ name?: string; url?: string; requires_authentication?: boolean }>;
      comments?: unknown[];
    };
    feedback?: {
      comments?: string;
      files?: Array<{ name?: string; url?: string; requires_authentication?: boolean }>;
      criteria?: unknown[];
    };
  };
  const submissionLinks = submission
    ? submission.links?.length
      ? submission.links
      : extractSubmissionLinks(submission.text, submission.text_html, typeof detail.url === "string" ? detail.url : undefined)
    : undefined;
  const compactSubmission = submission
    ? {
        ...(submission.text ? { text: submission.text } : submission.text_html ? { text_html: submission.text_html } : {}),
        links: submissionLinks,
        files: submission.files?.map(compactFileEntry),
        comments: submission.comments,
      }
    : undefined;
  const feedbackFiles = feedback?.files?.map(compactFileEntry);
  const feedbackUrls = new Set((feedback?.files ?? []).map(f => f.url).filter((url): url is string => Boolean(url)));
  const compactFeedback = feedback || feedback_comments || (criteria && criteria.length)
    ? {
        comments: feedback?.comments || feedback_comments,
        files: feedbackFiles,
        criteria: feedback?.criteria?.length ? feedback.criteria : criteria,
      }
    : undefined;
  const dedupedFiles = file_entries
    ?.filter(f => !f.url || !feedbackUrls.has(f.url))
    .map(compactFileEntry);
  return {
    ...detail,
    unit_id: course_id,
    completion,
    submission: compactSubmission,
    feedback: compactFeedback,
    files: dedupedFiles,
  };
}
export function dueRow(t: TodoItem, courses: Course[], tz = "UTC") {
  let activityId: number | undefined;
  try { const url = new URL(t.url); const value = Number(url.searchParams.get("id")); if (/\/mod\/[^/]+\/view.php$/u.test(url.pathname) && value > 0) activityId = value; } catch { /* Not all calendar entries link to an activity. */ }
  return { id: t.id, activity_id: activityId, name: t.activity_name || t.name, type: t.modname, unit_id: t.course_id, unit_code: courses.find(c => c.id === t.course_id)?.shortname, event: t.event_type, due: isoTime(t.due_at, tz), due_at: t.due_at, actionable: t.actionable, status: t.overdue ? "overdue" : undefined };
}
export function postRow(p: ForumPost, subject: string, tz = "UTC") {
  return { id: p.id, parent_id: p.parent_id || undefined, name: p.subject === subject || p.subject === `Re: ${subject}` ? undefined : p.subject, author: { id: p.author.id, name: p.author.fullname }, time_created: p.time_created, created: isoTime(p.time_created, tz), message_text: p.message_text, links: p.links, attachments: p.attachments };
}
