import { toolDescription, type Intent } from "@bunizao/cli-kit/intents";

export const intentMeta = {
  home: { when: "dashboard", command: "moodle", what: "Today's date, timezone, items due soon, unread counts and each unit's current section.", instead: "due for longer deadline lists", refs: "days (default 14)", then: "unit or item", cost: "small" },
  due: { when: "deadlines", command: "moodle due [UNIT] --days 14", what: "Items due in a date window.", instead: "item for submission details", refs: "unit ref", then: "item with activity_id", cost: "20 rows" },
  units: { when: "unit names", command: "moodle courses", what: "Enrolled units with ids, codes and names.", instead: "unit for sections", refs: "none", then: "unit with name or id", cost: "small" },
  unit: { when: "a unit or section", command: "moodle UNIT [SECTION]", what: "Section index and current section; section returns its activities and files.", instead: "find for a named item", refs: "unit ref; optional section, limit, offset", then: "item or file with id", cost: "index ~4 KB; section ~0.5 KB" },
  find: { when: "find slides or a task", command: 'moodle find "QUERY" [UNIT]', what: "Ranked sections, activities and discussion subjects.", instead: "search_forums for post text; due for deadlines", refs: "query, optional unit ref", then: "item or file with id", cost: "20 rows" },
  item: { when: "submission or item detail", command: 'moodle UNIT "TASK"', what: "One activity in full: due date, status, grade, rubric feedback, files, page content, quiz attempts, or forum threads.", instead: "file for binary content; attempt for quiz answers", refs: "id, URL, or UNIT TASK; optional max_chars, offset", then: "file with id/URL, or attempt with id", cost: "one item" },
  attempt: { when: "a quiz attempt", command: "moodle attempt ID", what: "Quiz questions with your response, marks, correct answers and feedback.", instead: "item for the attempt list", refs: "attempt id or review URL", then: "item with quiz_id", cost: "one attempt" },
  grades: { when: "grades", command: "moodle grades [UNIT]", what: "Marked items; summary counts; all adds ungraded; feedback opt-in.", instead: "item for rubrics", refs: "unit; types: assign, quiz, h5pactivity", then: "offset; item id", cost: "20 rows" },
  news: { when: "announcements", command: "moodle news [UNIT]", what: "Latest announcement threads with first-post text.", instead: "search_forums for other discussions", refs: "optional unit ref", then: "thread with discussion id", cost: "5 rows" },
  thread: { when: "discussion posts", command: "moodle threads show ID", what: "Discussion posts with attachment links.", instead: "news for announcements", refs: "discussion_id, limit, offset", then: "increase offset until posts_total", cost: "20 posts" },
  search_forums: { when: "forum post text", command: 'moodle forums search "QUERY" --unit UNIT', what: "Matching posts with unit and forum maps.", instead: "find for activity names", refs: "query, optional unit/courseId/forumId", then: "thread with discussion_id", cost: "bounded forum scan" },
  submit: { when: "upload assignment files", command: 'moodle submit "UNIT TASK" FILE... [--final]', what: "Upload local files into an assignment and return the receipt.", instead: "item for status only", refs: "assignment ref and local file paths", then: "dry_run (default) only plans; confirm with user, then rerun dry_run false; final submits permanently; without a draft stage saving requires final true", cost: "writes to Moodle" },
  file: { when: "download a file", command: 'moodle dl "UNIT TASK" --to DIR', what: "One authenticated file: image as image, text as UTF-8 resource, binary <=256 KiB as resource, larger binaries as metadata.", instead: "item for file choices", refs: "file URL, activity URL, id, or UNIT TASK", then: "read content or download large binaries via moodle dl", cost: "bounded inline content" },
  messages: { when: "messages", command: "moodle messages list", what: "Direct and group conversations with unread counts and latest message.", instead: "conversation for messages", refs: "limit, offset", then: "conversation with id", cost: "20 rows" },
  conversation: { when: "read a conversation", command: "moodle messages show ID", what: "Latest messages in chronological order without marking read.", instead: "messages for conversation ids", refs: "conversation_id, limit, offset (from newest)", then: "increase offset for older messages", cost: "50 messages" },
  calendar: { when: "calendar events", command: "moodle calendar --days 14", what: "Course, user and site calendar events in a date window.", instead: "due for actionable deadlines", refs: "days, optional unit ref, limit, offset", then: "item for an activity", cost: "up to 50 rows" },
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
