import { VERSION } from "./version.js";

const CMD_TERM_WIDTH = 26;
const CMD_INDENT = 2 + CMD_TERM_WIDTH + 2; // 30
const OPT_TERM_WIDTH = 19;

function wrapDesc(text: string, width: number, indent: number): string {
  const maxWidth = width - indent;
  if (text.length <= maxWidth) return text;
  const words = text.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxWidth) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  const pad = " ".repeat(indent);
  return lines.join(`\n${pad}`);
}

/**
 * Zero-dependency fast-path renderer for root `moodle --help` / `-h` so common help
 * invocations avoid loading Commander, Zod, cli-kit, and the full command graph.
 * Verified byte-for-byte against `buildProgram().helpInformation()` across plain,
 * colored, 80-column, and wide TTY modes.
 */
export function renderRootHelp(color: boolean, terminal = color, width = 80): string {
  const b = (text: string) => (color ? `\u001b[1m${text}\u001b[22m` : text);
  const d = (text: string) => (color ? `\u001b[2m${text}\u001b[22m` : text);
  const c = (text: string) => (color ? `\u001b[36m${text}\u001b[39m` : text);

  const cmd = (styledTerm: string, rawLen: number, desc: string) =>
    terminal
      ? `  ${styledTerm}${" ".repeat(CMD_TERM_WIDTH - rawLen + 2)}${wrapDesc(desc, width, CMD_INDENT)}`
      : `  ${styledTerm}  ${desc}`;
  const opt = (flag: string, desc: string) =>
    terminal
      ? `  ${c(flag)}${" ".repeat(OPT_TERM_WIDTH - flag.length + 2)}${desc}`
      : `  ${c(flag)}  ${desc}`;

  const header = terminal
    ? [
        c("                     _ _"),
        c("  _ __  ___  ___  __| | |___"),
        c(" | '  \\/ _ \\/ _ \\/ _` | / -_)"),
        c(" |_|_|_\\___/\\___/\\__,_|_\\___|"),
        "",
        `Read Moodle and submit work from the command line  ${d(`v${VERSION}`)}`,
      ]
    : [
        `${b("moodle")} ${d(`v${VERSION}`)}`,
        "Read Moodle and submit work from the command line",
      ];

  return [
    ...header,
    "",
    b("Usage"),
    `  ${b("moodle")} ${d("[options]")} ${d("[command]")} ${d("[target...]")}`,
    "",
    b("Arguments"),
    `  ${b("target")}  Unit name, section, item phrase, or Moodle URL`,
    "",
    b("Get work done"),
    cmd(`${b("sync")} ${d("[unit]")}`, 11, "Mirror units into local folders"),
    cmd(`${b("download")}${d(", dl, get")} ${d("[ref...]")}`, 26, "Download an activity, a section or a file URL"),
    cmd(`${b("submit")} ${d("<ref>")} ${d("[files...]")}`, 23, "Upload files into an assignment"),
    cmd(b("submission"), 10, "Read or remove your assignment submission"),
    cmd(`${b("due")} ${d("[unit]")}`, 10, "Items due in a date window"),
    cmd(b("grades"), 6, "Inspect grades"),
    cmd(`${b("complete")} ${d("<ref>")}`, 14, "Mark an activity complete manually"),
    cmd(b("quiz"), 4, "Take a quiz (beta)"),
    "",
    b("Use with an agent"),
    cmd(b("skills"), 6, "Install the Moodle skill for coding agents"),
    cmd(b("mcp"), 3, "Private MCP server on Cloudflare"),
    cmd(b("commands"), 8, "Describe the complete command tree"),
    "",
    b("Browse and read"),
    cmd(`${b("find")} ${d("<query>")} ${d("[unit]")}`, 19, "Ranked sections, activities and discussion subjects"),
    cmd(`${b("open")} ${d("<ref>")}`, 10, "Open a unit or activity reference in the browser"),
    cmd(`${b("news")} ${d("[unit]")}`, 11, "Latest announcement threads with first-post text"),
    cmd(b("messages"), 8, "Read and send direct or group messages"),
    cmd(b("calendar"), 8, "Course, user and site calendar events in a date window"),
    cmd(`${b("courses")}${d(", units, projects")}`, 24, "Inspect enrolled units"),
    cmd(b("activities"), 10, "Inspect activities"),
    cmd(`${b("attempt")} ${d("<ref>")}`, 13, "Quiz questions with your response, marks, correct answers and feedback"),
    cmd(b("threads"), 7, "Inspect forum discussion threads"),
    cmd(b("forums"), 6, "Inspect forums"),
    "",
    b("Set up"),
    cmd(b("auth"), 4, "Session and keepalive utilities"),
    cmd(b("doctor"), 6, "Diagnose runtime, session and MCP setup"),
    cmd(b("update"), 6, "Update the CLI and its MCP Worker"),
    cmd(b("coverage"), 8, "Check which commands work on this site"),
    cmd(`${b("completion")} ${d("<shell>")}`, 18, "Print shell completion for zsh, bash or fish"),
    cmd(b("uninstall"), 9, "Remove background jobs, Worker and config"),
    "",
    b("Older views"),
    cmd(b("overview"), 8, "Show a compact multi-source overview"),
    cmd(b("todo"), 4, "List upcoming actionable timeline items"),
    cmd(b("alerts"), 6, "List notifications and message counts"),
    cmd(b("user"), 4, "Show authenticated user info"),
    "",
    b("Options"),
    opt("-V, --version", "Show the version"),
    opt("--json", "Emit JSON"),
    opt("--yaml", "Emit YAML"),
    opt("--table", "Emit a human-readable table"),
    opt("--fields <fields>", "Select top-level fields"),
    opt("-o, --output <file>", "Write output to a file"),
    opt("-v, --verbose", "Enable debug logging"),
    opt("--no-color", "Disable color output"),
    opt("-y, --yes", "Confirm mutations non-interactively"),
    opt("--dry-run", "Print the mutation plan without applying it"),
    opt("--no-cache", "Bypass session cache reads and writes"),
    opt("--fresh", "Bypass cached course list and site metadata"),
    opt("--pretty", "Indent JSON output"),
    opt("--limit <number>", "Maximum returned rows"),
    opt("--days <number>", "Deadline window in days"),
    opt("-h, --help", "Show help"),
    "",
    b("Try"),
    `  moodle sync  ${d("# every unit's files, kept current")}`,
    '  moodle submit UNIT "Assignment 2" report.pdf',
    `  moodle skills add  ${d("# let your coding agent read Moodle")}`,
    "",
    d("Run 'moodle <command> --help' for details on a command."),
    "",
  ].join("\n");
}

export function shouldColorRootHelp(
  stream: { isTTY?: boolean; hasColors?: () => boolean } | undefined,
  env: NodeJS.ProcessEnv = process.env,
  noColorFlag = false,
): boolean {
  if (noColorFlag || env.NO_COLOR || env.FORCE_COLOR === "0" || env.FORCE_COLOR === "false") return false;
  if (env.FORCE_COLOR || env.CLICOLOR_FORCE !== undefined) return true;
  return Boolean(stream?.isTTY) && (stream?.hasColors?.() ?? true);
}

export function rootHelpContext(
  stream: { isTTY?: boolean; hasColors?: () => boolean; columns?: number } | undefined,
  env: NodeJS.ProcessEnv = process.env,
  noColorFlag = false,
): { color: boolean; terminal: boolean; width: number } {
  const color = shouldColorRootHelp(stream, env, noColorFlag);
  const columns = stream === process.stdout && stream.isTTY && typeof stream.columns === "number" && stream.columns > 0
    ? stream.columns
    : undefined;
  // Matches cli-kit's styledHelp: Commander supplies helpWidth only for a real TTY,
  // and forced color also enables the styled terminal layout.
  const terminal = columns !== undefined || color;
  return { color, terminal, width: columns ?? 80 };
}
