import { defineCatalog, type Catalog, type Operation } from "@bunizao/cli-kit/operations";

import { intentContracts, type ToolName } from "./intent-contract.js";
import { createIntentService } from "./intents.js";
import type { MoodleFile, MoodleGateway } from "./mcp/gateway.js";

// Moodle's Operation catalog, published from `moodle-cli/core`. The schemas and prose stay in
// intent-contract.ts; this adds what a host needs to run them: which input a command line takes
// positionally, which Operations change Moodle or need local files, and the handler.
// The context is a MoodleGateway: createMoodleGateway(createMoodleClientCore(...)) on any runtime.

// Positional arguments in the order the moodle commands take them.
const ARGS: Readonly<Record<ToolName, readonly string[]>> = {
  home: [],
  due: ["unit"],
  units: [],
  unit: ["unit", "section"],
  find: ["query", "unit"],
  item: ["ref"],
  attempt: ["attempt"],
  grades: ["unit"],
  news: ["unit"],
  thread: ["discussion_id"],
  search_forums: ["query"],
  submit: ["ref", "files"],
  file: ["ref"],
  messages: [],
  conversation: ["conversation_id"],
  calendar: [],
};

function contractOperation(name: Exclude<ToolName, "file">): Operation<MoodleGateway> {
  const { input, output, ...prose } = intentContracts[name];
  const submit = name === "submit";
  return {
    ...prose,
    name,
    input,
    output,
    args: ARGS[name],
    // Submitting replaces files and a final submission cannot be withdrawn from here.
    mutates: submit,
    destructive: submit,
    idempotent: !submit,
    needsLocalFilesystem: submit,
    // One service per call: its caches last one request, as in the CLI and the MCP server.
    run: (gateway: MoodleGateway, parsed: Record<string, unknown>) => createIntentService(gateway).run(name, parsed),
  };
}

// The file comes back whole (name, MIME type and base64 blob, at most 16 MiB), so it has no
// JSON output schema; the MCP server turns it into image or resource content.
const file: Operation<MoodleGateway> = {
  ...(({ input: _input, output: _output, ...prose }) => prose)(intentContracts.file),
  name: "file",
  input: intentContracts.file.input,
  args: ARGS.file,
  mutates: false,
  run: async (gateway: MoodleGateway, parsed: { ref: string | number }): Promise<MoodleFile> => {
    const service = createIntentService(gateway);
    return gateway.getFile({ source: await service.fileSource(parsed.ref) });
  },
};

export const moodleCatalog: Catalog<MoodleGateway> = defineCatalog(
  "moodle",
  (Object.keys(intentContracts) as ToolName[]).map((name) => (name === "file" ? file : contractOperation(name))),
);
