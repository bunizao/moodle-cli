import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { VERSION } from "./version.js";
import { renderRootHelp, rootHelpContext } from "./root-help.js";

function isVersionOnly(argv: readonly string[]): boolean {
  return argv.length === 3 && (argv[2] === "--version" || argv[2] === "-V");
}

function matchRootHelp(argv: readonly string[]): { noColor: boolean } | null {
  if (argv.length === 3 && (argv[2] === "--help" || argv[2] === "-h" || argv[2] === "help")) {
    return { noColor: false };
  }
  if (argv.length === 4) {
    const a = argv[2];
    const b = argv[3];
    if (a === "--no-color" && (b === "--help" || b === "-h" || b === "help")) return { noColor: true };
    if ((a === "--help" || a === "-h") && b === "--no-color") return { noColor: true };
  }
  return null;
}

function canUseFastRootHelp(stream: { columns?: number } | undefined): boolean {
  return stream?.columns === undefined || stream.columns >= 80;
}

export async function runCli(argv = process.argv, io?: Record<string, unknown>): Promise<number> {
  if (isVersionOnly(argv)) {
    const stdout = (io?.stdout as { write(chunk: string): boolean } | undefined) ?? process.stdout;
    stdout.write(`${VERSION}\n`);
    return 0;
  }
  const helpMatch = matchRootHelp(argv);
  if (helpMatch) {
    const stdout = (io?.stdout as { write(chunk: string): boolean; isTTY?: boolean; hasColors?: () => boolean; columns?: number } | undefined) ?? process.stdout;
    if (canUseFastRootHelp(stdout)) {
      const env = (io?.env as NodeJS.ProcessEnv | undefined) ?? process.env;
      const { color, terminal, width } = rootHelpContext(stdout, env, helpMatch.noColor);
      stdout.write(renderRootHelp(color, terminal, width));
      return 0;
    }
  }
  const { runCli: run } = await import("./cli.js");
  return run(argv, io as never);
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
  const helpMatch = matchRootHelp(process.argv);
  if (isVersionOnly(process.argv)) {
    process.stdout.write(`${VERSION}\n`);
  } else if (helpMatch && canUseFastRootHelp(process.stdout)) {
    const { color, terminal, width } = rootHelpContext(process.stdout, process.env, helpMatch.noColor);
    process.stdout.write(renderRootHelp(color, terminal, width));
  } else {
    runCli().then((code) => {
      // A command that ran fine but reported a failure (doctor) sets its own code.
      process.exitCode = code || process.exitCode;
    });
  }
}
