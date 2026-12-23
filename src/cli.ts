import { activityRow, compactFileEntry, itemRow, postRow, stripEmpty } from "./results.js";
import { projectFields } from "./fields.js";
import { mkdir, readFile, rm, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { CACHE_DIR_NAME, CONFIG_DIR_NAME, ENV_MOODLE_BASE_URL, ENV_MOODLE_URL, MOODLE_SESSION_COOKIE_PREFIX } from "./constants.js";
import type { IntentService } from "./intents.js";
import { humanDescription, type ToolName } from "./intent-meta.js";
import { ReferenceError, normalize, resolveSection, splitUnitPhrase, withChildSections, type Candidate } from "./resolve.js";
import { renderScreen, tryLines } from "./screens.js";
import type { Writable } from "node:stream";
import { spawn } from "node:child_process";
import { Command } from "commander";
import {
  banner,
  colorEnabled,
  confirm,
  createProgram,
  createTheme,
  createUi,
  detectAudience,
  examples,
  helpSection,
  insertDefaultVerb,
  isInformationalExit,
  parseWithPrompts,
  render,
  reportError,
  normalizeError,
  resolveFormat,
  mutating,
  SHARED_NOUNS,
  writeOutput,
  type ArgumentFiller,
  type NounSpec,
  type OutputFormat,
  type Theme,
  type Ui,
} from "@bunizao/cli-kit";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MoodleClient } from "./client.js";
import type { ExtraCookie } from "./extra-cookies.js";
import type { UpdateOffer } from "./update-check.js";
import { isNewerVersion } from "./update-core.js";
import { AuthError, CliError, ConfigError, UsageError, asNetworkError } from "./errors.js";
import {
  formatAlerts,
  formatAuthStatus,
  formatCoverageCheck,
  formatCoverageCli,
  formatCoverageSite,
  formatCoverageSummary,
  formatDownloadResult,
  formatSyncResult,
  formatForumDiscussion,
  formatSubmissionReceipt,
  formatForumDiscussionRefs,
  formatForumActivities,
  formatKeepaliveResult,
  formatUser,
  formatAttemptFinish,
  formatAttemptPage,
  formatAttemptSummary,
} from "./formatters.js";
import type { EmbeddedMedia } from "./models.js";
import type { SyncResult } from "./sync.js";
import type { SubmissionReceipt } from "./moodle-assign-core.js";
import type { AttemptPage, QuizStartPlan } from "./moodle-quiz-core.js";
import { configureTerminalTables } from "./terminal-table.js";
import { MOODLE_TAGLINE, MOODLE_WORDMARK, showWordmark } from "./wordmark.js";
import { VERSION } from "./version.js";
import type { McpCommandOutput, McpCommandService } from "./mcp/cli.js";
import { isSiteUrl } from "./site-root.js";

interface CliIO {
  stdout?: NodeJS.WriteStream | { write(chunk: string): boolean };
  stderr?: NodeJS.WriteStream | { write(chunk: string): boolean };
  stdin?: NodeJS.ReadStream;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  rootArgs?: string[];
  mcpService?: McpCommandService;
  /** Set by runCli: the newer release a screen may show, and whether one did. */
  update?: UpdateOffer;
  /** Set by buildProgram: ends the loading spinner and flushes pending disk cache writes. */
  indicator?: { settle: () => void; flush?: () => Promise<void> };
}

interface Runtime {
  client: MoodleClient | null;
  /** A spinner owns stderr while this is set, so the request indicator stays quiet. */
  busy: boolean;
  getClient: (override?: { noCache?: boolean }) => Promise<MoodleClient>;
  baseUrl: () => Promise<string>;
  // hints: false for a receipt, where the generic "Try" commands are noise.
  output: (data: unknown, formatter: () => string, options: OutputCommandOptions, hints?: boolean) => Promise<void>;
  screen: (data: Record<string, unknown>, options?: OutputCommandOptions) => string;
  count: (key: "limit" | "days", local?: number, fallback?: number) => number | undefined;
}

interface OutputCommandOptions {
  json?: boolean;
  yaml?: boolean;
  table?: boolean;
  fields?: string;
  output?: string;
  pretty?: boolean;
}

export const NOUNS: readonly NounSpec[] = [
  { name: "submission", verbs: ["show", "remove"], defaultByArity: { 1: "show" } },
  { name: "messages", verbs: ["list", "show", "send", "read"], defaultByArity: { 0: "list", 1: "show" }, valueFlags: ["--limit", "--offset"] },
  SHARED_NOUNS.courses,
  { name: "activities", verbs: ["list", "show", "captions"], defaultByArity: { 0: "list", 1: "list" }, valueFlags: ["--limit", "--section", "--to"] },
  { ...SHARED_NOUNS.grades, valueFlags: ["--mode", "--types", "--limit", "--offset"] },
  {
    name: "forums",
    verbs: ["list", "show", "search", "post", "subscribe", "unsubscribe"],
    defaultByArity: { 0: "list", 1: "list" },
    valueFlags: ["--limit", "--course", "--forum", "--limit-forums", "--limit-discussions", "--unit", "--subject", "--text"],
  },
  { name: "threads", verbs: ["show", "reply"], defaultByArity: { 1: "show" }, valueFlags: ["--post", "--limit", "--offset", "--attach"] },
];

export function buildProgram(io: CliIO = {}): Command {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  // Every result goes through here: stdout shares the screen with the loading spinner on
  // stderr, so the spinner is erased first instead of clearing over the output later.
  const write = (text: string) => { settle(); return stdout.write(text); };
  const program = createProgram({ name: "moodle", version: VERSION, description: MOODLE_TAGLINE });
  banner(program, MOODLE_WORDMARK);
  program.configureOutput({
    writeOut: (text) => write(text),
    writeErr: (text) => stderr.write(text),
    outputError: () => undefined,
  });
  program.hook("preAction", (_command, actionCommand) => {
    resolveFormat(actionCommand.optsWithGlobals(), Boolean(stdout && "isTTY" in stdout && stdout.isTTY));
  });
  program.option("--no-cache", "Bypass session cache reads and writes.");
  program.option("--fresh", "Bypass cached course list and site metadata.");
  program.argument("[target...]", "Unit name, section, item phrase, or Moodle URL");
  program.option("--pretty", "Indent JSON output.");
  program.option("--limit <number>", "Maximum returned rows.", parsePositiveInt);
  program.option("--days <number>", "Deadline window in days.", parsePositiveInt);
  const verbose = program.options.find(option => option.long === "--verbose");
  if (verbose) { verbose.short = "-v"; verbose.flags = "-v, --verbose"; }
  program.showSuggestionAfterError(true);

  // Screens are the only place the terminal's real width matters; one helper keeps
  // every call site honest about it.
  const screen = (data: Record<string, unknown>, options: OutputCommandOptions = {}, intent?: ToolName) => renderScreen(data, {
    intent,
    // The dashboard is where a person looks, so it carries the offer on every run.
    update: data.home && io.update ? (io.update.shown = true, io.update) : undefined,
    // Terminals without a size report 0 columns; the default is better than 40.
    width: (stdout as Partial<NodeJS.WriteStream>).columns || undefined,
    color: !process.env.NO_COLOR && program.opts().color !== false && outputFormat({ ...program.opts(), ...options }, stdout) === "table",
  });
  configureTerminalTables({ color: () => colorEnabled(stdout as { isTTY?: boolean }, io.env) && program.opts().color !== false });

  // Commander hands a flag declared on both the program and a subcommand to the
  // program, so a local --limit or --days never arrives. What the user typed wins,
  // then the command's own default.
  const count = (key: "limit" | "days", local?: number, fallback?: number) => (program.opts()[key] as number | undefined) ?? local ?? fallback;

  const configOptions = () => ({ env: io.env, cwd: io.cwd, homeDir: io.homeDir, stdin: io.stdin, stderr: stderr as NodeJS.WritableStream, fetch: io.fetchImpl });
  // Load the site address and its configured cookies together so they stay
  // bound to this site and the clients created for it.
  const loadSite = async (): Promise<{ baseUrl: string; extraCookies: ExtraCookie[] }> => {
    const [{ loadConfig }, { parseSiteCookies }] = await Promise.all([
      import("./config.js"),
      import("./extra-cookies.js"),
    ]);
    const config = await loadConfig(configOptions());
    return { baseUrl: config.baseUrl, extraCookies: parseSiteCookies(config.cookies, config.baseUrl) };
  };
  // One animated spinner for the whole command, however many request batches run.
  // Batches arrive a few milliseconds apart, so ending it between them reads as flicker;
  // it waits a moment for the next batch and is settled before any output instead.
  let inflight = 0;
  let spinner: ReturnType<Ui["spinner"]> | undefined;
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  const settle = () => {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    showTimer = hideTimer = undefined;
    spinner?.clear();
    spinner = undefined;
  };
  if (io.indicator) {
    io.indicator.settle = settle;
    io.indicator.flush = () => runtime.client?.flushReadCache() ?? Promise.resolve();
  }
  const isSpinnerTty = () => Boolean("isTTY" in stderr && stderr.isTTY) && !program.opts().json && !program.opts().verbose && !io.rootArgs?.includes("--json") && !runtime.busy;
  const beginLoading = (): boolean => {
    const tty = isSpinnerTty();
    if (tty && inflight++ === 0) {
      clearTimeout(hideTimer);
      hideTimer = undefined;
      if (!spinner && !showTimer) {
        showTimer = setTimeout(() => {
          showTimer = undefined;
          if (inflight === 0 || runtime.busy) return;
          spinner = createUi({ input: io.stdin ?? process.stdin, output: stderr as Writable, interactive: true }).spinner();
          spinner.start("Loading Moodle");
        }, 120);
      }
    }
    return tty;
  };
  const endLoading = (tty: boolean) => {
    if (tty && --inflight === 0 && spinner) hideTimer = setTimeout(settle, 250);
  };
  let busy = false;
  const runtime: Runtime = {
    client: null,
    get busy() { return busy; },
    // A command's own spinner or prompt takes stderr over from the loading spinner.
    set busy(value: boolean) { if (value) settle(); busy = value; },
    screen,
    count,
    baseUrl: async () => (await loadSite()).baseUrl,
    getClient: async (override?: { noCache?: boolean }) => {
      if (!runtime.client || override?.noCache) {
        const loadingAuth = beginLoading();
        try {
          const site = await loadSite();
          let baseUrl = site.baseUrl;
          const extraCookies = site.extraCookies;
          const { createMoodleClient } = await import("./client.js");
          const noCache = override?.noCache ?? Boolean(program.opts().cache === false);
          const connect = () => createMoodleClient(baseUrl, {
            env: io.env,
            extraCookies,
            fetchImpl: async (input, init) => {
              const started = Date.now();
              const tty = beginLoading();
              try { return await (io.fetchImpl ?? fetch)(input, init); }
              finally {
                endLoading(tty);
                if (program.opts().verbose) {
                  const url = new URL(input instanceof Request ? input.url : String(input));
                  const methods = url.pathname.endsWith("/lib/ajax/service.php") ? url.searchParams.get("info") ?? "" : "";
                  stderr.write(`${init?.method ?? "GET"} ${url.pathname}${methods ? ` (${methods})` : ""} ${Date.now() - started}ms\n`);
                }
              }
            },
            homeDir: io.homeDir,
            enableReadCache: !io.fetchImpl || io.homeDir !== undefined,
            noCache,
            fresh: Boolean(program.opts().fresh),
          });
          try {
            runtime.client = await connect();
          } catch (error) {
            // A saved address that is not the install root fails here first; the site says
            // where it really lives, so fix the address before asking anyone to sign in.
            const { correctBaseUrl } = await import("./config.js");
            const correction = await correctBaseUrl(baseUrl, configOptions());
            if (correction?.kind === "absent") {
              // A firewall page can look like "not Moodle", so a person still gets the sign-in
              // attempt; an agent gets the likelier cause instead of an auth error it cannot fix.
              const hint = "Run `moodle auth site <address of any Moodle page>`, or check that the site is up.";
              if (!human()) throw new ConfigError(`No Moodle answered at ${correction.from}.`, hint);
              settle();
              stderr.write(`No Moodle answered at ${correction.from}. ${hint}\n`);
            } else if (correction?.envVar) {
              throw new ConfigError(`${correction.envVar} points to ${correction.from}, but Moodle lives at ${correction.to}.`, `Set ${correction.envVar}=${correction.to}`);
            } else if (correction) {
              settle();
              stderr.write(`Moodle lives at ${correction.to}; updated ${correction.savedTo}.\n`);
              baseUrl = correction.to;
              try {
                runtime.client = await connect();
                return runtime.client;
              } catch (retryError) {
                error = retryError;
              }
            }
            // A person with no session is walked through the browser sign-in once; an agent gets the auth error.
            if (!(error instanceof AuthError) || !human()) throw error;
            settle();
            await signIn(baseUrl, extraCookies);
            runtime.client = await connect();
          }
        } finally {
          endLoading(loadingAuth);
        }
      }
      return runtime.client;
    },
    output: async (data, formatter, options, hints = true) => {
      settle();
      const merged = { ...program.opts(), ...options } as OutputCommandOptions;
      const format = outputFormat(merged, stdout);
      const human = format === "table" ? formatter() : "";
      const text = format === "table"
        ? `${human}${!hints || human.includes("Try  ") ? "" : `\n\n${tryLines(["moodle due", "moodle courses", "moodle --help"])}`}\n`
        : format === "json"
          ? render(projectFields(data, merged.fields), { format, pretty: Boolean(merged.pretty) })
          : render(projectFields(data, merged.fields), { format });
      if (io.stdout && !merged.output) {
        write(text);
      } else {
        await writeOutput(text, { output: merged.output });
      }
      if (format === "table" && !merged.output && Boolean("isTTY" in stderr && stderr.isTTY) && (runtime.client?.readCacheHits() ?? 0) > 0) {
        const useColor = colorEnabled(stderr as { isTTY?: boolean }, io.env) && program.opts().color !== false;
        const note = "(cached · pass --fresh for live)";
        stderr.write(useColor ? `\x1b[2m${note}\x1b[0m\n` : `${note}\n`);
      }
    },
  };
  let mcpService: McpCommandService | undefined = io.mcpService;
  const getMcpService = async (): Promise<McpCommandService> => {
    if (!mcpService) {
      const { createMcpCommandService } = await import("./mcp/cli.js");
      mcpService = createMcpCommandService({
        env: io.env,
        cwd: io.cwd,
        homeDir: io.homeDir,
        stdin: io.stdin,
        stdout: stdout as NodeJS.WritableStream,
        stderr: stderr as NodeJS.WritableStream,
        fetchImpl: io.fetchImpl,
        // Progress goes to stderr and the summary to stdout, so both streams must want colour.
        color: () => colorEnabled(stdout as { isTTY?: boolean }, io.env)
          && colorEnabled(stderr as { isTTY?: boolean }, io.env)
          && program.opts().color !== false,
      });
    }
    return mcpService;
  };

  const makeService = async (client: MoodleClient): Promise<IntentService> => {
    const [{ createIntentService }, { createMoodleGateway }] = await Promise.all([
      import("./intents.js"),
      import("./mcp/gateway.js"),
    ]);
    return createIntentService(createMoodleGateway(client));
  };

  const execute = async (name: ToolName, args: Record<string, unknown>, options: OutputCommandOptions = {}, service?: IntentService) => {
    const runner = service ?? await makeService(await runtime.getClient());
    const result = await runner.run(name, args);
    await runtime.output(result, () => screen(result, options, name), options);
  };

  // One rule for who is on the other end: a person at a terminal reading a table. Anyone
  // else (a pipe, --json, an agent's shell) gets errors with the flag to pass, never a prompt.
  const human = () => detectAudience({
    stdin: io.stdin ?? process.stdin,
    stdout: { isTTY: Boolean(stdout && "isTTY" in stdout && stdout.isTTY) },
    env: io.env ?? process.env,
    format: outputFormat(program.opts(), stdout),
  }) === "human";

  const theme = (): Theme => createTheme(colorEnabled(stderr as { isTTY?: boolean }, io.env) && program.opts().color !== false);

  // First run on this machine: the wordmark, one note, then whichever sign-in the person picks.
  const signIn = async (baseUrl: string, extraCookies: ExtraCookie[]): Promise<void> => {
    const [
      { signInInteractively },
      { browserCookieStores, cookieStoresBlocked },
      { getAuthenticatedSession, getAuthenticatedSessionWithBrowserFallback },
      { installKeepalive, keepaliveStatus },
    ] = await Promise.all([
      import("./onboarding.js"),
      import("./cookie-stores.js"),
      import("./auth.js"),
      import("./keepalive.js"),
    ]);
    const ui = createUi({ input: io.stdin ?? process.stdin, output: stderr as Writable, interactive: true });
    const auth = { env: io.env, fetch: io.fetchImpl, homeDir: io.homeDir, extraCookies, captureMobileToken: true };
    runtime.busy = true;
    try {
      await signInInteractively(ui, {
        baseUrl,
        platform: process.platform,
        showWordmark,
        storesBlocked: async () => cookieStoresBlocked(await browserCookieStores({ homeDir: io.homeDir })),
        openInBrowser: async url => { if (!await openInBrowser(url)) throw new Error("Could not open the browser."); },
        readBrowserSession: () => getAuthenticatedSession(baseUrl, { ...auth, noCache: true, nonInteractive: true }),
        browserLogin: onBrowserOpened => getAuthenticatedSessionWithBrowserFallback(baseUrl, { ...auth, onBrowserOpened }),
        pasteLogin: () => pasteLogin(baseUrl, true, extraCookies),
        keepaliveInstalled: async () => (await keepaliveStatus(io.homeDir)).installed,
        installKeepalive: () => installKeepalive({ homeDir: io.homeDir }),
      });
      await (await import("./read-cache.js")).clearFileReadCache(io.homeDir);
    } finally {
      runtime.busy = false;
    }
  };

  const choose = async <T>(action: () => Promise<T>, retry: (id: number) => Promise<T>): Promise<T> => {
    try { return await action(); } catch (error) {
      if (!(error instanceof ReferenceError) || error.code !== "ambiguous" || !human()) throw error;
      const ui = createUi({ input: io.stdin ?? process.stdin, output: stderr as Writable, interactive: true });
      const hint = (c: Candidate) => c.code ?? c.type;
      const chosen = await ui.select(error.message, error.candidates.map(c => ({ value: c.id, label: c.name, ...(hint(c) ? { hint: hint(c) } : {}) })));
      return await retry(chosen);
    }
  };

  program.action(async (targets: string[], options: Record<string, unknown>) => {
    const merged = { ...parseRootOutputOptions(io.rootArgs ?? []), ...options };
    if (!targets.length) return execute("home", { days: program.opts().days }, merged);
    if (targets.length === 1 && (await import("./url-resolver.js")).looksLikeUrl(targets[0])) return dispatchUrl(runtime, targets[0], merged);
    if (targets[0] === "unit") throw new UsageError("Unknown command 'unit'.", "Did you mean 'courses'? Run moodle courses.");
    const client = await runtime.getClient();
    const [courses, service] = await Promise.all([client.getCourses(), makeService(client)]);
    const parsed = await choose(async () => splitUnitPhrase(targets.join(" "), courses), async id => ({ course: courses.find(c => c.id === id)!, query: targets.slice(1).join(" ") }));
    // A bare number that is not a unit id or whole unit code is an activity id, as every screen prints them.
    if (!parsed && targets.length === 1 && /^\d+$/u.test(targets[0])) return execute("item", { ref: Number(targets[0]) }, merged, service);
    if (!parsed) {
      // A bare target is a place to go, not a forum search: an unmatched one is an
      // error with the site's own unit list, not an empty result and exit 0.
      const query = targets.join(" ");
      const rows = await service.find(query, undefined, undefined, false);
      if (!rows.length) {
        throw new ReferenceError("not_found", `No unit or item matches '${query}'. Your units: ${courses.map(c => c.shortname || c.fullname).join(", ")}.`, courses.map(c => ({ id: c.id, name: c.fullname || c.shortname, code: c.shortname || undefined })));
      }
      const limit = Number(program.opts().limit ?? 20);
      const { intentContracts } = await import("./intent-contract.js");
      const result = intentContracts.find.output.parse(stripEmpty({
        results: rows.slice(0, limit).map(({ activity, ...row }) => ({ ...row, files: activity?.file_entries?.map(compactFileEntry) })),
        total: rows.length,
      })) as Record<string, unknown>;
      return runtime.output(result, () => screen(result, merged, "find"), merged);
    }
    const unit = parsed.course.id;
    const query = parsed.query;
    if (["grades", "news", "due"].includes(query)) return execute(query as ToolName, { unit, limit: program.opts().limit }, merged, service);
    if (query === "files") return execute("find", { query: "*", unit, types: ["resource", "folder"], limit: program.opts().limit }, merged, service);
    if (query === "forums") {
      const { createMoodleGateway } = await import("./mcp/gateway.js");
      const rows = await createMoodleGateway(client).listForums({ courseId: unit });
      return runtime.output({ forums: rows.map(f => ({ id: f.id, name: f.name, unit_id: f.course_id })), total: rows.length }, () => formatForumActivities(rows), merged);
    }
    if (!query) {
      if (outputFormat(merged, stdout) === "table") {
        const [unitData, dueData, newsData] = await Promise.all([
          service.run("unit", { unit }),
          service.run("due", { unit }),
          service.run("news", { unit, limit: 1 }),
        ]);
        let data = unitData;
        // The label, not the bare name: a nested child's own name ("Own time") repeats.
        const current = (data.unit as { current_section?: { name: string } }).current_section;
        if (current) data = await service.run("unit", { unit, section: current.name }).catch((error: unknown) => {
          if (error instanceof ReferenceError) return data;
          throw error;
        });
        data = { ...data, ...dueData, ...newsData };
        return runtime.output(data, () => screen(data), merged);
      }
      const data = await service.run("unit", { unit });
      return runtime.output(data, () => screen(data), merged);
    }
    const sections = await service.sections(unit);
    try {
      const namedSection = sections.some(section => normalize(section.name).includes(normalize(query)));
      const numberedSection = /^\d+$/u.test(query) || /^\S+\s+\d+$/u.test(query);
      if (!namedSection && !numberedSection) throw new ReferenceError("not_found", "Not a section reference.", []);
      resolveSection(query, sections);
      return await execute("unit", { unit, section: query }, merged, service);
    } catch (error) { if (!(error instanceof ReferenceError)) throw error;
      if (error.code === "ambiguous") {
        return choose(async () => { throw error; }, async id => {
          const chosen = sections.find(section => section.id === id)!;
          const [{ createIntentService }, { createMoodleGateway }] = await Promise.all([import("./intents.js"), import("./mcp/gateway.js")]);
          const result = await createIntentService({ ...createMoodleGateway(client), getCourse: async () => ({ course: parsed.course, sections: [chosen] }) }).run("unit", { unit, section: chosen.name });
          await runtime.output(result, () => screen(result), merged);
        });
      }
    }
    return choose(() => execute("item", { ref: `${parsed.course.shortname || parsed.course.fullname} ${query}` }, merged, service), id => execute("item", { ref: id }, merged, service));
  });

  for (const name of ["due", "news"] as const) {
    const command = addOutputOptions(program.command(name).description(humanDescription(name)).argument("[unit]", "Unit code, name, id or URL"));
    if (name === "due") command.option("--days <number>", "Deadline window in days.", parsePositiveInt);
    command
      .option("--limit <number>", "Maximum returned rows.", parsePositiveInt)
      .action(async (unit: string | undefined, options: OutputCommandOptions & { days?: number; limit?: number }) => execute(name, { unit, limit: count("limit", options.limit), ...(name === "due" ? { days: count("days", options.days) } : {}) }, options));
  }
  addOutputOptions(program.command("find").description(humanDescription("find")).argument("<query>", "Words to look for").argument("[unit]", "Unit code, name, id or URL"))
    .option("--limit <number>", "Maximum returned rows.", parsePositiveInt)
    .option("--types <types>", "Comma-separated activity types.")
    .action(async (query: string, unit: string | undefined, options: OutputCommandOptions & { limit?: number; types?: string }) => execute("find", { query, unit, limit: count("limit", options.limit), types: options.types?.split(",") }, options));
  addOutputOptions(program.command("attempt").description(humanDescription("attempt")).argument("<ref>", "Quiz attempt id or review URL"))
    .action(async (ref: string, options: OutputCommandOptions) => execute("attempt", { attempt: ref }, options));
  // Maintainer aid: parser work needs the real page markup, and the browser session is
  // only readable from here. Hidden from help and the generated contract on purpose.
  const dev = program.command("dev", { hidden: true }).description("Maintainer utilities.");
  dev.command("fetch").description("Print a same-site page as HTML with the session; sesskey values are redacted.").argument("<url>")
    .action(async (url: string) => {
      const client = await runtime.getClient();
      if (!isSiteUrl(client.baseUrl, url)) throw new UsageError("The URL must belong to the configured Moodle site.");
      const html = await (await client.requestAbsolute(url)).text();
      write(`${redactSesskey(html)}\n`);
    });
  addOutputOptions(mutating(program.command("update").description("Update the package and redeploy the managed MCP Worker when either is behind.").summary("Update the CLI and its MCP Worker")))
    .option("--check", "Report versions without installing or deploying.")
    .option("--quiet", "Print nothing; refresh the cached version only.")
    .action(async (options: OutputCommandOptions & { check?: boolean; quiet?: boolean }) => {
      const { refreshLatestVersion, runUpdate } = await import("./update-check.js");
      const updateOptions = { homeDir: io.homeDir, env: io.env, fetchImpl: io.fetchImpl };
      if (options.quiet) { await refreshLatestVersion(updateOptions); return; }
      const worker = await (await getMcpService()).workerState();
      const palette = theme();
      const workerLine = worker === null ? [] : [`${palette.dim("Worker:")} ${palette.status(worker.behind ? "behind this package" : worker.ready ? "current" : "not ready", { current: "success", "behind this package": "warning", "not ready": "danger" })}`];
      if (options.check) {
        const latest = await refreshLatestVersion(updateOptions);
        const available = isNewerVersion(latest ?? undefined, VERSION);
        const report = { current: VERSION, latest, update_available: available, ...(worker ? { worker_behind: worker.behind, worker_ready: worker.ready } : {}) };
        await runtime.output(report, () => [
          `${palette.dim("moodle-cli:")} ${palette.key(VERSION)} ${available ? palette.tone("warning", `→ ${latest} available`) : latest ? palette.dim("(latest)") : palette.tone("warning", "(npm unreachable)")}`,
          ...workerLine,
          ...(available || worker?.behind ? ["", tryLines(["moodle update"])] : []),
        ].join("\n"), options);
        return;
      }
      if (program.opts().dryRun) {
        const latest = await refreshLatestVersion(updateOptions);
        const steps = [...(isNewerVersion(latest ?? undefined, VERSION) ? [`install moodle-cli ${latest}`] : []), ...(worker?.behind ? ["redeploy the Worker"] : [])];
        await runtime.output({ planned: steps, current: VERSION, latest }, () => (steps.length ? `Would ${steps.join(", then ")}.` : "Nothing to do; everything is current."), options);
        return;
      }
      const report = await runUpdate({ ...updateOptions, workerBehind: worker?.behind });
      const stale = worker && !worker.ready && !report.deployed ? [`${palette.tone("warning", "The Worker is deployed but not answering.")} ${tryLines(["moodle mcp status"])}`] : [];
      await runtime.output({ ...report, ...(worker ? { worker_ready: worker.ready } : {}) }, () => [palette.tone(report.ok ? (report.updated || report.deployed ? "success" : "muted") : "danger", report.note), ...stale].join("\n"), options);
      // Automation reads the exit code, so a failed installer or deploy cannot end in 0.
      if (!report.ok) throw new CliError("upstream", report.note);
    });
  addOutputOptions(mutating(program.command("submit").description(humanDescription("submit")).summary("Upload files into an assignment").argument("<ref>", "Assignment id, URL, or UNIT TASK phrase").argument("[files...]", "Local files to upload")))
    .option("--final", "Also submit for grading. Moodle does not allow undoing this.")
    .option("--text <text>", "Online text to save; blank lines preserve paragraphs.")
    .option("--text-file <path>", "Read online text from a Markdown, text or HTML file.")
    .option("--replace", "Remove the files already in the submission first.")
    .option("--accept-statement", "Agree to the site's submission statement when it requires one.")
    .action(async (ref: string, files: string[], options: OutputCommandOptions & { final?: boolean; replace?: boolean; acceptStatement?: boolean; text?: string; textFile?: string }) => {
      const interactive = human();
      // Same rule cli-kit's confirm applies, checked before the plan touches the site or the files.
      if (!program.opts().dryRun && !program.opts().yes && !interactive) throw new UsageError("Mutation requires --yes when stdin is not interactive.", "Run with --dry-run to see the plan first.");
      const [{ readSubmissionFiles, readSubmissionText, resolveSubmissionPath }, { submissionReceiptOf }] = await Promise.all([
        import("./submit.js"),
        import("./moodle-assign-core.js"),
      ]);
      const cwd = io.cwd ?? process.cwd();
      // Fail fast on missing local files or conflicting text flags before touching Keychain/network.
      await readSubmissionText({ text: options.text, textFile: options.textFile, cwd });
      if (files.length) await readSubmissionFiles(files, cwd);
      const client = await runtime.getClient();
      const service = await makeService(client);
      const args = { ...(options.text !== undefined ? { text: options.text } : {}), ...(options.textFile ? { text_file: resolveSubmissionPath(options.textFile, cwd) } : {}), files: files.map(file => resolveSubmissionPath(file, cwd)), final: Boolean(options.final), replace: Boolean(options.replace), accept_statement: Boolean(options.acceptStatement) };
      // The plan reads the files and every Moodle page the upload needs, so most refusals happen before any prompt.
      const plan = await choose(() => service.run("submit", { ref, ...args, dry_run: true }), id => service.run("submit", { ref: id, ...args, dry_run: true }));
      const planned = submissionReceiptOf(plan.submission);
      if (program.opts().dryRun) return runtime.output(plan, () => formatSubmissionReceipt(planned), options);
      if (!await confirm({ summary: submissionSummary(planned, args.final, theme()) }, { yes: Boolean(program.opts().yes), dryRun: false, interactive, input: io.stdin ?? process.stdin, output: stderr as Writable })) return;
      // The upload is the one long step a person watches, so it gets a spinner that names each file.
      const spin = interactive ? createUi({ input: io.stdin ?? process.stdin, output: stderr as Writable, interactive: true }).spinner() : undefined;
      runtime.busy = true;
      spin?.start("Preparing the upload");
      let result: Record<string, unknown>;
      try {
        const [{ createIntentService }, { createMoodleGateway }] = await Promise.all([import("./intents.js"), import("./mcp/gateway.js")]);
        const live = createIntentService(createMoodleGateway(client, { onSubmitProgress: message => spin?.message(message) }));
        result = await live.run("submit", { ref: planned.id, ...args, dry_run: false });
        const receipt = submissionReceiptOf(result.submission);
        spin?.stop(receipt.uploads.length ? `Uploaded ${receipt.uploads.map(file => file.name).join(", ")} to ${receipt.name}` : `Submitted ${receipt.name}`);
      } catch (error) {
        spin?.error("The upload did not complete");
        throw error;
      } finally {
        runtime.busy = false;
      }
      await runtime.output(result, () => formatSubmissionReceipt(submissionReceiptOf(result.submission)), options);
    });
  const submission = program.command("submission").description("Read or remove your assignment submission.");
  addOutputOptions(submission.command("show").argument("<ref>", "Assignment id, URL or UNIT TASK phrase"))
    .action(async (ref: string, options: OutputCommandOptions) => {
      const client = await runtime.getClient();
      const service = await makeService(client);
      const result = await choose(() => service.run("item", { ref }), id => service.run("item", { ref: id }));
      const item = result.item as Record<string, unknown>;
      if (item.type !== "assign") throw new UsageError("Choose an assignment to read its submission.");
      await runtime.output({ submission: { id: item.id, name: item.name, status: item.submission_status, ...(item.submission as object ?? {}) } }, () => runtime.screen(result, options), options);
    });
  addOutputOptions(mutating(submission.command("remove").argument("<ref>", "Assignment id, URL or UNIT TASK phrase")))
    .action(async (ref: string, options: OutputCommandOptions) => {
      if (!program.opts().dryRun && !program.opts().yes && !human()) throw new UsageError("Mutation requires --yes when stdin is not interactive.", "Run with --dry-run to see the plan first.");
      const client = await runtime.getClient();
      const service = await makeService(client);
      const result = await choose(() => service.run("item", { ref }), id => service.run("item", { ref: id }));
      const item = result.item as Record<string, unknown>;
      if (item.type !== "assign") throw new UsageError("Choose an assignment to remove its submission.");
      const plan = await client.removeAssignmentSubmission(Number(item.id), true);
      if (program.opts().dryRun) return runtime.output({ submission: plan }, () => `Would remove the submission for ${plan.name}${plan.group ? ` (shared by ${plan.group})` : ""}.`, options);
      if (!await confirm({ summary: `Remove all submitted files and online text from ${plan.name}${plan.group ? ` for everyone in ${plan.group}` : ""}?` }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
      const receipt = await client.removeAssignmentSubmission(Number(item.id));
      await runtime.output({ submission: receipt }, () => `Removed the submission for ${receipt.name}.`, options);
    });
  const quiz = program.command("quiz").description("Take a quiz: start an attempt, answer questions, finish it. Beta.").summary("Take a quiz (beta)");
  quiz.addHelpText("after", `\n${QUIZ_NOTICE.join("\n")}\n`);
  // Every quiz write needs an informed yes: the notice is part of the prompt, and a pipe must pass --yes.
  const quizConsent = async (summary: string): Promise<boolean> => {
    const palette = theme();
    if (!program.opts().yes && !human()) throw new UsageError("Quiz actions need --yes when stdin is not interactive.", QUIZ_NOTICE.join(" "));
    const notice = [palette.tone("warning", "BETA"), ...QUIZ_NOTICE.map(line => palette.dim(line))].join("\n");
    return confirm({ summary: `${notice}\n\n${summary}` }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() });
  };
  const attemptNext = (page: AttemptPage): string[] => {
    const sequential = page.navigation_method === "sequential";
    // A sequential quiz has locked its earlier pages, so their gaps are no longer the next step.
    const open = page.navigation.find(entry => entry.number !== "i" && /not yet|not answered/iu.test(entry.state) && (!sequential || entry.page >= page.page));
    if (!open) return [`moodle quiz finish ${page.attempt} ${page.quiz_id}`];
    if (open.page === page.page) {
      const question = page.questions.find(item => item.slot === open.slot);
      const values = question?.kind === "fields" && question.fields?.length
        ? question.fields.map((_, index) => `--value <${index + 1}>`).join(" ")
        : "<answer>";
      return [`moodle quiz answer ${page.attempt} ${page.quiz_id} ${open.number} ${values}`];
    }
    return [`moodle quiz show ${page.attempt} ${page.quiz_id} --page ${sequential ? page.page + 2 : open.page + 1}`];
  };
  const showPage = (page: AttemptPage, palette: Theme) => `${palette.tone("warning", "BETA")} ${formatAttemptPage(page)}\n\n${tryLines(attemptNext(page))}`;
  addOutputOptions(mutating(quiz.command("start").description("Start a new attempt, or continue the one in progress, and show its first page.").argument("<ref>", "Quiz id, URL, or UNIT TASK phrase")))
    .option("--password <password>", "Quiz access password for scripts; at a terminal you are asked for it instead.")
    .action(async (ref: string, options: OutputCommandOptions & { password?: string }) => {
      const client = await runtime.getClient();
      const service = await makeService(client);
      const id = await choose(() => service.resolveItem(ref), id => Promise.resolve(id));
      // Read the quiz first: the consent has to name the time limit and the attempt it uses,
      // because the start below clicks through Moodle's own pre-flight confirmation.
      const plan = await client.planQuizStart(id);
      if (program.opts().dryRun) return runtime.output({ planned: plan }, () => quizStartSummary(plan, theme()), options);
      if (!await quizConsent(quizStartSummary(plan, theme()))) return;
      // The password is only asked for when Moodle's pre-flight form wants one, so most quizzes never see a prompt.
      const password = async (): Promise<string | null> => {
        if (options.password) return options.password;
        const input = io.stdin ?? process.stdin;
        if (!human() || !input.isTTY) return null;
        const { readSecretLine } = await import("./secret-input.js");
        return readSecretLine(input, stderr as NodeJS.WritableStream, "Quiz password (not echoed): ");
      };
      const page = await client.startQuizAttempt(id, { password });
      await runtime.output({ attempt: page }, () => showPage(page, theme()), options);
    });
  addOutputOptions(quiz.command("show").description("Show one page of an attempt in progress: questions, options and saved answers.").argument("<attempt>", "Attempt id").argument("<quiz>", "Quiz id"))
    .option("--page <n>", "Page number, starting at 1.", parsePositiveInt)
    .action(async (attempt: string, quizId: string, options: OutputCommandOptions & { page?: number }) => {
      const ids = [parsePositiveInt(attempt), parsePositiveInt(quizId)] as const;
      const client = await runtime.getClient();
      let page = await client.getQuizAttemptPage(...ids);
      const wanted = options.page === undefined ? page.page : options.page - 1;
      if (wanted !== page.page) {
        // In a sequential quiz, opening the next page is a write: the current page locks for good.
        const advance = page.navigation_method === "sequential" && wanted === page.page + 1;
        const lock = `Open page ${wanted + 1}. This quiz moves forward only: page ${page.page + 1} locks and you cannot go back to it.`;
        if (advance && program.opts().dryRun) return runtime.output({ planned: "advance", attempt: ids[0], quiz_id: ids[1], page: wanted + 1 }, () => `Would ${lock.charAt(0).toLowerCase()}${lock.slice(1)}`, options);
        if (advance && !await quizConsent(theme().tone("warning", lock))) return;
        page = await client.getQuizAttemptPage(...ids, wanted, { advance });
      }
      await runtime.output({ attempt: page }, () => showPage(page, theme()), options);
    });
  const collectValue = (value: string, previous: string[] = []): string[] => [...previous, value];
  addOutputOptions(mutating(quiz.command("answer").description("Save an answer: choice letters (b or a,c) or text.").argument("<attempt>", "Attempt id").argument("<quiz>", "Quiz id").argument("<question>", "Question number as shown").argument("[answer]", "Option letters or answer text")))
    .option("--from <file>", "Read the answer text from a file.")
    .option("--value <value>", "Value; repeat for multi-field questions.", collectValue)
    .action(async (attempt: string, quizId: string, question: string, answer: string | undefined, options: OutputCommandOptions & { from?: string; value?: string[] }) => {
      const value = options.from ? await readFile(path.resolve(io.cwd ?? process.cwd(), options.from), "utf8") : answer;
      const values = options.value?.length ? options.value : undefined;
      if (options.from && values) throw new UsageError("Use either --from or --value, not both.");
      if (answer && values) throw new UsageError("Use either the positional answer or --value, not both.");
      const previewValue = values ? values.join("; ") : (value ?? "").trim();
      if (!previewValue) throw new UsageError("Give the answer as an argument or with --from <file>.");
      const request = { attemptId: parsePositiveInt(attempt), quizId: parsePositiveInt(quizId), question, value: value ?? "", ...(values ? { values } : {}) };
      const palette = theme();
      const preview = previewValue.length > 80 ? `${previewValue.slice(0, 77)}...` : previewValue;
      if (program.opts().dryRun) return runtime.output({ planned: "answer", ...request }, () => `Would answer question ${question} of attempt ${attempt} with: ${preview}`, options);
      if (!await quizConsent(`Save ${palette.subject(preview)} as the answer to question ${palette.target(question)} of attempt ${attempt}.`)) return;
      const client = await runtime.getClient();
      const page = await client.answerQuizQuestion(request);
      await runtime.output({ attempt: page }, () => showPage(page, palette), options);
    });
  addOutputOptions(mutating(quiz.command("finish").description("Submit the attempt for grading. Moodle does not allow undoing this.").argument("<attempt>", "Attempt id").argument("<quiz>", "Quiz id")))
    .action(async (attempt: string, quizId: string, options: OutputCommandOptions) => {
      const ids = [parsePositiveInt(attempt), parsePositiveInt(quizId)] as const;
      const client = await runtime.getClient();
      const summary = await client.getQuizAttemptSummary(...ids);
      if (program.opts().dryRun) return runtime.output({ planned: "finish", summary }, () => formatAttemptSummary(summary), options);
      const palette = theme();
      const open = summary.rows.filter(row => /not yet answered/iu.test(row.state));
      const warning = open.length ? `\n${palette.tone("danger", `${open.length} question${open.length === 1 ? "" : "s"} not yet answered: ${open.map(row => row.number).join(", ")}`)}` : "";
      if (!await quizConsent(`${formatAttemptSummary(summary)}${warning}\n${palette.tone("warning", "Submit all and finish. Moodle does not allow undoing this.")}`)) return;
      const receipt = await client.finishQuizAttempt(...ids);
      await runtime.output({ finished: receipt }, () => formatAttemptFinish(receipt), options);
    });
  addOutputOptions(mutating(program.command("complete").description("Mark an activity complete manually.").argument("<ref>", "Activity id, URL or UNIT TASK phrase")))
    .option("--undo", "Mark the activity incomplete.")
    .action(async (ref: string, options: OutputCommandOptions & { undo?: boolean }) => {
      const client = await runtime.getClient();
      const id = await (await makeService(client)).resolveItem(ref);
      if (!await confirm({ summary: `Mark activity ${id} ${options.undo ? "incomplete" : "complete"}?` }, { yes: Boolean(program.opts().yes), dryRun: Boolean(program.opts().dryRun), interactive: human() })) {
        if (program.opts().dryRun) await runtime.output({ completion: { id, completed: !options.undo }, dry_run: true }, () => `Would mark ${id} ${options.undo ? "incomplete" : "complete"}.`, options);
        return;
      }
      const receipt = await client.completeActivity(id, !options.undo);
      await runtime.output({ completion: receipt }, () => `Activity ${id}: ${receipt.completion ? "complete" : "incomplete"}.`, options);
    });
  addOutputOptions(program.command("open").description("Open a unit or activity reference in the browser.").argument("<ref>", "Unit or activity id, URL, or UNIT TASK phrase"))
    .action(async (ref: string, options: OutputCommandOptions) => {
      const client = await runtime.getClient();
      const { looksLikeUrl, resolveTopLevelUrl } = await import("./url-resolver.js");
      let url: string;
      if (looksLikeUrl(ref)) { await resolveTopLevelUrl(client.baseUrl, ref); url = ref; }
      else {
        const parsed = splitUnitPhrase(ref, await client.getCourses());
        if (parsed && !parsed.query) url = `${client.baseUrl}/course/view.php?id=${parsed.course.id}`;
        else { const id = await (await makeService(client)).resolveItem(ref); const item = await client.getActivity(id); url = item.url; }
      }
      if (!url || !/^https?:/u.test(url)) throw new UsageError("This item has no browser URL.");
      const opened = !program.opts().dryRun && await openInBrowser(url);
      await runtime.output({ url, opened, ...(program.opts().dryRun ? { dry_run: true } : {}) }, () => opened ? `Opened ${url}` : url, options);
    });

  addOutputOptions(program.command("user").description("Show authenticated user info.")).action(async (options: OutputCommandOptions) => {
    const user = await (await runtime.getClient()).getSiteInfo();
    await runtime.output({ user: { id: user.userid, name: user.fullname, siteurl: user.siteurl, timezone: user.timezone } }, () => formatUser(user), options);
  });

  const units = program.command("courses").aliases([...SHARED_NOUNS.courses.aliases]).description("Inspect enrolled units.");
  addOutputOptions(units.command("list").description("List enrolled units.")).action(async (options: OutputCommandOptions) => {
    await execute("units", {}, options);
  });

  addOutputOptions(units.command("show").description("Show unit detail with sections.").argument("<unit>", "Unit ID or unique name")).action(
    async (unit: string, options: OutputCommandOptions) => {
      const client = await runtime.getClient();
      const courseId = await client.resolveCourseReference(unit);
      await execute("unit", { unit: courseId }, options);
    },
  );

  addOutputOptions(program.command("todo").description("List upcoming actionable timeline items."))
    .option("--limit <number>", "Maximum number of items.", parsePositiveInt, 20)
    .option("--days <number>", "Only include items due within the next N days.", parsePositiveInt)
    .action(async (options: OutputCommandOptions & { limit: number; days?: number }) => {
      await execute("due", { limit: count("limit", options.limit), days: count("days", options.days) }, options);
    });

  const alerts = program.command("alerts").description("List notifications and message counts.");
  addOutputOptions(alerts)
    .option("--limit <number>", "Maximum number of notifications.", parsePositiveInt, 20)
    .action(async (options: OutputCommandOptions & { limit: number }) => {
      const alerts = await (await runtime.getClient()).getAlerts(count("limit", options.limit)!);
      await runtime.output(stripEmpty({ alerts }), () => formatAlerts(alerts), options);
    });

  addOutputOptions(mutating(alerts.command("read").description("Mark one notification, or all notifications, as read.").argument("[notification]", "Notification id")))
    .option("--all", "Mark every notification as read.")
    .action(async (notification: string | undefined, options: OutputCommandOptions & { all?: boolean }) => {
      if (Boolean(notification) === Boolean(options.all)) throw new UsageError("Provide a notification id or --all.");
      const id = notification === undefined ? undefined : parsePositiveInt(notification);
      const summary = id === undefined ? "Mark all notifications as read." : `Mark notification ${id} as read.`;
      if (program.opts().dryRun) return runtime.output({ planned: "read", notification_id: id, all: Boolean(options.all) }, () => summary, options, false);
      if (!await confirm({ summary }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
      await (await runtime.getClient()).markAlertsRead(id);
      await runtime.output({ read: true, notification_id: id, all: Boolean(options.all) }, () => summary, options, false);
    });

  const messages = program.command("messages").description("Read and send direct or group messages.");
  addOutputOptions(messages.command("list").description(humanDescription("messages")))
    .option("--limit <number>", "Maximum conversations.", parsePositiveInt, 20)
    .option("--offset <number>", "Skip this many conversations.", parseNonNegativeInt, 0)
    .action(async (options: OutputCommandOptions & { limit: number; offset: number }) => {
      await execute("messages", { limit: count("limit", options.limit), offset: options.offset }, options);
    });
  addOutputOptions(messages.command("show").description(humanDescription("conversation")).argument("<conversation>", "Conversation id"))
    .option("--limit <number>", "Maximum messages.", parsePositiveInt, 50)
    .option("--offset <number>", "Skip this many newest messages.", parseNonNegativeInt, 0)
    .action(async (conversation: string, options: OutputCommandOptions & { limit: number; offset: number }) => {
      await execute("conversation", { conversation_id: parsePositiveInt(conversation), limit: count("limit", options.limit), offset: options.offset }, options);
    });
  addOutputOptions(mutating(messages.command("send").description("Send a message to a conversation id or user:ID.").argument("<recipient>", "Conversation id, conversation:ID or user:ID").argument("<text>", "Message text")))
    .action(async (recipient: string, text: string, options: OutputCommandOptions) => {
      const match = /^(?:(user|conversation):)?([1-9]\d*)$/u.exec(recipient);
      if (!match || !Number.isSafeInteger(Number(match[2]))) throw new UsageError("Use a conversation id, conversation:ID or user:ID.");
      if (!text.trim()) throw new UsageError("Message text cannot be empty.");
      const id = Number(match[2]);
      const user = match[1] === "user";
      const summary = `Send to ${user ? "user" : "conversation"} ${id}: ${text}`;
      if (program.opts().dryRun) return runtime.output({ planned: "send", recipient, text }, () => summary, options, false);
      if (!await confirm({ summary }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
      const sent = await (await runtime.getClient()).sendMessage(id, text, { user });
      await runtime.output({ message: sent }, () => `Message ${sent.id} sent.`, options, false);
    });
  addOutputOptions(mutating(messages.command("read").description("Mark one conversation, or all conversations, as read.").argument("[conversation]", "Conversation id")))
    .option("--all", "Mark every unread conversation as read.")
    .action(async (conversation: string | undefined, options: OutputCommandOptions & { all?: boolean }) => {
      if (Boolean(conversation) === Boolean(options.all)) throw new UsageError("Provide a conversation id or --all.");
      const id = conversation === undefined ? undefined : parsePositiveInt(conversation);
      const summary = id === undefined ? "Mark all conversations as read." : `Mark conversation ${id} as read.`;
      if (program.opts().dryRun) return runtime.output({ planned: "read", conversation_id: id, all: Boolean(options.all) }, () => summary, options, false);
      if (!await confirm({ summary }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
      const read = await (await runtime.getClient()).markMessagesRead(id);
      await runtime.output({ read }, () => `${read.conversations.length} conversations marked read.`, options, false);
    });

  addOutputOptions(program.command("calendar").description(humanDescription("calendar")))
    .option("--days <number>", "Events within the next N days (1–365).", parsePositiveInt, 14)
    .option("--unit <unit>", "Only events for this unit.")
    .option("--limit <number>", "Maximum returned events.", parsePositiveInt, 50)
    .option("--offset <number>", "Skip the first N events.", parseNonNegativeInt, 0)
    .option("--ics", "Export an iCalendar file to stdout or --output.")
    .action(async (options: OutputCommandOptions & { days: number; unit?: string; limit: number; offset: number; ics?: boolean }) => {
      if (!options.ics) return execute("calendar", { days: count("days", options.days), unit: options.unit, limit: count("limit", options.limit), offset: options.offset }, options);
      const merged = { ...program.opts(), ...options };
      if (merged.json || merged.yaml || merged.fields) throw new UsageError("Use --ics separately from structured output options.");
      const client = await runtime.getClient();
      const [events, { calendarIcs }] = await Promise.all([
        client.getCalendar(count("days", options.days), options.unit ? await client.resolveCourseReference(options.unit) : undefined),
        import("./moodle-calendar-core.js"),
      ]);
      const content = calendarIcs(events, client.baseUrl);
      if (io.stdout && !merged.output) write(content);
      else await writeOutput(content, { output: merged.output });
    });

  addOutputOptions(program.command("overview").description("Show a compact multi-source overview."))
    .option("--todo-limit <number>", "Maximum number of todo items.", parsePositiveInt, 5)
    .option("--todo-days <number>", "Only include todo items due within the next N days.", parsePositiveInt)
    .option("--alerts-limit <number>", "Maximum number of notifications.", parsePositiveInt, 5)
    .action(async (options: OutputCommandOptions & { todoLimit: number; todoDays?: number; alertsLimit: number }) => {
      await execute("home", { days: options.todoDays }, options);
    });

  const activities = program.command("activities").description("Inspect activities.");
  addOutputOptions(activities.command("list").description("List activities in a unit; narrow by section.").argument("<unit>", "Unit code, name, id or URL"))
    .option("--section <section>", "Section number or name.")
    .option("--limit <number>", "Maximum returned activities.", parsePositiveInt, 200)
    .option("--include-labels", "Include inline labels.")
    .action(async (unit: string, options: OutputCommandOptions & { section?: string; limit: number; includeLabels?: boolean }) => {
      const client = await runtime.getClient();
      const courseId = await client.resolveCourseReference(unit);
      const [sections, { activitySchema }] = await Promise.all([
        client.getCourseContents(courseId),
        import("./intent-contract.js"),
      ]);
      const chosen = options.section ? withChildSections(resolveSection(options.section, sections).section, sections) : sections;
      const rows = chosen.flatMap(section => section.activities.filter(a => options.includeLabels || a.modname !== "label").map(a => activitySchema.parse(stripEmpty(activityRow(a, section)))));
      const result = stripEmpty({ activities: rows.slice(0, count("limit", options.limit)), total: rows.length }) as Record<string, unknown>;
      await runtime.output(result, () => runtime.screen(result, options), options);
    });
  addOutputOptions(activities.command("show").description("Show activity details, including the files moodle download would save.").summary("Show activity details").argument("<id>", "Course-module ID")).action(
    async (id: string, options: OutputCommandOptions) => {
      await execute("item", { ref: parsePositiveInt(id) }, options);
    },
  );
  addOutputOptions(activities.command("captions").description("Export timestamped captions from an inline video label.").argument("<id>", "Label course-module ID").argument("[media]", "Media ID or 1-based position when the label has multiple videos").requiredOption("--to <file>", "Text file to create."))
    .action(async (id: string, mediaRef: string | undefined, options: OutputCommandOptions & { to: string }) => {
      const activityId = parsePositiveInt(id);
      const client = await runtime.getClient();
      const activity = await client.getActivity(activityId);
      if (activity.type !== "label") throw new UsageError("Captions are available through this command for inline video labels.");
      const media = (activity as { media?: EmbeddedMedia[] }).media ?? [];
      const selected = mediaRef ? media.find(item => item.id === mediaRef) ?? media[Number(mediaRef) - 1] : media.length === 1 ? media[0] : undefined;
      if (!selected) throw new UsageError(media.length ? "Choose a media ID or 1-based position from activities show." : "This label has no embedded video.");
      const [{ fetchMediaCaptions }, { defaultBrowserCookieProvider }] = await Promise.all([
        import("./media-captions.js"),
        import("./auth.js"),
      ]);
      const captions = await fetchMediaCaptions(selected, client.baseUrl, url => client.requestAbsolute(url), url => defaultBrowserCookieProvider(url), io.fetchImpl ?? fetch);
      const target = path.resolve(options.to);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, `Source ID: ${selected.id ?? activityId}\nSource URL: ${selected.url}\nMoodle activity ID: ${activityId}\n\n${captions}\n`, { flag: "wx" });
      await runtime.output({ captions: { file: target, source_id: selected.id ?? String(activityId), source_url: selected.url } }, () => `Saved captions → ${target}`, options);
    });

  addOutputOptions(
    program
      .command("download")
      .aliases(["dl", "get"])
      .description("Download files: one activity, a whole section, or a file URL. With no argument, browse.")
      .summary("Download an activity, a section or a file URL")
      .argument("[ref...]", "Activity id, same-site activity/section/file URL, or UNIT TASK phrase")
      .option("--to <directory>", "Destination directory; created when missing.")
      .option("--dest <path>", "Exact path for a single downloaded file.")
      .option("--force", "Atomically replace existing files."),
  ).action(async (ref: string[], options: OutputCommandOptions & { to?: string; dest?: string; force?: boolean }) => {
    const cwd = io.cwd ?? process.cwd();
    // Fail fast on mutually exclusive flags or existing --dest before auth/network.
    if (options.dest && options.to) {
      throw new UsageError("Pass either --dest FILE or --to DIR, not both.");
    }
    const [{ downloadMoodleFiles, ensureDestinationAvailable }, { chooseDownloadSource }] = await Promise.all([
      import("./download.js"),
      import("./download-source.js"),
    ]);
    const destination = options.dest ? path.resolve(cwd, options.dest) : undefined;
    if (destination && !options.force) {
      await ensureDestinationAvailable(destination);
    }
    const client = await runtime.getClient();
    const service = await makeService(client);
    const ui = human() ? createUi({ input: io.stdin ?? process.stdin, output: stderr as Writable, interactive: true }) : undefined;
    const source = await chooseDownloadSource(client, service, ref.join(" "), ui);
    // Ctrl+C mid-file must remove the partial temp file, so the first one aborts cleanly
    // and a second one falls back to the default exit.
    const abort = new AbortController();
    const onInterrupt = () => abort.abort();
    process.once("SIGINT", onInterrupt);
    const spin = ui?.spinner();
    spin?.start("Finding files");
    // The spinner already says Moodle is busy; the request indicator would draw into it,
    // and into the cancel message while lookups started before Ctrl+C wind down.
    runtime.busy = Boolean(spin);
    try {
      const result = await downloadMoodleFiles(client, {
        source,
        destination,
        directory: options.to ? path.resolve(cwd, options.to) : undefined,
        force: options.force,
        dryRun: Boolean(program.opts().dryRun),
        onFile: (index, total, name) => spin?.message(total > 1 ? `Downloading ${index}/${total}${name ? ` · ${name}` : ""}` : `Downloading${name ? ` ${name}` : ""}`),
      }, abort.signal);
      spin?.clear();
      await runtime.output(result, () => formatDownloadResult(result, cwd), options, false);
    } catch (error) {
      spin?.clear();
      throw error;
    } finally {
      process.off("SIGINT", onInterrupt);
    }
  });

  addOutputOptions(
    program
      .command("sync")
      .description("Keep one local folder per unit in step with Moodle: new files arrive, changed ones update, and a file you edited is never overwritten.")
      .summary("Mirror units into local folders")
      .argument("[unit]", "Unit code, name, id or URL; omit for every unit")
      .option("--to <directory>", "Folder holding one subfolder per unit; defaults to the current directory."),
  ).action(async (unit: string | undefined, options: OutputCommandOptions & { to?: string }) => {
    const cwd = io.cwd ?? process.cwd();
    const [client, { syncUnits }] = await Promise.all([runtime.getClient(), import("./sync.js")]);
    let selected = await client.getCourses();
    if (unit) {
      const id = await client.resolveCourseReference(unit);
      selected = selected.filter((course) => course.id === id);
    }
    // A whole unit is many requests; a terminal sees which one is moving.
    const spin = human() ? createUi({ input: io.stdin ?? process.stdin, output: stderr as Writable, interactive: true }).spinner() : undefined;
    runtime.busy = true;
    // The first Ctrl+C lets the unit record the files it already replaced; a second one
    // falls back to the default exit.
    const abort = new AbortController();
    const onInterrupt = () => abort.abort();
    process.once("SIGINT", onInterrupt);
    spin?.start("Reading units");
    let result: SyncResult;
    try {
      result = await syncUnits(client, selected, { root: path.resolve(cwd, options.to ?? "."), dryRun: Boolean(program.opts().dryRun), onProgress: (message) => spin?.message(message), signal: abort.signal });
    } finally {
      process.off("SIGINT", onInterrupt);
      spin?.clear();
      runtime.busy = false;
    }
    await runtime.output(result, () => formatSyncResult(result, cwd), options, false);
  });

  const grades = program.command("grades").description("Inspect grades.");
  addOutputOptions(grades.command("list").description("Show marked grades; request summary or all.").argument("[unit]", "Unit code, name, id or URL"))
    .option("--mode <mode>", "graded (default), summary or all.")
    .option("--types <types>", "Comma-separated module types (assign, quiz, h5pactivity).")
    .option("--include-feedback", "Include full grader feedback.")
    .option("--include-ungraded", "Include ungraded items in graded mode.")
    .option("--limit <number>", "Maximum returned rows across units.", parsePositiveInt)
    .option("--offset <number>", "Skip this many matching rows.", value => { const n = Number(value); if (!Number.isInteger(n) || n < 0) throw new UsageError("Expected a nonnegative offset."); return n; })
    .option("--graded-only", "Alias for --mode graded.")
    .action(async (unit: string | undefined, options: OutputCommandOptions & { mode?: string; types?: string; includeFeedback?: boolean; includeUngraded?: boolean; limit?: number; offset?: number; gradedOnly?: boolean }) => execute("grades", { unit, mode: options.mode, types: options.types?.split(","), include_feedback: options.includeFeedback, include_ungraded: options.includeUngraded, limit: count("limit", options.limit), offset: options.offset, graded_only: options.gradedOnly }, options));

  const threads = program.command("threads").description("Inspect forum discussion threads.");
  addOutputOptions(threads.command("show").description("Show posts in a forum discussion.").argument("<discussion>", "Discussion ID or URL"))
    .option("--limit <number>", "Maximum returned posts.", parsePositiveInt)
    .option("--offset <number>", "Skip this many posts.", value => { const n = Number(value); if (!Number.isInteger(n) || n < 0) throw new UsageError("Expected a nonnegative offset."); return n; }, 0)
    .option("--post <id>", "Show a specific post ID.", parsePositiveInt)
    .option("--body", "Show full post body.")
    .action(async (discussion: string, options: OutputCommandOptions & { post?: number; body?: boolean; limit?: number; offset?: number }) => {
      const { filterDiscussionToPost, parseDiscussionReference } = await import("./forum.js");
      const parsed = parseDiscussionReference(discussion);
      const postId = options.post ?? parsed.postId;
      if (!postId) {
        return execute("thread", { discussion_id: parsed.discussionId, limit: count("limit", options.limit), offset: options.offset }, options);
      }
      const thread = filterDiscussionToPost(await (await runtime.getClient()).getForumDiscussion(parsed.discussionId), postId);
      await runtime.output(stripEmpty({ thread: { id: thread.id, name: thread.subject, unit_id: thread.course_id, forum_id: thread.forum_id, url: thread.url, posts: thread.posts.map(p => postRow(p, thread.subject)), posts_total: thread.posts.length, offset: 0 } }), () => formatForumDiscussion(thread, { showBody: options.body }), options);
    });

  addOutputOptions(mutating(threads.command("reply").description("Reply to a forum post.").argument("<post>", "Post id or discussion URL with a #p anchor").argument("<text>", "Reply text")))
    .option("--attach <path>", "Attach a local file; repeat for several files.", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .action(async (post: string, text: string, options: OutputCommandOptions & { attach: string[] }) => {
      const [{ parseDiscussionReference }, { readSubmissionFiles }] = await Promise.all([
        import("./forum.js"),
        import("./submit.js"),
      ]);
      const postId = /^\d+$/u.test(post) ? parsePositiveInt(post) : parseDiscussionReference(post).postId;
      if (!postId) throw new UsageError("A reply URL needs a #p post anchor.");
      if (!text.trim()) throw new UsageError("A forum reply needs some text.");
      const files = await readSubmissionFiles(options.attach, io.cwd ?? process.cwd());
      const plan = { post_id: postId, text, attachments: files.map(file => ({ name: file.name, bytes: file.bytes.byteLength })) };
      if (program.opts().dryRun) return runtime.output({ planned: plan }, () => `Would reply to post ${postId}: ${text}`, options);
      if (!await confirm({ summary: `Reply to forum post ${postId}: ${text}${files.length ? ` (${files.length} attachments)` : ""}` }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
      const postReceipt = await (await runtime.getClient()).replyForumPost(postId, text, files);
      await runtime.output({ post: postReceipt }, () => `Posted reply ${postReceipt.id}\n${postReceipt.url}`, options);
    });

  const forums = program.command("forums").description("Inspect forums.");
  addOutputOptions(forums.command("show").description("List discussions from a forum.").argument("<forum>", "Forum ID or URL"))
    .option("--limit <number>", "Maximum number of discussions.", parsePositiveInt, 50)
    .option("--query <query>", "Filter discussion titles by query.")
    .action(async (forumRef: string, options: OutputCommandOptions & { limit: number; query?: string }) => {
      const [client, { parseForumReference }] = await Promise.all([runtime.getClient(), import("./forum.js")]);
      const forumId = await parseForumReference(forumRef, (discussionId) => client.getForumViewCmid(discussionId));
      let refs = await client.getForumDiscussionRefs(forumId);
      if (options.query) {
        refs = refs.filter((ref) => queryMatches(ref.subject, options.query!));
      }
      const total = refs.length;
      refs = refs.slice(0, count("limit", options.limit));
      await runtime.output(stripEmpty({ threads: refs.map(t => ({ id: t.id, name: t.subject, pinned: t.pinned, author: t.author, replies: t.replies, unread: t.unread })), total }), () => formatForumDiscussionRefs(forumId, refs), options);
    });

  addOutputOptions(mutating(forums.command("post").description("Create a forum discussion.").argument("<forum>", "Forum module id or URL")))
    .requiredOption("--subject <subject>", "Discussion subject.")
    .requiredOption("--text <text>", "Discussion text.")
    .action(async (forum: string, options: OutputCommandOptions & { subject: string; text: string }) => {
      if (!options.subject.trim() || !options.text.trim()) throw new UsageError("A new discussion needs a subject and text.");
      const [client, { parseForumReference }] = await Promise.all([runtime.getClient(), import("./forum.js")]);
      const forumId = await parseForumReference(forum, discussion => client.getForumViewCmid(discussion));
      if (program.opts().dryRun) return runtime.output({ planned: { forum_id: forumId, subject: options.subject, text: options.text } }, () => `Would post to forum ${forumId}: ${options.subject}\n${options.text}`, options);
      if (!await confirm({ summary: `Post a new discussion in forum ${forumId}: ${options.subject}\n${options.text}` }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
      const postReceipt = await client.createForumDiscussion(forumId, options.subject, options.text);
      await runtime.output({ post: postReceipt }, () => `Posted discussion ${postReceipt.discussion_id}\n${postReceipt.url}`, options);
    });

  for (const action of ["subscribe", "unsubscribe"] as const) {
    addOutputOptions(mutating(forums.command(action).description(`${action === "subscribe" ? "Subscribe to" : "Unsubscribe from"} a forum.`).argument("<forum>", "Forum module id or URL")))
      .action(async (forum: string, options: OutputCommandOptions) => {
        const [client, { parseForumReference }] = await Promise.all([runtime.getClient(), import("./forum.js")]);
        const forumId = await parseForumReference(forum, discussion => client.getForumViewCmid(discussion));
        const subscribed = action === "subscribe";
        if (program.opts().dryRun) return runtime.output({ planned: { forum_id: forumId, subscribed } }, () => `Would ${action} forum ${forumId}.`, options);
        if (!await confirm({ summary: `${action === "subscribe" ? "Subscribe to" : "Unsubscribe from"} forum ${forumId}.` }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
        const receipt = await client.setForumSubscription(forumId, subscribed);
        await runtime.output(receipt, () => `${subscribed ? "Subscribed to" : "Unsubscribed from"} forum ${forumId}.`, options);
      });
  }

  addOutputOptions(forums.command("list").description("List forum activities in a unit.").argument("<unit>", "Unit ID or unique name"))
    .option("--limit <number>", "Maximum number of forums.", parsePositiveInt, 50)
    .action(async (unit: string, options: OutputCommandOptions & { limit: number }) => {
      const client = await runtime.getClient();
      const courseId = await client.resolveCourseReference(unit);
      let forums = await client.getForums(courseId);
      const total = forums.length;
      forums = forums.slice(0, count("limit", options.limit));
      await runtime.output(stripEmpty({ forums: forums.map(f => ({ id: f.id, name: f.name, unit_id: f.course_id })), total }), () => formatForumActivities(forums), options);
    });

  addForumSearchCommand(forums.command("search").description("Search forum discussion titles and post text."), runtime, 20);

  addOutputOptions(program.command("doctor").description("Diagnose runtime, browser access, session, background jobs and MCP setup.").summary("Diagnose runtime, session and MCP setup")).action(async (options: OutputCommandOptions) => {
    const { doctor } = await import("./doctor.js");
    const result = await doctor(io);
    await runtime.output(result, () => result.checks.map(c => `${c.status.toUpperCase()} ${c.name}: ${c.detail}${c.hint ? `\n  ${c.hint}` : ""}`).join("\n") + `\n\n${tryLines(doctorNextSteps(result.checks))}`, options);
    // A health check that always succeeds cannot be scripted against.
    if (result.checks.some(c => c.status === "fail")) process.exitCode = 3;
  });
  addOutputOptions(program.command("coverage").description("Check each command against this Moodle site with the signed-in session, one live read at a time. Nothing is created.").summary("Check which commands work on this site")).action(async (options: OutputCommandOptions) => {
    const [{ COVERAGE_FAILURES, coverageReport }, { createProgressReporter }, { refreshLatestVersion }] = await Promise.all([
      import("./coverage.js"),
      import("./mcp/deployment/progress.js"),
      import("./update-check.js"),
    ]);
    // Asked live rather than from the daily cache: a report is only useful with the release that produced it.
    const [client, latest] = await Promise.all([runtime.getClient({ noCache: true }), refreshLatestVersion({ homeDir: io.homeDir, env: io.env, fetchImpl: io.fetchImpl })]);
    const cli = { version: VERSION, latest, runtime: `${process.versions.bun ? "bun" : "node"} ${process.versions.bun ?? process.versions.node}` };
    const merged = { ...program.opts(), ...options } as OutputCommandOptions;
    // A person watches the lines arrive; anything else reads the finished report.
    const live = outputFormat(merged, stdout) === "table" && !merged.output;
    const paint = createTheme(live && colorEnabled(stdout as { isTTY?: boolean }, io.env) && program.opts().color !== false);
    const progress = createProgressReporter({ stream: stderr as NodeJS.WritableStream, interactive: live && Boolean("isTTY" in stderr && stderr.isTTY) });
    const lines: string[] = [];
    const emit = (line: string) => { lines.push(line); if (live) { progress.clear(); write(`${line}\n`); } };
    runtime.busy = true;
    try {
      emit(formatCoverageCli(cli, paint));
      const report = await coverageReport(client, cli, {
        fetchImpl: io.fetchImpl,
        onSite: site => emit(formatCoverageSite(site, paint)),
        onStart: (name, target) => progress.begin(`Checking ${target ? `${name} (${target})` : name}`),
        onCheck: check => emit(formatCoverageCheck(check, paint)),
      });
      const summary = `${formatCoverageSummary(report, paint)}\n\n${tryLines(["moodle coverage --json > coverage.json"])}`;
      await runtime.output(report, () => live ? `\n${summary}` : [...lines, "", summary].join("\n"), options);
      if (report.checks.some(check => COVERAGE_FAILURES.includes(check.status))) process.exitCode = 3;
    } finally {
      progress.clear();
      runtime.busy = false;
    }
  });
  program.command("completion").description("Print shell completion for zsh, bash or fish.").addArgument(program.createArgument("<shell>", "Shell to target").choices(["zsh", "bash", "fish"])).action((shell: string) => {
    const names = program.commands.filter(c => c.name() !== "help").flatMap(c => [c.name(), ...c.aliases()]);
    if (shell === "bash") write(`complete -W '${names.join(" ")}' moodle\n`);
    else if (shell === "zsh") write(`#compdef moodle\n_arguments '1:command:(${names.join(" ")})' '*:reference:'\n`);
    else if (shell === "fish") write(names.map(n => `complete -c moodle -f -a '${n}'`).join("\n") + "\n");
    else throw new UsageError("Choose zsh, bash or fish.");
  });
  addOutputOptions(mutating(program.command("uninstall").description("Remove local background jobs; optionally remove the selected Worker and configuration.").summary("Remove background jobs, Worker and config")))
    .option("--remote", "Also remove the configured managed MCP deployment.")
    .option("--purge", "Also delete local Moodle CLI configuration, receipts and cache.")
    .action(async (options: OutputCommandOptions & { remote?: boolean; purge?: boolean }) => {
      const home = io.homeDir ?? homedir();
      const { ownedJobs } = await import("./doctor.js");
      const jobs = await ownedJobs(home);
      const receipts = await readdir(path.join(home, ".config", "moodle-cli", "mcp", "deployments")).catch(() => [] as string[]);
      const result = { jobs: jobs.map(j => j.path), remote: Boolean(options.remote), purge: Boolean(options.purge), config: path.join(home, CONFIG_DIR_NAME), cache: path.join(home, CACHE_DIR_NAME), package_command: "npm rm -g moodle-cli (or bun remove -g moodle-cli); for the standalone install: rm ~/.local/bin/moodle", remaining: options.remote ? "Only the configured Worker is removed. Other profiles remain remote." : "Remote Workers and credentials remain unless removed with moodle mcp remove." };
      if (program.opts().dryRun) return runtime.output(result, () => JSON.stringify(result, null, 2), options);
      if (options.purge && receipts.length && !options.remote) throw new UsageError("Managed deployment receipts exist; remove the Worker before purging its recovery information.", "Run moodle mcp remove for each configured site, then moodle uninstall --purge.");
      if (options.purge && receipts.length > 1) throw new UsageError("Multiple managed deployment receipts exist; remove each Worker before purging configuration.");
      if (!await confirm({ summary: `Remove Moodle background jobs${options.remote ? ", the configured Worker" : ""}${options.purge ? ", configuration and cache" : ""}.` }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
      if (options.remote) await (await getMcpService()).remove({ yes: true });
      if (process.platform === "darwin") await (await import("./keepalive.js")).uninstallKeepalive({ homeDir: home });
      const { DefaultRenewalIntegration } = await import("./mcp/renewal/index.js");
      const renewal = new DefaultRenewalIntegration({ homeDirectory: home, executable: process.execPath });
      const profiles = new Set([...jobs.map(j => j.profile), ...receipts.map(n => n.replace(/\.json$/u, ""))].filter((p): p is string => Boolean(p) && /^[a-z0-9_-]+$/u.test(p!)));
      for (const profile of profiles) {
        await renewal.remove(profile);
        if (options.purge) await rm(path.join(home, "Library", "Logs", `com.moodle-cli.mcp-renewal.${profile}.log`), { force: true });
      }
      if (options.purge) { await rm(result.config, { recursive: true, force: true }); await rm(result.cache, { recursive: true, force: true }); }
      await runtime.output(result, () => `Moodle background jobs removed.\n${result.remaining}\n${result.package_command}`, options);
    });

  const auth = program.command("auth").description("Session and keepalive utilities.");

  addOutputOptions(auth.command("status").description("Show cached session freshness and keepalive state.")).action(
    async (options: OutputCommandOptions) => {
      const [{ baseUrl, extraCookies }, { getAuthStatus }, { runtimeSupportsCookies }] = await Promise.all([
        loadSite(),
        import("./keepalive.js"),
        import("./mcp/self-command.js"),
      ]);
      const status = await getAuthStatus(baseUrl, { homeDir: io.homeDir, fetchImpl: io.fetchImpl, extraCookies });
      const cookieSqlite = runtimeSupportsCookies();
      const note = `Runtime: ${process.versions.bun ? "bun" : "node"} ${process.versions.bun ?? process.versions.node}; ${cookieSqlite ? "SQLite cookie support available" : "needs Node 22.13+ or Bun for browser SQLite"}. Run moodle doctor.`;
      await runtime.output({ ...status, runtime: note }, () => `${formatAuthStatus(status)}\n${note}`, options);
    },
  );

  addOutputOptions(
    auth
      .command("site")
      .description("Find the Moodle site from any page address and save it; with no address, show the saved one.")
      .summary("Find and save the Moodle site")
      .argument("[address]", "Any Moodle page address: front page, dashboard, course, or login page"),
  ).action(async (address: string | undefined, options: OutputCommandOptions) => {
    if (!address) {
      const baseUrl = await runtime.baseUrl();
      await runtime.output({ base_url: baseUrl }, () => baseUrl, options, false);
      return;
    }
    const [{ discoverSite }, { saveBaseUrl }] = await Promise.all([
      import("./site-discovery.js"),
      import("./config.js"),
    ]);
    const result = await discoverSite(address, { fetch: io.fetchImpl });
    if (result.kind === "redirected") {
      throw new ConfigError(`${address} leads to ${result.host}, which is not Moodle.`, "Sign in, then pass the address of any Moodle page you land on.");
    }
    if (result.kind === "unreachable") throw new ConfigError(result.message);
    if (result.kind === "not_found") {
      throw new ConfigError(`No Moodle found at ${address}.`, "Pass the address of any page inside Moodle, such as a course page.");
    }
    if (result.kind === "elsewhere" && !await confirm({ summary: `${address} leads to Moodle at ${result.site.root}. Save that address.` }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) {
      throw new ConfigError(`Moodle reports its address as ${result.site.root}.`, `Run moodle auth site ${result.site.root} --yes to use it.`);
    }
    const savedTo = await saveBaseUrl(result.site.root, configOptions());
    const env = io.env ?? process.env;
    const overriddenBy = [ENV_MOODLE_BASE_URL, ENV_MOODLE_URL].find(name => env[name]);
    const data = { base_url: result.site.root, ...(result.site.sitename ? { sitename: result.site.sitename } : {}), found_by: result.site.source, saved_to: savedTo, ...(overriddenBy ? { overridden_by: overriddenBy } : {}) };
    await runtime.output(data, () => [
      `Saved ${result.site.sitename ? `${result.site.sitename} at ` : ""}${result.site.root} to ${savedTo}.`,
      ...(overriddenBy ? [`${overriddenBy} is set and takes precedence; unset it or set it to ${result.site.root}.`] : []),
    ].join("\n"), options, false);
  });

  addOutputOptions(
    auth
      .command("login")
      .description("Sign in through a browser the CLI controls, then capture the session.")
      .option("--paste", "Take the MoodleSession cookie from a prompt instead of the browser store.")
      .option("--okta", "Sign in through the okta-auth CLI (okta-auth or okta) from now on, for sites behind Okta.")
      .option("--no-okta", "Stop using the okta-auth CLI as a session source."),
  ).action(
    async (options: OutputCommandOptions & { paste?: boolean; okta?: boolean }) => {
      const { baseUrl, extraCookies } = await loadSite();
      const humanOutput = outputFormat(options, stdout) === "table";
      // A project's config can point base_url anywhere, so the first --okta for a
      // site is confirmed. The choice is remembered per site, in the user's config.
      if (options.okta !== undefined) {
        const { oktaConsent, oktaConsentSummary, saveOktaConsent } = await import("./okta.js");
        if (options.okta === true && await oktaConsent(baseUrl, configOptions()) !== true) {
          if (!await confirm({ summary: oktaConsentSummary(baseUrl) }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
        }
        await saveOktaConsent(baseUrl, options.okta, configOptions());
      }
      const session = options.paste
        ? await pasteLogin(baseUrl, humanOutput, extraCookies)
        : await (await import("./auth.js")).getAuthenticatedSessionWithBrowserFallback(baseUrl, {
          env: io.env,
          fetch: io.fetchImpl,
          homeDir: io.homeDir,
          extraCookies,
          okta: options.okta,
          captureMobileToken: true,
          onBrowserOpened: humanOutput
            ? () => stderr.write("A browser window opened. Sign in there; I'll capture the session automatically.\n")
            : undefined,
        });
      await (await import("./read-cache.js")).clearFileReadCache(io.homeDir);
      const result = { base_url: baseUrl, userid: session.userid, cookie_source: session.cookie.source ?? "unknown" };
      await runtime.output(result, () => `Authenticated as userid ${result.userid} via ${result.cookie_source}`, options);
    },
  );

  async function pasteLogin(baseUrl: string, humanOutput: boolean, extraCookies: ExtraCookie[] = []) {
    const [{ readSecretLine }, { authenticateWithPastedCookie }] = await Promise.all([
      import("./secret-input.js"),
      import("./auth.js"),
    ]);
    const input = io.stdin ?? process.stdin;
    if (humanOutput && input.isTTY) {
      stderr.write(`Copy the ${MOODLE_SESSION_COOKIE_PREFIX} cookie for ${baseUrl} from your browser's developer tools.\nThe value is not echoed and is stored in the encrypted session cache.\n`);
    }
    const raw = await readSecretLine(input, stderr as NodeJS.WritableStream, input.isTTY ? `${MOODLE_SESSION_COOKIE_PREFIX}: ` : "");
    if (raw === null) {
      throw new CliError("cancelled", "Login cancelled.");
    }
    return authenticateWithPastedCookie(baseUrl, raw, {
      env: io.env,
      fetch: io.fetchImpl,
      homeDir: io.homeDir,
      extraCookies,
      captureMobileToken: true,
    });
  }

  const keepalive = addOutputOptions(
    auth
      .command("keepalive")
      .description("Renew the Moodle session once; used by the background keepalive agent.").summary("Renew the session once")
      .option("--no-renew", "Only touch the session; skip re-login when it is expired."),
  ).action(async (options: OutputCommandOptions & { renew: boolean }) => {
    const [{ baseUrl, extraCookies }, { keepAliveOnce }] = await Promise.all([loadSite(), import("./keepalive.js")]);
    const result = await keepAliveOnce(baseUrl, {
      homeDir: io.homeDir,
      fetchImpl: io.fetchImpl,
      extraCookies,
      renewOnExpiry: options.renew,
    });
    await runtime.output(result, () => formatKeepaliveResult(result), options);
  });

  addOutputOptions(
    mutating(keepalive
      .command("install")
      .description("Install a macOS launch agent that renews the session periodically.")
      .option("--interval <minutes>", "Renewal interval in minutes.", parsePositiveInt)),
  ).action(async (options: OutputCommandOptions & { interval?: number }) => {
    const globals = program.opts();
    if (!await confirm(
      { summary: `Install the Moodle session keepalive agent${options.interval ? ` with a ${options.interval}-minute interval` : ""}.` },
      { yes: Boolean(globals.yes), dryRun: Boolean(globals.dryRun), interactive: human() },
    )) return;
    const [{ baseUrl, extraCookies }, { getAuthenticatedSessionWithBrowserFallback }, { installKeepalive }] = await Promise.all([
      loadSite(),
      import("./auth.js"),
      import("./keepalive.js"),
    ]);
    await getAuthenticatedSessionWithBrowserFallback(baseUrl, { env: io.env, homeDir: io.homeDir, fetch: io.fetchImpl, extraCookies, noCache: true, nonInteractive: true, captureMobileToken: true });
    await (await import("./read-cache.js")).clearFileReadCache(io.homeDir);
    const result = await installKeepalive({ homeDir: io.homeDir, intervalMinutes: options.interval });
    await runtime.output(result, () => `Keepalive installed: renews every ${result.interval_minutes} min\nAgent: ${result.plist_path}\nLog: ${result.log_path}`, options);
  });

  addOutputOptions(mutating(keepalive.command("uninstall").description("Remove the keepalive launch agent."))).action(
    async (options: OutputCommandOptions) => {
      const globals = program.opts();
      if (!await confirm(
        { summary: "Remove the Moodle session keepalive agent." },
        { yes: Boolean(globals.yes), dryRun: Boolean(globals.dryRun), interactive: human() },
      )) return;
      const { uninstallKeepalive } = await import("./keepalive.js");
      const result = await uninstallKeepalive({ homeDir: io.homeDir });
      await runtime.output(result, () => `Keepalive removed (${result.plist_path})`, options);
    },
  );

  addOutputOptions(keepalive.command("status").description("Show whether the keepalive launch agent is installed.")).action(
    async (options: OutputCommandOptions) => {
      const { keepaliveStatus } = await import("./keepalive.js");
      const result = await keepaliveStatus(io.homeDir);
      await runtime.output(result, () => (result.installed ? `Keepalive installed (${result.plist_path})` : "Keepalive not installed"), options);
    },
  );

  const mcp = program.command("mcp").description("Deploy a private MCP Worker on Cloudflare; encrypted session storage and local renewal. Free-tier limits apply.").summary("Private MCP server on Cloudflare");
  addOutputOptions(mutating(mcp.command("deploy").description("Deploy or update the managed Moodle MCP server.")))
    .option("--dry-run", "Preview deployment changes without applying them.")
    .option("--repair", "Repair authentication and managed deployment state.")
    .option("--rotate-key", "Rotate the session encryption key and migrate the active session.")
    .option("--rotate-token", "Rotate the MCP access token. The old token and every connected OAuth client stop working at once; reconnect them after.")
    .option("--rollback", "Restore the previous healthy Worker release.")
    .option("--remote-login", "Skip the local Moodle session and integrations; print a link to sign in through the Worker's remote browser. For cloud sessions without a desktop browser.")
    .option("--okta", "Store okta-auth's username, password and TOTP secret as Worker secrets so the Worker signs in through Okta by itself. Your university identity becomes only as safe as your Cloudflare account.")
    .action(async (options: OutputCommandOptions & { dryRun?: boolean; repair?: boolean; rotateToken?: boolean; rotateKey?: boolean; rollback?: boolean; remoteLogin?: boolean; okta?: boolean }) => {
      const dryRun = Boolean(options.dryRun || program.opts().dryRun);
      if (!dryRun) {
        const { ONBOARDING_COPY } = await import("./mcp/deployment/onboarding.js");
        const introduction = options.remoteLogin ? ONBOARDING_COPY.remoteIntroduction : ONBOARDING_COPY.introduction;
        if (!await confirm(
          { summary: [introduction, "", ONBOARDING_COPY.credentials, ...(options.okta ? ["", ONBOARDING_COPY.oktaSecrets] : [])].join("\n") },
          {
            yes: Boolean(program.opts().yes),
            dryRun: false,
            interactive: human(),
          },
        )) return;
      }
      const result = await (await getMcpService()).deploy({
        dryRun,
        repair: Boolean(options.repair),
        rotateToken: Boolean(options.rotateToken),
        rotateKey: Boolean(options.rotateKey),
        rollback: Boolean(options.rollback),
        yes: Boolean(program.opts().yes),
        remoteLogin: Boolean(options.remoteLogin),
        okta: Boolean(options.okta),
      });
      await outputMcpResult(runtime, result, options);
    });

  addOutputOptions(mcp.command("status").description("Show local and remote Moodle MCP readiness."))
    .option("--verbose", "Include sanitized deployment diagnostics.")
    .option("--logs", "Include sanitized recent Worker logs.")
    .action(async (options: OutputCommandOptions & { verbose?: boolean; logs?: boolean }) => {
      const result = await (await getMcpService()).status({
        verbose: Boolean(options.verbose || program.opts().verbose),
        logs: Boolean(options.logs),
      });
      await outputMcpResult(runtime, result, options);
    });

  addOutputOptions(mutating(mcp.command("login").description("Acquire and upload a fresh Moodle session."))).action(
    async (options: OutputCommandOptions) => {
      await outputMcpResult(runtime, await (await getMcpService()).login(), options);
    },
  );

  addOutputOptions(mutating(mcp.command("connect").description("Connect a supported MCP client.").argument("[client]", "Codex, Claude, VS Code, or Cursor")))
    .option("--mode <mode>", "Use bridge or native remote mode.", parseMcpConnectionMode, "bridge")
    .option("--show-token", "Reveal the MCP token once after confirmation.")
    .action(async (client: string | undefined, options: OutputCommandOptions & { mode: "bridge" | "remote"; showToken?: boolean }) => {
      if (options.showToken) {
        const tty = Boolean(stdout && "isTTY" in stdout && stdout.isTTY);
        if (!tty || outputFormat(options, stdout) !== "table") {
          throw new UsageError("--show-token requires human output on an interactive TTY.");
        }
        if (!await confirm(
          { summary: "Reveal the managed MCP access token once in this terminal." },
          { yes: Boolean(program.opts().yes), dryRun: false, interactive: true },
        )) return;
      }
      const result = await (await getMcpService()).connect({ client, mode: options.mode, showToken: Boolean(options.showToken) });
      await outputMcpResult(runtime, result, options);
    });

  addOutputOptions(mcp.command("clients").description("List pending and approved OAuth clients.")).action(async (options: OutputCommandOptions) => {
    await outputMcpResult(runtime, await (await getMcpService()).manageClients({}), options);
  });
  addOutputOptions(mutating(mcp.command("revoke").description("Revoke an OAuth client or all OAuth access.").argument("[client-id]", "OAuth client id; omit with --all")))
    .option("--all", "Revoke every client, token, pending authorization, and pairing window.")
    .action(async (clientId: string | undefined, options: OutputCommandOptions & { all?: boolean }) => {
      if (Boolean(clientId) === Boolean(options.all)) throw new UsageError("Provide a client ID or --all.");
      const summary = clientId
        ? `Revoke OAuth client ${clientId}. It loses access at once and has to pair again to reconnect.`
        : "Revoke all OAuth access: every client, token, pending authorization, and pairing window. Claude and every other connected client lose access at once and have to pair again.";
      if (program.opts().dryRun) return runtime.output({ planned: "revoke", client_id: clientId ?? null, all: Boolean(options.all) }, () => summary, options);
      if (!await confirm({ summary }, { yes: Boolean(program.opts().yes), dryRun: false, interactive: human() })) return;
      await outputMcpResult(runtime, await (await getMcpService()).manageClients({ revoke: true, clientId }), options);
    });

  addOutputOptions(mutating(mcp.command("pair").description("Open a pairing window so Claude can connect to the remote MCP server.").summary("Open a pairing window for Claude"))).action(
    async (options: OutputCommandOptions) => {
      await outputMcpResult(runtime, await (await getMcpService()).pair(), options);
    },
  );

  addOutputOptions(mutating(mcp.command("remove").description("Remove one managed Moodle MCP deployment."))).action(
    async (options: OutputCommandOptions) => {
      await outputMcpResult(runtime, await (await getMcpService()).remove({ yes: Boolean(program.opts().yes) }), options);
    },
  );

  // stdio is the only transport, so asking for it is ceremony; the flag stays for
  // client configurations that already pass it.
  mcp.command("serve").description("Run the local Moodle MCP server over stdio.").option("--stdio", "Use JSON messages over stdio (the default).").action(
    async () => {
      await (await getMcpService()).serveStdio();
    },
  );

  mcp.command("bridge").description("Bridge a stdio MCP client to the managed remote server.")
    .option("--profile <profile>", "Use a specific managed Moodle profile.")
    .action(async (options: { profile?: string }) => {
      await (await getMcpService()).bridge(options.profile);
    });

  const renewal = mcp.command("renewal").description("Run the installed managed-session renewal job.");
  addOutputOptions(renewal.command("run").description("Check and renew one managed Moodle session."))
    .requiredOption("--profile <profile>", "Use a specific managed Moodle profile.")
    .action(async (options: OutputCommandOptions & { profile: string }) => {
      await outputMcpResult(runtime, await (await getMcpService()).renew(options.profile), options);
    });

  const mcpSession = mcp.command("session").description("Advanced managed-session operations.");
  addOutputOptions(mutating(mcpSession.command("push").description("Upload a Moodle cookie from standard input.").option("--stdin", "Read the cookie from standard input.")))
    .action(async (options: OutputCommandOptions & { stdin?: boolean }) => {
      if (!options.stdin) throw new UsageError("moodle mcp session push requires --stdin.");
      await outputMcpResult(runtime, await (await getMcpService()).pushSessionFromStdin(), options);
    });

  addOutputOptions(program.command("commands").description("Describe the complete command tree.")).action(
    async (options: OutputCommandOptions) => {
      const { describeProgram } = await import("./command-contract.js");
      const description = describeProgram(program);
      await runtime.output(description, () => JSON.stringify(description, null, 2), options);
    },
  );

  const skills = program.command("skills").description("Show skill metadata or delegate to the shared skills CLI.").summary("Install the Moodle skill for coding agents");
  skills.action(async () => {
    const { formatSkillSummary } = await import("./skills.js");
    write(`${formatSkillSummary()}\n`);
  });
  skills.command("generate").description("Regenerate the agent skill bundle from the CLI command tree.").action(async () => {
    const { writeGeneratedSkill } = await import("./skills.js");
    writeGeneratedSkill(program);
    write("Generated Moodle skill bundle\n");
  });
  skills.command("add").description("Install the published skill through npx skills add.").allowUnknownOption(true).action(async (_options, command) => {
    const { installSkill } = await import("./skills.js");
    installSkill(command.args);
  });

  for (const [title, names] of Object.entries(HELP_SECTIONS)) {
    // Placed in the order the list names them: that order is the help page.
    for (const name of names) for (const command of program.commands) if (command.name() === name) helpSection(command, title);
  }
  examples(program, [
    "moodle sync  # every unit's files, kept current",
    "moodle submit UNIT \"Assignment 2\" report.pdf",
    "moodle skills add  # let your coding agent read Moodle",
  ]);
  return program;
}

// Ordered by what the CLI saves over the web UI: bulk files and submitting first, then
// handing Moodle to an agent, then reading, which the browser already does well.
const HELP_SECTIONS: Readonly<Record<string, readonly string[]>> = {
  "Get work done": ["sync", "download", "submit", "submission", "due", "grades", "complete", "quiz"],
  "Use with an agent": ["skills", "mcp", "commands"],
  "Browse and read": ["find", "open", "news", "messages", "calendar", "courses", "activities", "attempt", "threads", "forums"],
  "Set up": ["auth", "doctor", "update", "coverage", "completion", "uninstall"],
  "Older views": ["overview", "todo", "alerts", "user"],
};

export async function runCli(argv = process.argv, io: CliIO = {}): Promise<number> {
  const stderr = io.stderr ?? process.stderr;
  const stdout = io.stdout ?? process.stdout;
  if (argv.length === 3 && (argv[2] === "--version" || argv[2] === "-V")) {
    stdout.write(`${VERSION}\n`);
    return 0;
  }
  const args = insertDefaultVerb(argv.slice(2), NOUNS);
  const ui = createUi({
    input: io.stdin ?? process.stdin,
    output: stderr as Writable,
    interactive: detectAudience({
      stdin: io.stdin ?? process.stdin,
      stdout: { isTTY: Boolean(stdout && "isTTY" in stdout && stdout.isTTY) },
      env: io.env ?? process.env,
      format: errorOutputFormat(args, stdout),
    }) === "human",
  });
  const indicator: { settle: () => void; flush?: () => Promise<void> } = { settle: () => {} };
  const env = io.env ?? process.env;
  const skipUpdateCheck = Boolean(env.MOODLE_NO_UPDATE_CHECK || env.CI)
    || args.some((arg) => arg === "--version" || arg === "-V" || arg === "--help" || arg === "-h");
  let update: UpdateOffer | undefined;
  let updateMod: typeof import("./update-check.js") | undefined;
  try {
    if (!skipUpdateCheck) {
      updateMod = await import("./update-check.js");
      update = await updateMod.updateOffer(args, { homeDir: io.homeDir, env: io.env });
    }
    await parseWithPrompts(() => buildProgram({ ...io, rootArgs: args, update, indicator }), args, { ui, fillers: { unit: pickUnit(io, ui, args) } });
    indicator.settle();
    await indicator.flush?.();
    if (update && updateMod) await updateMod.updateNotice(update, stderr, { homeDir: io.homeDir });
    return 0;
  } catch (error) {
    indicator.settle();
    await indicator.flush?.();
    if (isInformationalExit(error)) {
      if (update && updateMod) await updateMod.updateNotice(update, stderr, { homeDir: io.homeDir });
      return 0;
    }
    const format = errorOutputFormat(args, stdout);
    const normalized = normalizeError(asNetworkError(error) ?? error);
    const reference = error instanceof ReferenceError ? error : undefined;
    const reported = reportError(asNetworkError(error) ?? error, "json");
    const envelope = JSON.parse(reported.text);
    const hint = reference?.hint || normalized.hint || ({ auth: "Run moodle auth login, or moodle doctor.", config: "Run moodle doctor to check configuration.", not_found: "Run moodle courses or moodle find QUERY.", usage: "Run moodle --help or moodle commands --json.", upstream: "Run moodle doctor, then retry.", network: "Check the connection, then retry.", unexpected: "Run moodle doctor; use --verbose for request timings.", cancelled: "Retry when ready." }[normalized.code]);
    envelope.error.hint = hint;
    if (error && typeof error === "object" && "submission" in error) envelope.submission = error.submission;
    if (reference) { envelope.error.code = reference.code; envelope.error.message = reference.message; envelope.error.candidates = reference.candidates; envelope.exit_code = reference.code === "ambiguous" ? 2 : 4; }
    stderr.write(format === "table" ? `✗ ${String(envelope.error.message).replace(/\s+/gu, " ")}\n${hint}\n` : `${JSON.stringify(envelope)}\n`);
    return envelope.exit_code;
  }
}

/**
 * Suggest the command that clears the worst check, not a fixed pair. Telling a
 * user to run `moodle auth login` when the cookie store is unreadable sends
 * them straight back into the failure they just reported.
 */
function openInBrowser(url: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open", [url], { stdio: "ignore" });
    child.once("error", error => (error as NodeJS.ErrnoException).code === "ENOENT" ? resolve(false) : reject(error));
    child.once("exit", code => resolve(code === 0));
  });
}

function doctorNextSteps(checks: ReadonlyArray<{ name: string; status: string }>): string[] {
  const failing = new Set(checks.filter(c => c.status !== "pass").map(c => c.name));
  const steps: string[] = [];
  if (failing.has("browser")) steps.push("grant Full Disk Access, then rerun moodle doctor");
  else if (failing.has("session")) steps.push("moodle auth login");
  if (failing.has("sqlite")) steps.push("install Node 22.13+ or Bun");
  if (failing.has("config")) steps.push("moodle courses");
  if (failing.has("job")) steps.push("moodle auth keepalive install");
  return steps.length ? steps : ["moodle todo", "moodle mcp status"];
}

async function dispatchUrl(runtime: Runtime, target: string, options: OutputCommandOptions): Promise<void> {
  const [client, { resolveTopLevelUrl }, { createIntentService }, { createMoodleGateway }] = await Promise.all([
    runtime.getClient(),
    import("./url-resolver.js"),
    import("./intents.js"),
    import("./mcp/gateway.js"),
  ]);
  const resolved = await resolveTopLevelUrl(client.baseUrl, target, (url) => client.resolveCourseIdForUrl(url));
  const [first] = resolved.args ?? [];
  if (!first) {
    throw new UsageError("Unsupported Moodle URL.");
  }
  const service = createIntentService(createMoodleGateway(client));
  let result: Record<string, unknown>;
  switch (resolved.commandName) {
    case "assign": case "quiz": case "resource": case "link": case "page": case "folder": {
      const loaders = { assign: () => client.getAssignment(Number(first)), quiz: () => client.getQuiz(Number(first)), resource: () => client.getResource(Number(first)), link: () => client.getLink(Number(first)), page: () => client.getPage(Number(first)), folder: () => client.getFolder(Number(first)) };
      const [detail, { activitySchema }] = await Promise.all([loaders[resolved.commandName](), import("./intent-contract.js")]);
      result = { item: activitySchema.parse(stripEmpty(itemRow({ ...detail, type: resolved.commandName }))) };
      break;
    }
    case "course": result = await service.run("unit", { unit: Number(first) }); break;
    case "grades": result = await service.run("grades", { unit: Number(first) }); break;
    case "forum:discussion": {
      result = await service.run("thread", { discussion_id: Number(first) });
      const hash = resolved.args?.[1];
      if (hash?.startsWith("#p")) {
        const discussion = await client.getForumDiscussion(Number(first));
        const posts = discussion.posts.filter(p => p.id === Number(hash.slice(2)));
        result = stripEmpty({ thread: { id: discussion.id, name: discussion.subject, unit_id: discussion.course_id, forum_id: discussion.forum_id, url: discussion.url, posts: posts.map(p => postRow(p, discussion.subject)), posts_total: posts.length, offset: 0 } }) as Record<string, unknown>;
      }
      break;
    }
    case "forum:discussions": {
      const refs = await client.getForumDiscussionRefs(Number(first));
      result = stripEmpty({ threads: refs.slice(0, 50).map(t => ({ id: t.id, name: t.subject })), total: refs.length }) as Record<string, unknown>;
      await runtime.output(result, () => formatForumDiscussionRefs(Number(first), refs.slice(0, 50)), options); return;
    }
    default: throw new UsageError("Unsupported Moodle URL.");
  }
  await runtime.output(result, () => runtime.screen(result, options), options);
}

function addForumSearchCommand(command: Command, runtime: Runtime, defaultLimit: number): void {
  addOutputOptions(command.argument("<query>", "Search query"))
    .option("--unit <unit>", "Restrict to a unit code, name, id or URL.")
    .option("--course <course>", "Restrict to a course ID or unique course name match.")
    .option("--forum <forum>", "Restrict to a forum ID or forum URL.")
    .option("--titles-only", "Only search discussion titles.")
    .option("--unread-only", "Only include unread matches.")
    .option("--recent", "Sort matches by newest activity.")
    .option("--limit-forums <number>", "Maximum number of forums to scan.", parsePositiveInt)
    .option("--limit-discussions <number>", "Maximum number of discussions per forum.", parsePositiveInt)
    .option("--limit <number>", "Maximum number of matches.", parsePositiveInt, defaultLimit)
    .action(async (query: string, options: OutputCommandOptions & { course?: string; unit?: string; forum?: string; titlesOnly?: boolean; unreadOnly?: boolean; recent?: boolean; limitForums?: number; limitDiscussions?: number; limit: number }) => {
      const [client, { createIntentService }, { createMoodleGateway }] = await Promise.all([
        runtime.getClient(),
        import("./intents.js"),
        import("./mcp/gateway.js"),
      ]);
      const courseId = options.unit || options.course ? await client.resolveCourseReference((options.unit || options.course)!) : undefined;
      const forumCmid = options.forum
        ? await (await import("./forum.js")).parseForumReference(options.forum, (discussionId) => client.getForumViewCmid(discussionId))
        : undefined;
      const result = await createIntentService(createMoodleGateway(client)).run("search_forums", { query, courseId, forumId: forumCmid, limit: runtime.count("limit", options.limit), includePostText: true, titlesOnly: options.titlesOnly, unreadOnly: options.unreadOnly, sortBy: options.recent ? "recent" : "relevance", maxForums: options.limitForums, maxDiscussionsPerForum: options.limitDiscussions });
      await runtime.output(result, () => runtime.screen(result, options), options);
    });
}

// Accepted after every command, but the root page already lists them as global options;
// repeating the five on each page buried the flags that matter.
function addOutputOptions(command: Command): Command {
  for (const [flags, description] of [
    ["--pretty", "Indent JSON output."],
    ["--json", "Output as JSON."],
    ["--yaml", "Output as YAML."],
    ["--table", "Force human output."],
    ["--fields <fields>", "Keep only listed top-level fields in structured output."],
  ]) command.addOption(command.createOption(flags, description).hideHelp());
  return command;
}

function outputFormat(options: OutputCommandOptions, stdout: CliIO["stdout"]): OutputFormat {
  return resolveFormat(options, Boolean(stdout && "isTTY" in stdout && stdout.isTTY));
}

// What is sent and where it lands are the two facts to check before saying yes, so each gets its own role and line.
// Shown before every quiz write and in `moodle quiz --help`; the person must say yes to it.
const QUIZ_NOTICE = [
  "moodle quiz is beta: it replays the browser's quiz forms, and a Moodle update can break it without warning.",
  "Academic integrity: answers you send are your own submission under your institution's rules. Only use this",
  "where the quiz allows it, and check the attempt in a browser before you finish.",
];

// The key appears as a form field (in either attribute order and either quote style),
// as a script value and as a URL parameter; every spelling is hidden.
export function redactSesskey(html: string): string {
  return html
    .replace(/<input\b[^>]*>/giu, (tag) => (/\bname\s*=\s*["']?sesskey["']?/iu.test(tag) ? tag.replace(/(\bvalue\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/iu, '$1"REDACTED"') : tag))
    .replace(/(["']?sesskey["']?\s*[:=]\s*["']?)[A-Za-z0-9]{8,}/gu, "$1REDACTED");
}

function quizStartSummary(plan: QuizStartPlan, theme: Theme): string {
  const lines = [`${theme.dim(plan.action === "continue" ? "Continue" : "   Start")}  ${theme.target(plan.name || `quiz ${plan.quiz_id}`)}`];
  if (plan.action === "start") {
    const allowed = Number.parseInt(plan.attempts_allowed, 10);
    const number = plan.attempts_used + 1;
    lines.push(`${theme.dim(" Attempt")}  ${number}${Number.isFinite(allowed) ? ` of ${allowed}` : ""}${Number.isFinite(allowed) && number >= allowed ? ` ${theme.tone("danger", "(your last)")}` : ""}`);
    if (plan.grading_method) lines.push(`${theme.dim(" Grading")}  ${plan.grading_method}`);
  }
  lines.push(plan.time_limit
    ? `${theme.dim("    Time")}  ${plan.time_limit}; ${theme.tone("warning", plan.action === "continue" ? "the clock is already running" : "the timer starts now and does not pause")}`
    : `${theme.dim("    Time")}  no time limit shown`);
  lines.push(theme.dim(plan.action === "continue" ? "Moodle reopens the attempt in progress." : "Moodle records the attempt and its start time."));
  return lines.join("\n");
}

function submissionSummary(plan: SubmissionReceipt, final: boolean, theme: Theme): string {
  const destination = `${theme.target(plan.name)}${plan.unit_id ? theme.dim(`  unit ${plan.unit_id}`) : ""}`;
  const lines = plan.uploads.length
    ? [`${theme.dim("Upload")}  ${theme.subject(plan.uploads.map(file => file.name).join(", "))}`, `${theme.dim("    to")}  ${destination}`]
    : [];
  if (plan.text !== undefined) lines.push(`${theme.dim("Save online text to")}  ${destination}`);
  if (!lines.length) lines.push(`${theme.dim("Submit")}  ${destination}`, `${theme.dim("      ")}  ${theme.subject("the files already there")} for grading`);
  if (plan.removed.length) lines.push(`${theme.dim("Remove")}  ${theme.tone("danger", plan.removed.join(", "))} ${theme.dim("first")}`);
  if (plan.statement) lines.push(`${theme.dim(" Agree")}  "${plan.statement}"`);
  if (plan.statement_pending) lines.push(theme.dim("Moodle may ask you to accept a submission statement after the draft is saved."));
  if (plan.group) lines.push(`${theme.dim(" Group")}  ${theme.subject(plan.group)} ${theme.dim("shares these files: every change reaches the whole group")}`);
  // The plan refuses a non-final save unless Moodle showed a draft stage, so each line states a fact.
  lines.push(!final
    ? theme.dim("Saved as a draft; nothing is submitted for grading.")
    : plan.draft_stage === false
      ? theme.tone("warning", "This assignment has no draft stage: saving submits it for grading. Moodle does not allow undoing this.")
      : theme.tone("warning", `Then submit ${plan.group ? "the group's work " : ""}for grading. Moodle does not allow undoing this.`));
  return lines.join("\n");
}

function parseNonNegativeInt(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new UsageError("Expected a nonnegative integer.");
  return number;
}

function parsePositiveInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new UsageError("Expected a positive integer.");
  }
  return parsed;
}

function parseMcpConnectionMode(value: string): "bridge" | "remote" {
  if (value === "bridge" || value === "remote") return value;
  throw new UsageError("MCP connection mode must be 'bridge' or 'remote'.");
}

async function outputMcpResult(runtime: Runtime, result: McpCommandOutput, options: OutputCommandOptions): Promise<void> {
  await runtime.output(result.data, () => (result.next?.length ? `${result.text}\n\n${tryLines(result.next)}` : result.text), options);
}

function errorOutputFormat(args: string[], stdout: CliIO["stdout"]): OutputFormat {
  try {
    return resolveFormat(parseRootOutputOptions(args), Boolean(stdout && "isTTY" in stdout && stdout.isTTY));
  } catch {
    return "json";
  }
}

// A person who typed `moodle activities` is shown their units rather than a usage error.
function pickUnit(io: CliIO, ui: Ui, args: readonly string[] = []): ArgumentFiller {
  return async () => {
    const spin = ui.spinner();
    spin.start("Loading your units");
    try {
      return await selectUnit(spin);
    } catch (error) {
      // Otherwise the spinner keeps drawing over the session error.
      spin.stop("Could not load your units");
      throw error;
    }
  };

  async function selectUnit(spin: ReturnType<Ui["spinner"]>): Promise<string> {
    const [{ loadConfig }, { createMoodleClient }, { parseSiteCookies }] = await Promise.all([import("./config.js"), import("./client.js"), import("./extra-cookies.js")]);
    const loaded = await loadConfig({ env: io.env, cwd: io.cwd, homeDir: io.homeDir, stdin: io.stdin, stderr: (io.stderr ?? process.stderr) as NodeJS.WritableStream, fetch: io.fetchImpl });
    const { baseUrl } = loaded;
    const client = await createMoodleClient(baseUrl, {
      env: io.env,
      extraCookies: parseSiteCookies(loaded.cookies, baseUrl),
      fetchImpl: io.fetchImpl,
      homeDir: io.homeDir,
      enableReadCache: !io.fetchImpl || io.homeDir !== undefined,
      noCache: args.includes("--no-cache"),
      fresh: args.includes("--fresh"),
    });
    try {
      const courses = await client.getCourses();
      spin.stop(`${courses.length} units`);
      return ui.select("Which unit?", courses.map(course => ({ value: String(course.id), label: course.fullname, ...(course.shortname ? { hint: course.shortname } : {}) })));
    } finally {
      await client.flushReadCache().catch(() => undefined);
    }
  }
}

function parseRootOutputOptions(args: string[]): OutputCommandOptions {
  const fieldsIndex = args.findIndex((arg) => arg === "--fields" || arg.startsWith("--fields="));
  const fieldsArg = fieldsIndex >= 0 ? args[fieldsIndex] : "";
  const fields = fieldsArg.startsWith("--fields=") ? fieldsArg.slice("--fields=".length) : fieldsIndex >= 0 ? args[fieldsIndex + 1] : undefined;
  if (fieldsIndex >= 0 && (!fields || fields.startsWith("--"))) {
    throw new UsageError("--fields requires a value.");
  }
  return {
    pretty: args.includes("--pretty"),
    json: args.includes("--json"),
    yaml: args.includes("--yaml"),
    table: args.includes("--table"),
    fields,
  };
}

function queryMatches(text: string, query: string): boolean {
  const haystack = text.toLowerCase().split(/\s+/).join(" ");
  const needle = query.toLowerCase().split(/\s+/).join(" ");
  return needle ? haystack.includes(needle) || needle.split(" ").every((token) => haystack.includes(token)) : true;
}

function pathsReferToSameFile(moduleUrl: string, executable: string | undefined): boolean {
  if (!executable) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(executable);
  } catch {
    return false;
  }
}

const isMain = (import.meta as ImportMeta & { main?: boolean }).main === true || pathsReferToSameFile(import.meta.url, process.argv[1]);
if (isMain) {
  runCli().then((code) => {
    // A command that ran fine but reported a failure (doctor) sets its own code.
    process.exitCode = code || process.exitCode;
  });
}
