import { toolDescription, type Intent } from "@bunizao/cli-kit/intents";

export const intentMeta = {
  home: { when: "dashboard", command: "moodle", what: "Today's date and timezone, items due soon, unread counts and the current section of each unit.", instead: "due for longer deadline lists", refs: "days defaults to 14", then: "unit or item", cost: "small dashboard" },
  due: { when: "deadlines", command: "moodle due [UNIT] --days 14", what: "Items due in a date window.", instead: "item for submission details", refs: "unit code, name, id or URL", then: "item with activity_id", cost: "up to 20 rows by default" },
  units: { when: "unit names", command: "moodle courses", what: "Enrolled units with ids, codes and names.", instead: "unit for sections", refs: "none", then: "unit with a name or id", cost: "small list" },
  unit: { when: "a unit or section", command: "moodle UNIT [SECTION]", what: "Section index and current section; section argument returns activities and files.", instead: "find for a named item", refs: "unit code, name, id or URL; section number or name", then: "item or file with activity id", cost: "index about 4 KB; section about 0.5 KB" },
  find: { when: "find slides or a task", command: 'moodle find "QUERY" [UNIT]', what: "Ranked sections, activities and discussion subjects.", instead: "search_forums for post text; due for deadlines", refs: "query and optional unit code, name, id or URL", then: "item or file with id", cost: "up to 20 rows by default" },
  item: { when: "submission or item detail", command: 'moodle UNIT "TASK"', what: "One activity in full: due date, status, grade, marker feedback with rubric or marking-guide rows and feedback files, attached files, quiz attempts, or a forum's latest threads.", instead: "file for binary content; attempt for quiz answers", refs: "id, same-site URL, or UNIT TASK phrase", then: "file with a file id, or attempt with an attempt id", cost: "one item" },
  attempt: { when: "a quiz attempt", command: "moodle attempt ID", what: "Each question with your response, and mark, correct answer and feedback when the site shows them.", instead: "item for the attempt list", refs: "attempt id or review URL", then: "item with quiz_id", cost: "one attempt" },
  grades: { when: "grades", command: "moodle grades [UNIT]", what: "Marked items; summary counts; all adds ungraded; feedback opt-in.", instead: "item for rubrics", refs: "unit; types: assign, quiz, h5pactivity", then: "offset; item id", cost: "20 rows total" },
  news: { when: "announcements", command: "moodle news [UNIT]", what: "Latest announcement threads with first-post text.", instead: "search_forums for other discussions", refs: "optional unit code, name, id or URL", then: "thread with discussion id", cost: "up to 5 announcements by default" },
  thread: { when: "discussion posts", command: "moodle threads show ID", what: "A discussion and a page of compact posts, with attachment links.", instead: "news for announcements", refs: "discussion_id; offset and limit", then: "increase offset while posts_total exceeds returned", cost: "up to 20 posts by default" },
  search_forums: { when: "forum post text", command: 'moodle forums search "QUERY" --unit UNIT', what: "Matching posts with unit and forum name maps.", instead: "find for activity names", refs: "query, optional unit or courseId and forumId", then: "thread with discussion_id", cost: "bounded forum scan; total covers scanned scope" },
  submit: { when: "upload assignment files", command: 'moodle submit "UNIT TASK" FILE... [--final]', what: "Upload local files into an assignment; returns the receipt Moodle shows afterwards.", instead: "item for status only", refs: "assignment id, same-site URL or UNIT TASK phrase; local file paths", then: "dry_run (default) only plans; show the plan to the person, then rerun with dry_run false; final submits for grading and cannot be undone; without a draft stage saving is the submission, so it is refused unless final is true", cost: "writes to Moodle" },
  file: { when: "download a file", command: 'moodle dl "UNIT TASK" --to DIR', what: "One authenticated file: an image as image content, anything else as embedded binary, at most 16 MiB.", instead: "item for file choices", refs: "id of a one-file activity, file or activity URL, or UNIT TASK phrase", then: "read the returned image or resource", cost: "binary content up to 16 MiB" },
  messages: { when: "messages", command: "moodle messages list", what: "Direct and group conversations with unread counts and the latest message.", instead: "conversation for messages", refs: "limit and offset", then: "conversation with id", cost: "20 conversations" },
  conversation: { when: "read a conversation", command: "moodle messages show ID", what: "A conversation's latest messages in chronological order; does not mark them read.", instead: "messages for conversation ids", refs: "conversation_id, limit and offset (from newest)", then: "increase offset for older messages", cost: "50 messages by default" },
  calendar: { when: "calendar events", command: "moodle calendar --days 14", what: "All course, user and site calendar events in the date window.", instead: "due for actionable deadlines", refs: "days and optional unit", then: "item for an activity", cost: "one page plus one view per month" },
} as const satisfies Record<string, Omit<Intent, "tool">>;

export type ToolName = keyof typeof intentMeta;

// cli-kit's view of the contracts: one Intent per MCP tool, with the tool name as the key.
export const intents: readonly Intent[] = Object.entries(intentMeta).map(([tool, c]) => ({
  tool, when: c.when, what: c.what, command: c.command, instead: c.instead, refs: c.refs, then: c.then, cost: c.cost,
}));

// Humans get the plain sentence; the agent contract is only useful in a tool catalog.
export function humanDescription(name: ToolName): string {
  return intentMeta[name].what;
}

// The catalog reads as prose because that is what a model reads; the fields stay
// separate so the skill table and the CLI help can reuse them.
export function intentDescription(name: ToolName): string {
  return toolDescription(intents.find((intent) => intent.tool === name) as Intent);
}
