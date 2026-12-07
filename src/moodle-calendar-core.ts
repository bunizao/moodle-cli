import { parse } from "node-html-parser";
import { mapLimit } from "./concurrency.js";
import { asArray, asRecord } from "./parsers.js";
import { FUNC_GET_CALENDAR_MONTH } from "./constants.js";
import { htmlToStructuredContent, resolveUrl } from "./html-utils.js";
import type { CalendarEvent } from "./models.js";

type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>;
const rows = (value: unknown) => asArray(value).map(asRecord);

export interface ReadCalendarOptions {
  gregorian?: boolean;
  timezone?: string;
  onGregorian?: (isGregorian: boolean) => void;
}

function gregorianYearMonthInTimeZone(epochSec: number, timezone: string | undefined): { year: number; mon: number } | undefined {
  if (!timezone || timezone === "99") return undefined;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "numeric",
    }).formatToParts(new Date(epochSec * 1000));
    const year = Number(parts.find((part) => part.type === "year")?.value);
    const mon = Number(parts.find((part) => part.type === "month")?.value);
    return Number.isSafeInteger(year) && year > 0 && Number.isSafeInteger(mon) && mon >= 1 && mon <= 12
      ? { year, mon }
      : undefined;
  } catch {
    return undefined;
  }
}

function findTagCloseGt(html: string, fromIndex: number): number {
  let quote = 0;
  for (let i = fromIndex; i < html.length; i += 1) {
    const code = html.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 62) {
      return i;
    }
  }
  return -1;
}

function getTagAttr(tag: string, nameLower: string): string | undefined {
  let i = 1;
  const end = tag.length - 1;
  // Skip tag name.
  while (i < end && tag.charCodeAt(i) > 32 && tag.charCodeAt(i) !== 47) i += 1;
  while (i < end) {
    while (i < end && (tag.charCodeAt(i) <= 32 || tag.charCodeAt(i) === 47)) i += 1;
    if (i >= end) break;
    const nameStart = i;
    while (i < end) {
      const c = tag.charCodeAt(i);
      if (c <= 32 || c === 61 || c === 47 || c === 62) break;
      i += 1;
    }
    const attrName = tag.slice(nameStart, i).toLowerCase();
    while (i < end && tag.charCodeAt(i) <= 32) i += 1;
    let value = "";
    if (i < end && tag.charCodeAt(i) === 61 /* = */) {
      i += 1;
      while (i < end && tag.charCodeAt(i) <= 32) i += 1;
      const q = tag.charCodeAt(i);
      if (q === 34 || q === 39) {
        const valStart = i + 1;
        const closeQ = tag.indexOf(q === 34 ? '"' : "'", valStart);
        if (closeQ < 0 || closeQ >= end) return undefined;
        value = tag.slice(valStart, closeQ);
        i = closeQ + 1;
      } else {
        const valStart = i;
        while (i < end && tag.charCodeAt(i) > 32 && tag.charCodeAt(i) !== 62) i += 1;
        value = tag.slice(valStart, i);
      }
    }
    if (attrName === nameLower) return value;
  }
  return undefined;
}

const CLOSE_RAW_TAG_RE: Record<string, RegExp> = {
  script: /<\/script\s*>/giu,
  style: /<\/style\s*>/giu,
  textarea: /<\/textarea\s*>/giu,
};

function parseCalendarMonthFromHtml(html: string): { year: number; mon: number } | undefined {
  // Walk real opening tags while skipping comments, raw script/style/textarea blocks,
  // and quoted attributes so commented-out or scripted `calendarwrapper` markup never shadows the live tag.
  let pos = 0;
  const len = html.length;
  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt < 0) break;
    const next = html.charCodeAt(lt + 1);
    if (next === 33 /* ! */ && html.charCodeAt(lt + 2) === 45 && html.charCodeAt(lt + 3) === 45) {
      const endComment = html.indexOf("-->", lt + 4);
      if (endComment < 0) break;
      pos = endComment + 3;
      continue;
    }
    if ((next >= 65 && next <= 90) || (next >= 97 && next <= 122)) {
      const gt = findTagCloseGt(html, lt + 1);
      if (gt < 0) break;
      const tag = html.slice(lt, gt + 1);
      const rawTag = /^<(script|style|textarea)(?=[\s/>])/iu.exec(tag)?.[1]?.toLowerCase();
      if (rawTag && html.charCodeAt(gt - 1) !== 47) {
        const closeRe = CLOSE_RAW_TAG_RE[rawTag]!;
        closeRe.lastIndex = gt + 1;
        const closeMatch = closeRe.exec(html);
        if (!closeMatch) break;
        pos = closeMatch.index + closeMatch[0].length;
        continue;
      }
      if (tag.includes("calendarwrapper")) {
        const classAttr = getTagAttr(tag, "class");
        if (
          classAttr
          && classAttr.split(/\s+/u).includes("calendarwrapper")
          && getTagAttr(tag, "data-view") === "month"
        ) {
          const year = Number(getTagAttr(tag, "data-year"));
          const mon = Number(getTagAttr(tag, "data-month"));
          if (Number.isSafeInteger(year) && year > 0 && Number.isSafeInteger(mon) && mon > 0) {
            return { year, mon };
          }
        }
      }
      pos = gt + 1;
      continue;
    }
    pos = lt + 1;
  }
  const month = parse(html).querySelector('.calendarwrapper[data-view="month"]');
  const year = Number(month?.getAttribute("data-year"));
  const mon = Number(month?.getAttribute("data-month"));
  return Number.isSafeInteger(year) && year > 0 && Number.isSafeInteger(mon) && mon > 0 ? { year, mon } : undefined;
}

function addEvents(
  target: Map<number, CalendarEvent>,
  data: Record<string, unknown>,
  baseUrl: string,
  now: number,
  end: number,
  courseId?: number,
): void {
  for (const event of calendarEvents(data, baseUrl)) {
    if (event.starts_at > end || event.starts_at + event.duration < now || (courseId !== undefined && event.course_id !== courseId)) continue;
    target.set(event.id, event);
  }
}

function validateNextPeriod(data: Record<string, unknown>, cursor: number): { year: number; mon: number; nextTime: number } {
  const next = asRecord(data.nextperiod);
  const nextTime = Number(next.timestamp);
  if (!Number.isSafeInteger(nextTime) || nextTime <= cursor) throw new Error("Moodle returned invalid calendar month navigation.");
  const year = Number(next.year);
  const mon = Number(next.mon);
  if (!Number.isSafeInteger(year) || year <= 0 || !Number.isSafeInteger(mon) || mon <= 0) throw new Error("Moodle returned invalid calendar month navigation.");
  return { year, mon, nextTime };
}

function isGregorianStep(year: number, mon: number, nextYear: number, nextMon: number, nextTime: number, startSec: number): boolean {
  const expectedYear = mon === 12 ? year + 1 : year;
  const expectedMon = mon === 12 ? 1 : mon + 1;
  if (nextYear !== expectedYear || nextMon !== expectedMon) return false;
  const startYear = new Date(startSec * 1000).getUTCFullYear();
  if (Math.abs(year - startYear) > 1) return false;
  const utcFirst = Math.floor(Date.UTC(nextYear, nextMon - 1, 1) / 1000);
  return Math.abs(nextTime - utcFirst) <= 86400;
}

function gregorianMonthRange(startYear: number, startMon: number, firstNextTime: number, end: number): Array<{ year: number; mon: number; expectedCursor: number }> {
  const months: Array<{ year: number; mon: number; expectedCursor: number }> = [];
  let y = startYear;
  let m = startMon;
  let cursor = firstNextTime;
  // Estimate timezone offset from the first month boundary so multi-month ranges stop accurately.
  const utcFirst = Math.floor(Date.UTC(y, m - 1, 1) / 1000);
  const tzOffset = cursor - utcFirst;
  while (cursor <= end && months.length < 15) {
    months.push({ year: y, mon: m, expectedCursor: cursor });
    const nextY = m === 12 ? y + 1 : y;
    const nextM = m === 12 ? 1 : m + 1;
    cursor = Math.floor(Date.UTC(nextY, nextM - 1, 1) / 1000) + tzOffset;
    y = nextY;
    m = nextM;
  }
  return months;
}

export async function readCalendar(
  call: Call,
  getPage: (params: Record<string, string | number>) => Promise<string>,
  baseUrl: string,
  days: number,
  courseId?: number,
  options?: ReadCalendarOptions,
): Promise<CalendarEvent[]> {
  const now = Math.floor(Date.now() / 1000);
  const end = now + days * 86400;
  const events = new Map<number, CalendarEvent>();
  // Moodle converts timestamps into the active calendar on this page. Its month
  // numbers may differ from Gregorian ones, or even run beyond twelve.
  const start = now - 86400;
  let year: number;
  let mon: number;
  const fastMonth = options?.gregorian ? gregorianYearMonthInTimeZone(start, options.timezone) : undefined;
  if (fastMonth) {
    year = fastMonth.year;
    mon = fastMonth.mon;
  } else {
    const html = await getPage({ view: "month", time: start, course: courseId ?? 1 });
    const parsed = parseCalendarMonthFromHtml(html);
    if (!parsed) throw new Error("Moodle did not expose the active calendar month.");
    year = parsed.year;
    mon = parsed.mon;
  }
  let cursor = start;
  const firstData = await fetchCalendarMonth(call, year, mon, courseId);
  addEvents(events, firstData, baseUrl, now, end, courseId);
  const firstNext = validateNextPeriod(firstData, cursor);
  const gregorian = isGregorianStep(year, mon, firstNext.year, firstNext.mon, firstNext.nextTime, start);
  options?.onGregorian?.(gregorian);
  if (firstNext.nextTime > end) {
    return [...events.values()].sort((a, b) => a.starts_at - b.starts_at || a.id - b.id);
  }
  if (gregorian) {
    const remaining = gregorianMonthRange(firstNext.year, firstNext.mon, firstNext.nextTime, end);
    const payloads = await mapLimit(remaining, 6, (item) => fetchCalendarMonth(call, item.year, item.mon, courseId));
    for (let i = 0; i < payloads.length; i += 1) {
      const data = payloads[i]!;
      addEvents(events, data, baseUrl, now, end, courseId);
      const next = validateNextPeriod(data, remaining[i]!.expectedCursor);
      cursor = next.nextTime;
      year = next.year;
      mon = next.mon;
    }
    // If DST/timezone drift left another month inside the window, finish serially.
    while (cursor <= end) {
      const data = await fetchCalendarMonth(call, year, mon, courseId);
      addEvents(events, data, baseUrl, now, end, courseId);
      const next = validateNextPeriod(data, cursor);
      if (next.nextTime > end) break;
      year = next.year;
      mon = next.mon;
      cursor = next.nextTime;
    }
    return [...events.values()].sort((a, b) => a.starts_at - b.starts_at || a.id - b.id);
  }
  year = firstNext.year;
  mon = firstNext.mon;
  cursor = firstNext.nextTime;
  while (true) {
    // Upcoming view truncates at calendar preferences; the full month does not.
    const data = await fetchCalendarMonth(call, year, mon, courseId);
    addEvents(events, data, baseUrl, now, end, courseId);
    const next = validateNextPeriod(data, cursor);
    if (next.nextTime > end) break;
    year = next.year;
    mon = next.mon;
    cursor = next.nextTime;
  }
  return [...events.values()].sort((a, b) => a.starts_at - b.starts_at || a.id - b.id);
}

async function fetchCalendarMonth(call: Call, year: number, month: number, courseId?: number): Promise<Record<string, unknown>> {
  return asRecord(await call(FUNC_GET_CALENDAR_MONTH, { year, month, courseid: courseId ?? 1, includenavigation: false, mini: false }));
}

export async function readCalendarMonth(call: Call, baseUrl: string, year: number, month: number, courseId?: number): Promise<CalendarEvent[]> {
  return calendarEvents(await fetchCalendarMonth(call, year, month, courseId), baseUrl);
}

function calendarEvents(data: Record<string, unknown>, baseUrl: string): CalendarEvent[] {
  const events = new Map<number, CalendarEvent>();
  const monthEvents = rows(data.weeks).flatMap(week => rows(week.days)).flatMap(day => rows(day.events));
  for (const event of monthEvents) {
    const course = asRecord(event.course);
    const id = Number(event.id);
    const starts = Number(event.timestart);
    if (!Number.isSafeInteger(id) || !Number.isFinite(starts)) continue;
    events.set(id, {
      id,
      name: htmlToStructuredContent(String(event.name ?? ""), baseUrl).text,
      description: htmlToStructuredContent(String(event.description ?? ""), baseUrl).text,
      starts_at: starts, duration: Number(event.timeduration ?? 0), event_type: String(event.eventtype ?? ""),
      course_id: Number(course.id ?? event.courseid ?? 0), course_name: String(course.shortname ?? course.fullname ?? ""),
      location: String(event.location ?? ""),
      url: resolveUrl(baseUrl, String((event.modulename ? event.activityurl || event.url : event.viewurl || event.url) || `/calendar/view.php?view=day&time=${starts}`)),
    });
  }
  return [...events.values()];
}

const LOCALE_MONTH_NAMES = new Map<string, Array<{ month: number; name: string; numeric: boolean }> | null>();

function monthTokensForLocale(locale: string): Array<{ month: number; name: string; numeric: boolean }> | null {
  const cached = LOCALE_MONTH_NAMES.get(locale);
  if (cached !== undefined) return cached;
  try {
    if (!Intl.DateTimeFormat.supportedLocalesOf(locale).length) {
      LOCALE_MONTH_NAMES.set(locale, null);
      return null;
    }
    const formatters = (["long", "short"] as const).flatMap(month => ([undefined, "numeric"] as const).map(day =>
      new Intl.DateTimeFormat(locale, { month, day, calendar: "gregory", timeZone: "UTC" })));
    const tokens: Array<{ month: number; name: string; numeric: boolean }> = [];
    for (let month = 1; month <= 12; month++) {
      const seen = new Set<string>();
      const date = new Date(Date.UTC(2026, month - 1, 15));
      for (const formatter of formatters) {
        const token = formatter.resolvedOptions().day
          ? formatter.formatToParts(date).find(part => part.type === "month")?.value
          : formatter.format(date);
        const name = token?.normalize("NFKC").toLowerCase();
        if (!name || /^\p{N}+$/u.test(name) || seen.has(name)) continue;
        seen.add(name);
        tokens.push({ month, name, numeric: /^\p{N}/u.test(name) });
      }
    }
    if (LOCALE_MONTH_NAMES.size > 64) LOCALE_MONTH_NAMES.clear();
    LOCALE_MONTH_NAMES.set(locale, tokens);
    return tokens;
  } catch {
    LOCALE_MONTH_NAMES.set(locale, null);
    return null;
  }
}

// Only locate a calendar month. The event supplies the canonical timestamp, so
// translated wall-clock text is never interpreted in the machine's timezone.
export function calendarMonthOf(shown: string, language?: string): { year: number; month: number } | undefined {
  const text = shown.normalize("NFKC").toLowerCase();
  const iso = /^(\d{4})-(\d{2})-\d{2}/u.exec(text);
  if (iso && Number(iso[2]) >= 1 && Number(iso[2]) <= 12) return { year: Number(iso[1]), month: Number(iso[2]) };
  const years = [...text.matchAll(/(?<!\d)[1-9]\d{3}(?!\d)/gu)];
  if (!language || years.length !== 1) return undefined;
  const tokens = monthTokensForLocale(language.replaceAll("_", "-"));
  if (!tokens) return undefined;
  const matches = new Set<number>();
  for (const { month, name, numeric } of tokens) {
    const index = text.indexOf(name);
    if (index < 0) continue;
    // CJK month tokens include a suffix such as 月; adjoining year/day text is valid.
    const before = text.slice(0, index);
    const after = text.slice(index + name.length);
    if (!(numeric ? /\p{N}$/u : /[\p{L}\p{N}]$/u).test(before)
      && (numeric || !/^[\p{L}\p{N}]/u.test(after))) matches.add(month);
  }
  if (matches.size === 1) return { year: Number(years[0][0]), month: [...matches][0] };
  return undefined;
}

export function calendarIcs(events: CalendarEvent[], baseUrl: string): string {
  const stamp = (seconds: number) => new Date(seconds * 1000).toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}/u, "");
  const escape = (value: string) => value.replaceAll("\\", "\\\\").replace(/\r\n|\r|\n/gu, "\\n").replaceAll(";", "\\;").replaceAll(",", "\\,");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//moodle-cli//Calendar//EN", "CALSCALE:GREGORIAN"];
  const now = stamp(Date.now() / 1000);
  const encoder = new TextEncoder();
  for (const e of events) lines.push("BEGIN:VEVENT", `UID:${e.id}@${new URL(baseUrl).host}`, `DTSTAMP:${now}`, `DTSTART:${stamp(e.starts_at)}`, ...(e.duration ? [`DTEND:${stamp(e.starts_at + e.duration)}`] : []), `SUMMARY:${escape(e.name)}`, `DESCRIPTION:${escape(e.description)}`, `LOCATION:${escape(e.location)}`, `URL:${escape(e.url)}`, "END:VEVENT");
  lines.push("END:VCALENDAR");
  // RFC 5545 folds at 75 octets, without splitting a UTF-8 character.
  return lines.map(line => {
    let folded = "", bytes = 0;
    for (const char of line) {
      const size = encoder.encode(char).length;
      if (bytes + size > 75) { folded += "\r\n "; bytes = 1; }
      folded += char; bytes += size;
    }
    return folded;
  }).join("\r\n") + "\r\n";
}
