import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { buildProgram, runCli } from "../src/cli.js";
import { describeProgram } from "../src/command-contract.js";
import { projectFields } from "../src/fields.js";
import { cleanText, htmlToStructuredContent } from "../src/html-utils.js";
import { createIntentService } from "../src/intents.js";
import { intentContracts } from "../src/intent-contract.js";
import { createMoodleGateway, type MoodleClientPort } from "../src/mcp/gateway.js";
import { LEGACY_PROTOCOL_VERSION } from "../src/mcp/protocol.js";
import { createMoodleMcpServer, TOOL_CATALOG } from "../src/mcp/server.js";
import { parseActivity } from "../src/parsers.js";
import { activityRow, itemRow, stripEmpty } from "../src/results.js";
import { parseAssignmentHtml } from "../src/scraper.js";
import { renderScreen } from "../src/screens.js";
import { fixtureGateway } from "./fixtures/intent-site.js";

function parseMcpText(response: unknown): Record<string, unknown> {
  const result = (response as { result: { content: Array<{ type: string; text?: string }>; structuredContent?: unknown } }).result;
  const parsed = JSON.parse(result.content[0]!.text!) as Record<string, unknown>;
  expect(result.structuredContent).toEqual(parsed);
  return parsed;
}

describe("token efficiency regressions", () => {
  it("omits hidden global output options from describeProgram subcommands", () => {
    const tree = describeProgram(buildProgram());
    const hiddenFlags = new Set(["--pretty", "--json", "--yaml", "--table", "--fields <fields>"]);
    const walk = (commands: typeof tree.commands): void => {
      for (const cmd of commands) {
        for (const opt of cmd.options) {
          expect(hiddenFlags.has(opt.flags), `${cmd.name} leaked hidden option ${opt.flags}`).toBe(false);
        }
        walk(cmd.commands);
      }
    };
    walk(tree.commands);
    // Keeping hidden options out keeps commands --json under 35 KB (was ~58.6 KB).
    expect(JSON.stringify(tree).length).toBeLessThan(35_000);
  });

  it("compacts MCP inputSchema while still enforcing Zod strict/positive validation at runtime", async () => {
    const serialized = JSON.stringify(TOOL_CATALOG);
    expect(serialized).not.toContain('"additionalProperties":false');
    expect(serialized).not.toContain('"exclusiveMinimum":0');
    expect(serialized).not.toContain('"maxLength":2048');

    const server = createMoodleMcpServer(fixtureGateway());
    const unknownKey = await server.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "due", arguments: { unknown_flag: true } } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    expect(unknownKey).toMatchObject({ error: { code: -32602, data: { type: "INVALID_TOOL_ARGUMENTS" } } });

    const nonPositive = await server.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "unit", arguments: { unit: 0 } } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    expect(nonPositive).toMatchObject({ error: { code: -32602, data: { type: "INVALID_TOOL_ARGUMENTS" } } });
  });

  it("handles MCP file content efficiently: UTF-8 text resource, small binary blob, large binary metadata", async () => {
    const base = fixtureGateway();

    // Text/code file returns UTF-8 text resource without base64 overhead.
    const csvContent = "id,score\n1,95\n2,88\n";
    const textServer = createMoodleMcpServer({
      ...base,
      getFile: async () => ({
        name: "marks.csv",
        mimeType: "text/csv",
        bytes: Buffer.byteLength(csvContent),
        uri: "https://moodle.example.edu/pluginfile.php/1/marks.csv",
        blob: Buffer.from(csvContent, "utf8").toString("base64"),
      }),
    });
    const textRes = await textServer.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "file", arguments: { ref: 200 } } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    const textBlocks = (textRes as { result: { content: Array<Record<string, unknown>> } }).result.content;
    expect(textBlocks[1]).toEqual({
      type: "resource",
      resource: {
        uri: "https://moodle.example.edu/pluginfile.php/1/marks.csv",
        mimeType: "text/csv",
        text: csvContent,
      },
    });

    // Huge text file truncates cleanly at 64,000 chars with metadata.
    const hugeText = "x".repeat(70_000);
    const hugeTextServer = createMoodleMcpServer({
      ...base,
      getFile: async () => ({
        name: "notes.md",
        mimeType: "text/markdown",
        bytes: hugeText.length,
        uri: "https://moodle.example.edu/pluginfile.php/1/notes.md",
        blob: Buffer.from(hugeText, "utf8").toString("base64"),
      }),
    });
    const hugeTextRes = await hugeTextServer.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "file", arguments: { ref: 200 } } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    expect(parseMcpText(hugeTextRes)).toMatchObject({
      file: { truncated: true, returned_chars: 64_000, total_chars: 70_000 },
    });
    const hugeTextBlock = (hugeTextRes as { result: { content: Array<{ resource?: { text?: string } }> } }).result.content[1]!;
    expect(hugeTextBlock.resource?.text?.length).toBe(64_000);

    // Multi-MB non-image binary omits raw base64 resource.blob and returns compact metadata + hint.
    const bigBytes = 512 * 1024;
    const bigPdfServer = createMoodleMcpServer({
      ...base,
      getFile: async () => ({
        name: "lecture.pdf",
        mimeType: "application/pdf",
        bytes: bigBytes,
        uri: "https://moodle.example.edu/pluginfile.php/1/lecture.pdf",
        blob: Buffer.alloc(bigBytes, 0x25).toString("base64"),
      }),
    });
    const bigPdfRes = await bigPdfServer.handle(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "file", arguments: { ref: 200 } } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    const bigPdfContent = (bigPdfRes as { result: { content: Array<Record<string, unknown>> } }).result.content;
    expect(bigPdfContent).toHaveLength(1);
    expect(parseMcpText(bigPdfRes)).toMatchObject({
      file: { name: "lecture.pdf", mime_type: "application/pdf", bytes: bigBytes, omitted_blob: true, hint: expect.stringContaining("moodle dl") },
    });
    expect(JSON.stringify(bigPdfRes).length).toBeLessThan(1200);

    // Non-UTF-8 Latin-1 CSV must never corrupt to U+FFFD replacement characters; small files return raw blob.
    const latin1Bytes = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0a]); // "Café\n" in ISO-8859-1
    const latin1B64 = latin1Bytes.toString("base64");
    const latin1Server = createMoodleMcpServer({
      ...base,
      getFile: async () => ({
        name: "grades.csv",
        mimeType: "text/csv",
        bytes: latin1Bytes.length,
        uri: "https://moodle.example.edu/pluginfile.php/1/grades.csv",
        blob: latin1B64,
      }),
    });
    const latin1Res = await latin1Server.handle(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "file", arguments: { ref: 200 } } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    expect(JSON.stringify(latin1Res)).not.toContain("\uFFFD");
    const latin1Blocks = (latin1Res as { result: { content: Array<Record<string, unknown>> } }).result.content;
    expect(latin1Blocks[1]).toEqual({
      type: "resource",
      resource: {
        uri: "https://moodle.example.edu/pluginfile.php/1/grades.csv",
        mimeType: "text/csv",
        blob: latin1B64,
      },
    });

    // Large (>256 KiB) Latin-1 CSV omits raw blob cleanly with metadata instead of corrupting text.
    const bigLatin1 = Buffer.alloc(300 * 1024, 0xe9);
    const bigLatin1Server = createMoodleMcpServer({
      ...base,
      getFile: async () => ({
        name: "huge-latin1.csv",
        mimeType: "text/csv; charset=iso-8859-1",
        bytes: bigLatin1.length,
        uri: "https://moodle.example.edu/mod/resource/view.php?id=200",
        blob: bigLatin1.toString("base64"),
      }),
    });
    const bigLatin1Res = await bigLatin1Server.handle(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "file", arguments: { ref: 200 } } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    expect(JSON.stringify(bigLatin1Res)).not.toContain("\uFFFD");
    expect(parseMcpText(bigLatin1Res)).toMatchObject({
      file: { name: "huge-latin1.csv", omitted_blob: true, uri: "https://moodle.example.edu/mod/resource/view.php?id=200" },
    });

    // Opt-in omitStructuredContent still works for text-only MCP callers while default preserves structuredContent.
    const compactServer = createMoodleMcpServer(base, { omitStructuredContent: true });
    const compactRes = await compactServer.handle(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "units", arguments: {} } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    ) as { result: { structuredContent?: unknown; content: Array<{ text: string }> } };
    expect(compactRes.result.structuredContent).toBeUndefined();
    expect(JSON.parse(compactRes.result.content[0]!.text)).toMatchObject({ total: expect.any(Number) });

    // Gateway publicFileUrl preserves validated integer ?id= on same-site /mod/resource/view.php while stripping secrets.
    const resourceUrl = "https://moodle.example.edu/mod/resource/view.php?id=91235&token=secret-tok&sesskey=sk";
    const gatewayClient: MoodleClientPort = {
      baseUrl: "https://moodle.example.edu",
      getSiteInfo: async () => ({ userid: 1, username: "u", fullname: "U", sitename: "S", siteurl: "https://moodle.example.edu" }),
      getOverview: async () => ({ user: { userid: 1, username: "u", fullname: "U", sitename: "S", siteurl: "https://moodle.example.edu" }, courses: [], todo: [], errors: [] }),
      getCourses: async () => [],
      getCourseContents: async () => [],
      getActivities: async () => [],
      getActivity: async () => ({ id: 91235, name: "Slides", type: "resource", url: resourceUrl, file_entries: [] }) as never,
      getCourseGrades: async () => ({ course_id: 1, course_name: "C", learner_name: "U", total_grade: "", total_range: "", total_percentage: "", items: [] }),
      getForums: async () => [],
      searchForumContent: async () => [],
      getForumDiscussion: async () => ({ id: 1, subject: "s", course_id: 1, forum_id: 1, group_id: 0, group_name: "", url: "", posts: [] }),
      requestAbsolute: async (url) => {
        const res = new Response("pdf-bytes", {
          headers: { "content-type": "application/pdf", "content-disposition": 'attachment; filename="slides.pdf"' },
        });
        Object.defineProperty(res, "url", { value: url });
        return res;
      },
    };
    const gwFile = await createMoodleGateway(gatewayClient).getFile({ source: 91235 });
    expect(gwFile.uri).toBe("https://moodle.example.edu/mod/resource/view.php?id=91235");
    expect(gwFile.uri).not.toContain("secret-tok");
    expect(gwFile.uri).not.toContain("sesskey");

    // End-to-end gateway -> MCP server: ISO-8859-1 CSV bytes C3 A9 ("Ã©") must NOT be mis-decoded as UTF-8 "é".
    const isoBytes = new Uint8Array([0xc3, 0xa9]);
    const isoGateway = createMoodleGateway({
      ...gatewayClient,
      requestAbsolute: async (url) => {
        const res = new Response(isoBytes, {
          headers: {
            "content-type": "text/csv; charset=iso-8859-1",
            "content-disposition": 'attachment; filename="latin1.csv"',
          },
        });
        Object.defineProperty(res, "url", { value: url });
        return res;
      },
    });
    const isoRes = await createMoodleMcpServer(isoGateway).handle(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "file", arguments: { ref: "https://moodle.example.edu/pluginfile.php/1/latin1.csv" } } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    const isoBlocks = (isoRes as { result: { content: Array<Record<string, unknown>> } }).result.content;
    expect(isoBlocks[1]).toEqual({
      type: "resource",
      resource: {
        uri: "https://moodle.example.edu/pluginfile.php/1/latin1.csv",
        mimeType: "text/csv",
        blob: Buffer.from(isoBytes).toString("base64"),
      },
    });
  });

  it("hardens htmlToStructuredContent and parseActivity against scripts, styles, base64 bombs, zero-width chars, and duplicate links", () => {
    const b64 = "A".repeat(12_000);
    const html = [
      "<style>.banner{color:red}</style>",
      "<script>window.track('noise')</script>",
      "<noscript>Enable JS</noscript>",
      "<template><p>Hidden template</p></template>",
      '<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>',
      "<p>Hello\u200B\uFEFF\u00AD&nbsp;world&#8217;s &mdash; &amp;lt;ok&amp;gt; می‌روم 👩‍💻 &zwnj;&zwj;</p>",
      `<img alt="Diagram" src="data:image/png;base64,${b64}">`,
      '<p><a href="https://example.edu/a">https://example.edu/a</a> <a href="/syllabus">Syllabus</a> <a href="/syllabus">Syllabus</a></p>',
      `<table><tr><th>Col</th></tr><tr><td><style>.x{}</style><img alt="Mini" src="data:image/gif;base64,${b64}">Cell</td></tr></table>`,
    ].join("");

    const out = htmlToStructuredContent(html, "https://moodle.example.edu");
    expect(out.text).not.toContain("banner");
    expect(out.text).not.toContain("track");
    expect(out.text).not.toContain("Enable JS");
    expect(out.text).not.toContain("Hidden template");
    expect(out.text).not.toContain("base64");
    expect(out.text).toContain("Hello world\u2019s \u2014 &lt;ok&gt; می\u200Cروم 👩\u200D💻 \u200C\u200D");
    expect(out.text).toContain("[Diagram] [inline image omitted]");
    expect(out.image_urls).toEqual(["[inline image omitted]"]);
    expect(out.links).toEqual([
      { text: "https://example.edu/a", url: "https://example.edu/a" },
      { text: "Syllabus", url: "https://moodle.example.edu/syllabus" },
    ]);
    expect(out.tables).toEqual([{ headers: ["Col"], rows: [["[Mini] [inline image omitted]Cell"]] }]);

    // Plain-text fast path decodes entities, strips ZWSP/BOM/SHY, preserves ZWNJ/ZWJ joiners, and omits inline data:image URIs.
    const plain = htmlToStructuredContent(
      `Note:\u200B\uFEFF\u00AD\u00A0don&#8217;t miss می‌روم 👩‍💻 &mdash; &#x2026; data:image/png;base64,${b64}`,
      "https://moodle.example.edu",
    );
    expect(plain.text).toBe("Note: don\u2019t miss می\u200Cروم 👩\u200D💻 \u2014 \u2026 [inline image omitted]");

    // Unknown named entities including Object.prototype property names must stay literal.
    expect(cleanText("Example: &constructor; &toString; &valueOf;")).toBe("Example: &constructor; &toString; &valueOf;");

    // parseActivity cleans HTML description instead of keeping raw tags.
    const act = parseActivity({
      id: 10,
      name: "Lab 1",
      modname: "assign",
      description: "<div class='no-overflow'><p>Read&nbsp;<strong>carefully</strong>.</p><script>x()</script></div>",
    });
    expect(act.description).toBe("Read carefully.");
  });

  it("recursively strips null and empty objects and deduplicates assignment item payloads without losing rendered screen content", () => {
    expect(stripEmpty({
      ok: true,
      emptyObj: { a: "", b: [], c: null },
      nestedEmpty: { sub: { x: undefined, y: null } },
      unread: {},
      keep: 0,
    })).toEqual({ ok: true, keep: 0 });

    const parsed = parseAssignmentHtml(
      readFileSync("tests/fixtures/moodle-5.0/assign-graded.html", "utf8"),
      99,
      "https://moodle.example.edu",
    );
    const enriched = {
      ...parsed,
      type: "assign",
      url: "https://moodle.example.edu/elearning/moodle/mod/assign/view.php?id=99",
      completion: 0,
      submission: {
        ...parsed.submission,
        text: "Final essay text — see Project Repo, Rubric, view.php?id=41, and Notes.",
        text_html: '<p>Final essay text — see <a href="https://github.com/student/project">Project Repo</a>, <a href="view.php?id=41">Rubric</a>, <a href="view.php?id=41">view.php?id=41</a>, and <a href="/mod/page/view.php?id=5">Notes</a>.</p>',
        files: [{ name: "essay.pdf", url: "https://moodle.example.edu/pluginfile.php/1/essay.pdf", requires_authentication: true }],
        comments: [],
      },
    };
    const projected = stripEmpty(itemRow(enriched)) as Record<string, unknown>;
    expect(projected).not.toHaveProperty("feedback_comments");
    expect(projected).not.toHaveProperty("criteria");
    // Explicit completion: 0 is preserved for JSON and "Complete: no" screen accuracy.
    expect(projected.completion).toBe(0);
    expect((projected.submission as Record<string, unknown>).text).toBe("Final essay text — see Project Repo, Rubric, view.php?id=41, and Notes.");
    expect(projected.submission).not.toHaveProperty("text_html");
    expect((projected.submission as { links?: unknown[] }).links).toEqual([
      { text: "Project Repo", url: "https://github.com/student/project" },
      { text: "Rubric", url: "https://moodle.example.edu/elearning/moodle/mod/assign/view.php?id=41" },
      { text: "view.php?id=41", url: "https://moodle.example.edu/elearning/moodle/mod/assign/view.php?id=41" },
      { text: "Notes", url: "https://moodle.example.edu/mod/page/view.php?id=5" },
    ]);
    expect(intentContracts.item.output.safeParse({ item: projected }).success).toBe(true);
    expect((projected.submission as { files: Array<Record<string, unknown>> }).files[0]).not.toHaveProperty("requires_authentication");

    // Feedback files live once under feedback.files and are not duplicated in top-level files.
    const fb = projected.feedback as { comments?: string; files?: Array<{ url: string }>; criteria?: unknown[] };
    expect(fb.comments).toBeTruthy();
    const fbUrls = new Set((fb.files ?? []).map((f) => f.url));
    const topFiles = (projected.files as Array<{ url: string }> | undefined) ?? [];
    expect(topFiles.some((f) => fbUrls.has(f.url))).toBe(false);

    // Human screen still renders feedback comments, criteria, submission links, and Complete: no cleanly.
    const screen = renderScreen({ item: projected }, { width: 100 });
    expect(screen).toContain(fb.comments!);
    expect(screen).toContain("https://github.com/student/project");
    expect(screen).toContain("Complete: no");
    for (const c of (fb.criteria ?? []) as Array<{ name: string }>) {
      expect(screen).toContain(c.name);
    }

    // activityRow preserves completion: 0 and omits requires_authentication: true, keeping completion: 1 and requires_authentication: false.
    expect(stripEmpty(activityRow({
      id: 1, name: "A", modname: "resource", url: "", visible: true, description: "", completion: 0,
      file_entries: [{ name: "a.pdf", url: "https://moodle.example.edu/a.pdf", requires_authentication: true }],
    }))).toEqual({ id: 1, name: "A", type: "resource", completion: 0, files: [{ name: "a.pdf", url: "https://moodle.example.edu/a.pdf" }] });
    expect(stripEmpty(activityRow({
      id: 2, name: "B", modname: "resource", url: "", visible: true, description: "", completion: 1,
      file_entries: [{ name: "pub.pdf", url: "https://cdn.example.org/pub.pdf", requires_authentication: false }],
    }))).toEqual({ id: 2, name: "B", type: "resource", completion: 1, files: [{ name: "pub.pdf", url: "https://cdn.example.org/pub.pdf", requires_authentication: false }] });
  });

  it("supports limit/offset on calendar and unit, and max_chars/offset on item page content", async () => {
    const base = fixtureGateway();
    const manyEvents = Array.from({ length: 65 }, (_, i) => ({
      id: i + 1,
      name: `Event ${i + 1}`,
      description: "",
      starts_at: 1800000000 + i * 3600,
      duration: 3600,
      event_type: "course",
      course_id: 2,
      course_name: "Algorithms",
      location: "",
      url: "",
    }));
    const longPage = "0123456789".repeat(3000); // 30,000 chars
    const service = createIntentService({
      ...base,
      getCalendar: async () => manyEvents,
      getActivity: async () => ({
        id: 500,
        name: "Long reading",
        type: "page",
        course_id: 2,
        course_name: "Algorithms",
        section_name: "Week 7",
        content_text: longPage,
        url: "https://moodle.example.edu/mod/page/view.php?id=500",
      }),
    });

    const calPage1 = await service.run("calendar", { days: 30, limit: 10, offset: 0 });
    expect(calPage1).toMatchObject({ total: 65, offset: 0, has_more: true });
    expect((calPage1.events as unknown[]).length).toBe(10);

    const calPageEnd = await service.run("calendar", { days: 30, limit: 10, offset: 60 });
    expect(calPageEnd).toMatchObject({ total: 65, offset: 60, has_more: false });
    expect((calPageEnd.events as unknown[]).length).toBe(5);

    const unitIndexPage = await service.run("unit", { unit: "algo-2", limit: 1, offset: 1 });
    expect(unitIndexPage).toMatchObject({ total: 2, offset: 1, has_more: false });
    expect((unitIndexPage.sections as Array<{ name: string }>).map((s) => s.name)).toEqual(["Week 17"]);

    const unitSectionPage = await service.run("unit", { unit: "algo-2", section: "week 7", limit: 1, offset: 0 });
    expect(unitSectionPage).toMatchObject({ offset: 0, has_more: true });
    expect((unitSectionPage.sections as Array<{ activities: unknown[] }>)[0]!.activities).toHaveLength(1);

    // Shared/CLI item call without explicit max_chars returns the full 30,000-char page losslessly.
    const fullItem = await service.run("item", { ref: 500 });
    expect(((fullItem.item as { content_text: string }).content_text).length).toBe(30_000);
    expect(fullItem.item).not.toHaveProperty("content_truncated");

    // MCP item tool defaults to bounded 24,000-char pagination with explicit offset/max_chars controls.
    const mcpLongRes = await createMoodleMcpServer({
      ...base,
      getActivity: async () => ({
        id: 500,
        name: "Long reading",
        type: "page",
        course_id: 2,
        course_name: "Algorithms",
        section_name: "Week 7",
        content_text: longPage,
        url: "https://moodle.example.edu/mod/page/view.php?id=500",
      }),
    }).handle(
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "item", arguments: { ref: 500 } } },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    const mcpLongData = parseMcpText(mcpLongRes);
    expect(mcpLongData.item).toMatchObject({ content_truncated: true, content_total_chars: 30_000 });
    expect(((mcpLongData.item as { content_text: string }).content_text).length).toBe(24_000);

    const chunk1 = await service.run("item", { ref: 500, max_chars: 1000, offset: 0 });
    expect(chunk1.item).toMatchObject({ content_truncated: true, content_total_chars: 30_000 });
    expect(((chunk1.item as { content_text: string }).content_text).length).toBe(1000);

    const chunk2 = await service.run("item", { ref: 500, max_chars: 1000, offset: 29_500 });
    expect(chunk2.item).toMatchObject({ content_offset: 29_500, content_total_chars: 30_000 });
    expect(chunk2.item).not.toHaveProperty("content_truncated");
    expect(((chunk2.item as { content_text: string }).content_text).length).toBe(500);
  });

  it("projects --fields across wrapped envelopes, auto-descended rows, dotted paths, and rejects invalid/forbidden paths", async () => {
    const dueEnvelope = {
      due: [
        { id: 1, activity_id: 101, name: "Essay 1", due: "2026-09-19T15:55:00+02:00", unit_code: "COMP101" },
        { id: 2, activity_id: 102, name: "Quiz 2", due: "2026-09-21T15:55:00+02:00", unit_code: "COMP102" },
      ],
      total: 2,
    };

    // Auto-descend into single collection array even when "due" is also a top-level wrapper key.
    expect(projectFields(dueEnvelope, "name,due")).toEqual({
      due: [
        { name: "Essay 1", due: "2026-09-19T15:55:00+02:00" },
        { name: "Quiz 2", due: "2026-09-21T15:55:00+02:00" },
      ],
      total: 2,
    });

    // Top-level selection still works verbatim.
    expect(projectFields(dueEnvelope, "due,total")).toEqual(dueEnvelope);

    // Dotted paths from root project nested array rows cleanly.
    expect(projectFields(dueEnvelope, "due.name,due.due")).toEqual({
      due: [
        { name: "Essay 1", due: "2026-09-19T15:55:00+02:00" },
        { name: "Quiz 2", due: "2026-09-21T15:55:00+02:00" },
      ],
    });

    // Nested dotted paths inside grades envelope.
    const gradesEnvelope = {
      grades: [{ unit_id: 2, code: "algo-2", graded: 1, items: [{ id: 1, name: "Quiz", grade: "8", range: "0-10" }] }],
      total: 1,
      mode: "graded",
    };
    expect(projectFields(gradesEnvelope, "code,items.name,items.grade")).toEqual({
      grades: [{ code: "algo-2", items: [{ name: "Quiz", grade: "8" }] }],
      total: 1,
      mode: "graded",
    });

    // Single wrapped object auto-descent and dotted path.
    const itemEnvelope = { item: { id: 31, name: "Essay 1", grade: "85", feedback: { comments: "Great", files: [] } } };
    expect(projectFields(itemEnvelope, "id,name,grade")).toEqual({ item: { id: 31, name: "Essay 1", grade: "85" } });
    expect(projectFields(itemEnvelope, "item.name,item.feedback.comments")).toEqual({ item: { name: "Essay 1", feedback: { comments: "Great" } } });

    // Hybrid envelope ({ item, threads, total }): --fields id,name projects primary `item`, NOT secondary `threads`.
    const forumItemEnvelope = {
      item: { id: 301, name: "Announcements", type: "forum", description: "Long description" },
      threads: [{ id: 10, name: "Welcome" }, { id: 11, name: "Week 1" }],
      total: 2,
    };
    expect(projectFields(forumItemEnvelope, "id,name")).toEqual({
      item: { id: 301, name: "Announcements" },
      threads: [{ id: 10, name: "Welcome" }, { id: 11, name: "Week 1" }],
      total: 2,
    });
    expect(projectFields(forumItemEnvelope, "id,type")).toEqual({
      item: { id: 301, type: "forum" },
      threads: [{ id: 10, name: "Welcome" }, { id: 11, name: "Week 1" }],
      total: 2,
    });
    expect(projectFields(forumItemEnvelope, "threads.id,threads.name")).toEqual({
      threads: [{ id: 10, name: "Welcome" }, { id: 11, name: "Week 1" }],
    });

    // Hybrid unit envelope ({ unit, sections, total }): projects primary `unit` on shared fields, or `sections` on section fields.
    const unitEnvelope = {
      unit: { id: 2, code: "CS1", name: "Intro CS" },
      sections: [{ id: 10, name: "Week 1", activity_count: 3 }],
      total: 1,
    };
    expect(projectFields(unitEnvelope, "id,name")).toEqual({
      unit: { id: 2, name: "Intro CS" },
      sections: [{ id: 10, name: "Week 1", activity_count: 3 }],
      total: 1,
    });
    expect(projectFields(unitEnvelope, "name,activity_count")).toEqual({
      unit: { id: 2, code: "CS1", name: "Intro CS" },
      sections: [{ name: "Week 1", activity_count: 3 }],
      total: 1,
    });
    expect(projectFields(unitEnvelope, "sections.id,sections.name")).toEqual({
      sections: [{ id: 10, name: "Week 1" }],
    });

    // Empty stripped list envelope does not error.
    expect(projectFields({ total: 0 }, "name,due")).toEqual({ total: 0 });

    // Unknown and forbidden paths throw UsageError with Valid fields hint.
    expect(() => projectFields(dueEnvelope, "nonexistent")).toThrow(/Valid fields/);
    expect(() => projectFields(dueEnvelope, "__proto__")).toThrow(/Invalid field path/);

    // End-to-end CLI check: `moodle courses --json --fields id,code`
    const BASE_URL = "https://moodle.example.edu";
    let stdout = "";
    let stderr = "";
    const code = await runCli(["node", "moodle", "courses", "--json", "--fields", "id,code"], {
      env: { MOODLE_BASE_URL: BASE_URL, MOODLE_SESSION: "fixture" },
      stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
      stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
      fetchImpl: async (url, init) => {
        if (init?.method !== "POST") {
          return new Response('<script>M.cfg = {"sesskey":"s","userId":7};</script><body id="page-my-index"></body>');
        }
        const calls = JSON.parse(String(init.body)) as Array<{ methodname: string }>;
        return Response.json(calls.map((c, idx) => ({
          index: idx,
          error: false,
          data: c.methodname === "core_enrol_get_users_courses"
            ? [{ id: 101, shortname: "CS101", fullname: "Intro CS", category: 1, visible: true, startdate: 1700000000 }]
            : { userid: 7, username: "ada", fullname: "Ada", sitename: "Moodle", siteurl: BASE_URL, timezone: "UTC" },
        })));
      },
    });
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({ units: [{ id: 101, code: "CS101" }], total: 1 });
  });

  it("preserves resolved subpath submission links on digit, punctuation, Unicode, and self-labeled adjacent-punctuation collisions while pruning standalone verbatim URLs under activities show --json", async () => {
    const SUBPATH_BASE = "https://moodle.example.edu/subpath";
    const assignHtml = `<!doctype html><html><body class="course-10"><script>M.cfg = {"sesskey":"s","userId":7};</script>
      <div id="page-header"><h1>Essay 1</h1></div>
      <div id="region-main"><div role="main">
        <div class="submissionstatustable"><table><tbody>
          <tr><th>Submission status</th><td>Submitted for grading</td></tr>
          <tr><th>Online text</th><td><div class="assignsubmission_onlinetext"><div class="no-overflow"><p>Compare ${SUBPATH_BASE}/mod/assign/view.php?id=410 with <a href="view.php?id=41">view.php?id=41</a> and <a href="/subpath/notes">Assignment</a> <a href="/subpath/notes!">${SUBPATH_BASE}/notes!</a> plus <a href="${SUBPATH_BASE}/punct">${SUBPATH_BASE}/punct</a>! See ${SUBPATH_BASE}/guide中文.pdf for <a href="/subpath/guide">Guide</a> and <a href="${SUBPATH_BASE}/mod/assign/view.php?id=42">Ref 42</a> ${SUBPATH_BASE}/mod/assign/view.php?id=42</p></div></div></td></tr>
        </tbody></table></div>
      </div></div>
    </body></html>`;
    let stdout = "";
    let stderr = "";
    const code = await runCli(["node", "moodle", "activities", "show", "99", "--json"], {
      env: { MOODLE_BASE_URL: SUBPATH_BASE, MOODLE_SESSION: "fixture", MOODLE_NO_UPDATE_CHECK: "1" },
      stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
      stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (init?.method === "POST") {
          const calls = JSON.parse(String(init.body)) as Array<{ methodname: string }>;
          return Response.json(calls.map((c, idx) => {
            if (c.methodname === "core_course_get_course_module") {
              return { index: idx, error: false, data: { cm: { id: 99, course: 10, modname: "assign", name: "Essay 1" } } };
            }
            if (c.methodname === "core_enrol_get_users_courses") {
              return { index: idx, error: false, data: [{ id: 10, shortname: "CS10", fullname: "Course 10", category: 1, visible: true, startdate: 0 }] };
            }
            if (c.methodname === "core_webservice_get_site_info") {
              return { index: idx, error: false, data: { userid: 7, username: "ada", fullname: "Ada", sitename: "LMS", siteurl: SUBPATH_BASE, timezone: "UTC" } };
            }
            return { index: idx, error: false, data: [] };
          }));
        }
        if (url.includes("/mod/assign/view.php?id=99")) {
          const res = new Response(assignHtml, { headers: { "content-type": "text/html" } });
          Object.defineProperty(res, "url", { value: `${SUBPATH_BASE}/mod/assign/view.php?id=99` });
          return res;
        }
        return new Response('<script>M.cfg = {"sesskey":"s","userId":7};</script><body id="page-my-index"></body>');
      },
    });
    expect(code, stderr).toBe(0);
    const parsed = JSON.parse(stdout) as { item: { submission?: { text?: string; links?: Array<{ text: string; url: string }> } } };
    expect(parsed.item.submission?.text).toBe(
      `Compare ${SUBPATH_BASE}/mod/assign/view.php?id=410 with view.php?id=41 and Assignment ${SUBPATH_BASE}/notes! plus ${SUBPATH_BASE}/punct! See ${SUBPATH_BASE}/guide中文.pdf for Guide and Ref 42 ${SUBPATH_BASE}/mod/assign/view.php?id=42`,
    );
    // Digit (id=410), RFC 3986 punctuation (notes!), self-labeled URL glued to punctuation (punct!), and Unicode/IRI
    // (guide中文.pdf) links are preserved, while standalone whitespace-delimited verbatim URLs (notes!, id=42) are pruned.
    expect(parsed.item.submission?.links).toEqual([
      { text: "view.php?id=41", url: `${SUBPATH_BASE}/mod/assign/view.php?id=41` },
      { text: "Assignment", url: `${SUBPATH_BASE}/notes` },
      { text: `${SUBPATH_BASE}/punct`, url: `${SUBPATH_BASE}/punct` },
      { text: "Guide", url: `${SUBPATH_BASE}/guide` },
    ]);
  });

  it("preserves self-labeled links in forum posts under threads show --json", async () => {
    const BASE_URL = "https://moodle.example.edu";
    let stdout = "";
    let stderr = "";
    const code = await runCli(["node", "moodle", "threads", "show", "77", "--json"], {
      env: { MOODLE_BASE_URL: BASE_URL, MOODLE_SESSION: "fixture", MOODLE_NO_UPDATE_CHECK: "1" },
      stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
      stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
      fetchImpl: async (_input, init) => {
        if (init?.method === "POST") {
          const calls = JSON.parse(String(init.body)) as Array<{ methodname: string }>;
          return Response.json(calls.map((c, idx) => {
            if (c.methodname === "mod_forum_get_discussion_posts") {
              return {
                index: idx,
                error: false,
                data: {
                  courseid: 10,
                  forumid: 5,
                  posts: [{
                    id: 701,
                    discussionid: 77,
                    subject: "Reading notes",
                    message: '<p>Read <a href="https://example.test/notes">https://example.test/notes</a>!</p>',
                    timecreated: 1700000000,
                    timemodified: 1700000000,
                    author: { id: 7, fullname: "Ada" },
                    urls: { view: `${BASE_URL}/mod/forum/discuss.php?d=77#p701` },
                  }],
                },
              };
            }
            if (c.methodname === "core_webservice_get_site_info") {
              return { index: idx, error: false, data: { userid: 7, username: "ada", fullname: "Ada", sitename: "LMS", siteurl: BASE_URL, timezone: "UTC" } };
            }
            return { index: idx, error: false, data: [] };
          }));
        }
        return new Response('<script>M.cfg = {"sesskey":"s","userId":7};</script><body id="page-my-index"></body>');
      },
    });
    expect(code, stderr).toBe(0);
    const parsed = JSON.parse(stdout) as { thread: { posts: Array<{ message_text?: string; links?: Array<{ text: string; url: string }> }> } };
    expect(parsed.thread.posts[0]?.message_text).toBe("Read https://example.test/notes!");
    expect(parsed.thread.posts[0]?.links).toEqual([
      { text: "https://example.test/notes", url: "https://example.test/notes" },
    ]);
  });
});
