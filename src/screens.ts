import { isoTime, timezoneFor } from "./results.js";
import { createTheme, type Tone } from "@bunizao/cli-kit";

import { renderTerminalTable, sanitizeTerminalText, type TerminalTableCell, type TerminalTableColumn } from "./terminal-table.js";

const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const array = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v.map(record) : [];
const text = (v: unknown): string => v == null ? "" : sanitizeTerminalText(String(v));
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/u;
// Screens show the wall clock the site meant, so the ISO string is read as written
// rather than converted again into the host timezone.
function moment(value: unknown, now: number): string {
  const parts = TIMESTAMP.exec(String(value ?? ""));
  if (!parts) return text(value);
  const [, year, month, day, hour, minute] = parts;
  const weekday = WEEKDAYS[new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDay()];
  const sameYear = new Date(now).getFullYear() === Number(year);
  return `${weekday} ${Number(day)} ${MONTHS[Number(month) - 1]}${sameYear ? "" : ` ${year}`}${hour ? `, ${hour}:${minute}` : ""}`;
}
// Calendar days from today to the item on the site's clock, taken from the offset its
// ISO time carries; "tomorrow" means the next date, not the next 24 hours.
function daysUntil(value: unknown, at: number, now: number): number {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T[\d:.]+(Z|[+-]\d{2}:\d{2})$/u.exec(String(value ?? ""));
  const offset = !parts || parts[4] === "Z" ? 0 : (parts[4][0] === "-" ? -1 : 1) * (Number(parts[4].slice(1, 3)) * 60 + Number(parts[4].slice(4))) * 60000;
  const date = (ms: number) => { const d = new Date(ms + offset); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
  return Math.round((date(parts ? Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])) - offset : at) - date(now)) / 86400000);
}
/** The commands worth typing next, one per line under a "Try" label, the way help pages list them. */
export function tryLines(commands: readonly string[]): string {
  return commands.map((command, index) => `${index ? "     " : "Try  "}${command}`).join("\n");
}

// intent names the command, because an empty list is dropped from the result and would
// otherwise leave nothing to say what came back empty.
export function renderScreen(data: Record<string, unknown>, options: { width?: number; color?: boolean; now?: number; intent?: string; update?: { current: string; latest: string } } = {}): string {
  const lines: string[] = [];
  const now = options.now ?? Date.now();
  const timestamp = (value: unknown, timezone?: string) => moment(isoTime(Number(value), timezone ?? (typeof data.timezone === "string" ? data.timezone : timezoneFor().timezone)), now);
  // Three levels on every row: the code a person types next, the name they read, the facts they glance at.
  const theme = createTheme(Boolean(options.color));
  // Text and tone stay apart until the last moment: a line paints them itself, a table cell hands both over.
  const due = (row: Record<string, unknown>): { text: string; tone: Tone } => {
    const at = Number(row.due_at) * 1000;
    const days = daysUntil(row.due, at, now);
    // A quiz opening is listed with deadlines but is not one, so it says so and never alarms.
    const opens = row.event === "open";
    const when = at < now
      ? opens ? "opened" : days < 0 ? `${-days} ${days === -1 ? "day" : "days"} overdue` : "overdue"
      : `${opens ? "opens " : ""}${days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`}`;
    return { text: `${when} · ${moment(row.due, now)}`, tone: opens ? "muted" : at < now ? "danger" : days <= 2 ? "warning" : "muted" };
  };
  type Column = [TerminalTableColumn, (r: Record<string, unknown>) => TerminalTableCell];
  const table = (columns: Column[], items: Record<string, unknown>[]) =>
    renderTerminalTable(columns.map(([c]) => c), items.map(r => columns.map(([, cell]) => cell(r))), { width: options.width });
  // Columns appear only when some row fills them; a unit screen drops the Unit column its header already names.
  const rows = (items: Record<string, unknown>[], title: string, unitColumn = true) => {
    lines.push(theme.subject(title));
    if (!items.length) { lines.push(theme.dim("  None")); return; }
    // A due row's own id is the calendar event's; the activity id is the one commands take.
    const columns: Column[] = [[{ label: "ID" }, r => text(r.activity_id ?? r.id)]];
    if (unitColumn && items.some(r => r.unit_code)) columns.push([{ label: "Unit" }, r => text(r.unit_code)]);
    if (items.some(r => r.type)) columns.push([{ label: "Type" }, r => text(r.type)]);
    columns.push([{ label: "Name", flex: true }, r => text(r.name)]);
    if (items.some(r => r.completion !== undefined)) columns.push([{ label: "Done" }, r => r.completion === undefined ? "" : Number(r.completion) > 0 ? "yes" : "no"]);
    if (items.some(r => r.available === false)) columns.push([{ label: "Restriction", flex: true }, r => r.available === false ? text(r.availability_reason) || "Unavailable" : ""]);
    if (items.some(r => r.due_at || r.status || r.submission_status)) columns.push([{ label: "Due" }, r => r.due_at ? due(r) : text(r.status || r.submission_status)]);
    lines.push(table(columns, items));
  };
  let next = ["moodle due --days 30", "moodle grades"];
  if (data.home) {
    const h = record(data.home);
    const width = Math.max(40, options.width || 80);
    // One label column, so every value starts at the same place. A list wraps between
    // its items and continues under the first value, never mid-name.
    const LABEL = 9;
    const field = (label: string, values: string[], tone?: Tone) => {
      const rows: string[] = [];
      for (const value of values) {
        const joined = rows.length ? `${rows[rows.length - 1]} · ${value}` : value;
        if (rows.length && LABEL + Array.from(joined).length <= width) rows[rows.length - 1] = joined;
        else rows.push(value);
      }
      rows.forEach((row, index) => lines.push(`${index ? " ".repeat(LABEL) : theme.dim(label.padEnd(LABEL))}${tone ? theme.tone(tone, row) : row}`));
    };
    const site = text(h.siteurl).replace(/^https?:\/\//u, "").replace(/\/$/u, "");
    const zone = `${text(h.timezone)}${h.timezone_source === "site" ? "" : ` (${text(h.timezone_source)})`}`;
    lines.push(`${theme.subject(text(h.name))}  ${theme.dim(`${moment(h.today, now)} · ${zone} · ${site}`)}`, "");
    const dueItems = array(h.due);
    if (dueItems.length) {
      rows(dueItems, "Due soon");
      if (Number(h.total) > dueItems.length) lines.push(theme.dim(`${h.total} due items in this window; showing ${dueItems.length}.`));
      lines.push("");
    } else {
      field("Due", ["nothing due soon"], "muted");
    }
    if (array(h.calendar).length) {
      lines.push(theme.subject("Calendar"));
      lines.push(table([[{ label: "When" }, e => timestamp(e.starts_at, String(h.timezone))], [{ label: "Event", flex: true }, e => text(e.name)], [{ label: "Unit" }, e => text(e.course_name)]], array(h.calendar)), "");
    }
    const unread = Object.entries(record(h.unread)).filter(([, v]) => Number(v) > 0).map(([k, v]) => `${v} ${k.replace(/_count$/u, "").replaceAll("_", " ")}${Number(v) === 1 ? "" : "s"}`);
    field("Unread", unread.length ? unread : ["nothing"], unread.length ? undefined : "muted");
    field("Units", array(h.units).map(u => text(u.code || u.name)));
    const current = array(h.units).filter(u => record(u.current_section).id).map(u => `${text(u.code || u.name)} · ${text(record(u.current_section).name)}`);
    for (const [index, row] of current.entries()) field(index ? "" : "Current", [row]);
    for (const e of Array.isArray(h.errors) ? h.errors : []) field("Missing", [text(e)], "warning");
    if (options.update) {
      lines.push("");
      field("Update", [`${options.update.latest} is out, you have ${options.update.current}`, "moodle update"], "warning");
    }
  } else if (data.conversations || options.intent === "messages") {
    lines.push(theme.subject("Messages"), table([[{ label: "ID" }, c => text(c.id)], [{ label: "Conversation", flex: true }, c => text(c.name)], [{ label: "Type" }, c => text(c.type)], [{ label: "Unread" }, c => text(c.unread_count)], [{ label: "Latest", flex: true }, c => text(array(c.messages).at(-1)?.text)]], array(data.conversations)));
    next = ["moodle messages show ID"];
  } else if (data.conversation) {
    const c = record(data.conversation);
    const people = new Map(array(c.members).map(m => [m.id, m.name]));
    lines.push(theme.subject(`Conversation #${c.id}`));
    for (const m of array(c.messages)) lines.push("", `${text(people.get(m.sender_id) || m.sender_id)} · ${timestamp(m.created_at)}`, text(m.text));
    next = [`moodle messages send ${c.id} "TEXT"`, `moodle messages read ${c.id}`];
  } else if (data.events || options.intent === "calendar") {
    lines.push(theme.subject("Calendar"), table([[{ label: "When" }, e => timestamp(e.starts_at)], [{ label: "Event", flex: true }, e => text(e.name)], [{ label: "Type" }, e => text(e.event_type)], [{ label: "Unit" }, e => text(e.course_name)], [{ label: "Location" }, e => text(e.location)]], array(data.events)));
    if (data.total !== undefined) lines.push(`${data.total} events`);
    next = ["moodle calendar --days 30", "moodle calendar --ics"];
  } else if (data.unit) {
    const u = record(data.unit); const c = record(u.current_section);
    lines.push(`${theme.key(text(u.code))} · ${text(u.name)}`);
    if (c.id) lines.push(`Current · ${text(c.name)}`);
    const sections = array(data.sections);
    for (const s of sections.filter(s => s.activities)) { lines.push(""); rows(array(s.activities), `${text(s.name)}${s.positional ? " (positional index)" : ""}`, false); }
    const index = sections.filter(s => !s.activities);
    if (index.length) lines.push("", table([[{ label: "Section", flex: true }, s => text(s.name)], [{ label: "Activities" }, s => text(s.activity_count)]], index));
    if (data.due) { lines.push(""); rows(array(data.due), "Due in this unit", false); }
    if (data.news) { lines.push(""); rows(array(data.news), "Latest news", false); }
    const unit = JSON.stringify(u.code || u.name);
    next = array(data.sections).some(s => s.activities) ? [`moodle ${unit} "TASK"`, `moodle dl "UNIT TASK"`] : [`moodle ${unit} SECTION`, `moodle ${unit} grades`];
  } else if (data.grades) {
    for (const g of array(data.grades)) {
      lines.push(`${text(g.code)} · ${g.graded} of ${g.total} graded`);
      if (g.total_grade || g.total_percentage) lines.push(`Total  ${[g.total_grade, g.total_range, g.total_percentage].map(text).filter(Boolean).join(" · ")}`);
      if (data.mode === "summary") continue;
      const items = array(g.items);
      // Due and Feedback only appear when some row fills them, so a unit with neither keeps a narrow table.
      const columns: Column[] = [[{ label: "Name", flex: true }, i => text(i.name)], [{ label: "Grade" }, i => text(i.grade)], [{ label: "Range" }, i => text(i.range)]];
      if (items.some(i => i.due_at)) columns.push([{ label: "Due" }, i => i.due_at ? due(i) : ""]);
      if (items.some(i => i.feedback)) columns.push([{ label: "Feedback", flex: true }, i => text(i.feedback)]);
      lines.push(table(columns, items));
    }
    if (data.mode === "summary") next = ["moodle grades --mode graded", "moodle grades UNIT --mode all"];
    else if (data.has_more) {
      lines.push(`Showing ${data.returned} of ${data.matched} matching rows (offset ${data.offset}).`);
      lines.push(`Continue with --offset ${Number(data.offset) + Number(data.returned)}, keeping the same filters.`);
      next = [];
    }
  } else if (data.item) {
    const i = record(data.item); lines.push(`${text(i.name)} · ${text(i.type)} · #${i.id}`);
    // Epoch twins of the ISO fields are for machines reading --json, not for this screen.
    for (const [k, v] of Object.entries(i)) if (!["id", "name", "type", "files", "completion", "available", "availability_reason"].includes(k) && !k.endsWith("_at") && typeof v !== "object") lines.push(`${k.replaceAll("_", " ")}: ${moment(v, now)}`);
    const feedback = record(i.feedback);
    if (feedback.comments && !i.feedback_comments) lines.push(`feedback comments: ${text(feedback.comments)}`);
    for (const a of array(i.attempts)) lines.push(`Attempt ${a.number} · #${a.id}  ${[a.status, a.marks, a.grade, a.completed].map(text).filter(Boolean).join("  ·  ")}`);
    const criteriaRows = array(i.criteria).length ? array(i.criteria) : array(feedback.criteria);
    for (const c of criteriaRows) lines.push(`${text(c.name)}  ${[c.score, c.level, c.remark].map(text).filter(Boolean).join("  ·  ")}`);
    const submitted = record(i.submission);
    if (submitted.text) lines.push("", "Submitted text", text(submitted.text));
    for (const l of array(submitted.links)) lines.push(`Submitted link  ${text(l.text)}  ${text(l.url)}`);
    for (const f of array(submitted.files)) lines.push(`Submitted file  ${text(f.name)}  ${text(f.url)}`);
    for (const c of array(submitted.comments)) lines.push(`Comment  ${text(c.author)}${c.time ? ` · ${text(c.time)}` : ""}: ${text(c.text)}`);
    const feedbackFiles = array(feedback.files);
    const feedbackUrls = new Set(feedbackFiles.map(file => file.url));
    for (const f of array(i.files).filter(file => !feedbackUrls.has(file.url))) lines.push(`File  ${text(f.name)}  ${text(f.url)}`);
    for (const f of feedbackFiles) lines.push(`Feedback file  ${text(f.name)}  ${text(f.url)}`);
    if (i.limits) lines.push(`Submission limits  ${Object.entries(record(i.limits)).map(([key, value]) => `${key.replaceAll("_", " ")}: ${Array.isArray(value) ? value.join(", ") : value}`).join("; ")}`);
    if (i.available === false) lines.push(`Unavailable: ${text(i.availability_reason)}`);
    if (i.completion !== undefined) lines.push(`Complete: ${Number(i.completion) > 0 ? "yes" : "no"}`);
    if (data.threads) rows(array(data.threads), "Threads");
    next = array(i.files).length || feedbackFiles.length ? [`moodle dl ${i.id}`] : [];
  } else if (data.attempt) {
    const a = record(data.attempt); lines.push(`Attempt #${a.id} · ${[a.status, a.marks, a.grade].map(text).filter(Boolean).join(" · ")}`);
    for (const q of array(a.questions)) {
      lines.push("", `Q${q.number} · ${[q.type, q.state, q.mark].map(text).filter(Boolean).join(" · ")}`, text(q.text), `You: ${text(q.response)}`);
      if (q.correct) lines.push(`Correct: ${text(q.correct)}`);
      if (q.feedback) lines.push(`Feedback: ${text(q.feedback)}`);
    }
    next = [`moodle item ${a.quiz_id}`];
  } else if (data.thread) {
    const t = record(data.thread); lines.push(text(t.name));
    const posts = array(t.posts);
    const byId = new Map(posts.map(post => [post.id, post]));
    for (const p of posts) {
      let parent = byId.get(p.parent_id);
      const seen = new Set([p.id]);
      while (parent && !seen.has(parent.id)) { seen.add(parent.id); parent = byId.get(parent.parent_id); }
      const indent = "  ".repeat(seen.size - 1);
      lines.push("", `${indent}${text(record(p.author).name)} · ${moment(p.created, now)}`, ...text(p.message_text).split("\n").map(line => `${indent}${line}`), ...array(p.links).map(l => `${indent}${text(l.text)} ${text(l.url)}`), ...array(p.attachments).map(f => `${indent}Attachment: ${text(f.name)} (${f.size} bytes) ${text(f.url)}`));
    }
    lines.push(`Posts ${Number(t.offset) + array(t.posts).length} of ${t.posts_total}`);
    next = Number(t.offset) + array(t.posts).length < Number(t.posts_total) ? [`moodle threads show ${t.id} --offset ${Number(t.offset) + array(t.posts).length}`] : [];
  } else if (data.news) {
    for (const n of array(data.news)) { const p = record(n.post); lines.push(`${text(n.unit_code)} · ${text(n.name)}`, `${text(record(p.author).name)} · ${moment(p.created, now)}`, text(p.message_text), ...array(p.attachments).map(file => `Attachment: ${text(file.name)} (${file.size} bytes) ${text(file.url)}`), ""); }
  } else if (data.units) {
    lines.push(renderTerminalTable([{ label: "ID" }, { label: "Code" }, { label: "Name", flex: true }], array(data.units).map(u => [text(u.id), text(u.code), text(u.name)]), { width: options.width }));
    next = ["moodle UNIT", "moodle find QUERY"];
  } else {
    const key = ["due", "results", "activities", "forums"].find(k => k in data) ?? options.intent;
    rows(array(key ? data[key] : []), key === "due" ? "Due" : key === "news" ? "News" : "Matches");
    if (data.total !== undefined) lines.push(`${data.total} total`);
  }
  lines.push("", ...tryLines(next).split("\n").map(line => theme.dim(line)));
  const width = Math.max(40, options.width || 80);
  return lines.flatMap(line => {
    if (line.includes("\x1b[") || line.startsWith("│") || /^[┌└├]/u.test(line)) return [line];
    // A wrapped row stays visibly one row: continuations keep the line's own indent.
    const indent = `${/^\s*/u.exec(line)?.[0] ?? ""}  `;
    const parts: string[] = [];
    let remaining = line;
    let room = width;
    while (Array.from(remaining).length > room) {
      const chunk = Array.from(remaining).slice(0, room).join("");
      const boundary = chunk.lastIndexOf(" ");
      const cut = boundary > room / 2 ? boundary : chunk.length;
      parts.push(`${parts.length ? indent : ""}${remaining.slice(0, cut)}`);
      remaining = remaining.slice(cut).trimStart();
      room = width - indent.length;
    }
    return [...parts, `${parts.length ? indent : ""}${remaining}`];
  }).join("\n");
}
