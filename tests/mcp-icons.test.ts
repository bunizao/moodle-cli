import { describe, expect, it, vi } from "vitest";

import type { MoodleGateway } from "../src/mcp/gateway.js";
import { BRAND_SVG, type McpIcon } from "../src/mcp/icons.js";
import { LEGACY_PROTOCOL_VERSION, MODERN_PROTOCOL_VERSION } from "../src/mcp/protocol.js";
import { createMoodleMcpServer, TOOL_CATALOG } from "../src/mcp/server.js";
import { createWorkerHandler, digestBearerToken, type SessionBrokerApi } from "../src/worker/index.js";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const modernMeta = {
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
};

function decode(icon: McpIcon): Uint8Array {
  const [header, data] = icon.src.split(",");
  expect(header).toBe(`data:${icon.mimeType};base64`);
  return Uint8Array.from(atob(data!), (char) => char.charCodeAt(0));
}

// Clients render these without a sandbox, so nothing in them may run or fetch.
function expectInertSvg(icon: McpIcon): void {
  expect(icon).toMatchObject({ mimeType: "image/svg+xml", sizes: ["any"] });
  const svg = new TextDecoder().decode(decode(icon));
  expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 24 24">/u);
  expect(svg).not.toMatch(/<script|<foreignObject|href=|url\(|\son\w+=/iu);
}

describe("MCP icons", () => {
  it("identifies the server with a compact inert SVG icon in every handshake", async () => {
    const server = createMoodleMcpServer({} as MoodleGateway);
    const discover = await server.handle({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: modernMeta } });
    const initialize = await server.handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: LEGACY_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "vitest", version: "1.0.0" } } });

    for (const response of [discover, initialize]) {
      const info = (response as { result: { serverInfo: { title: string; icons: McpIcon[] } } }).result.serverInfo;
      expect(info.title).toBe("Moodle");
      expect(info.icons).toHaveLength(1);
      expectInertSvg(info.icons[0]!);
      expect(JSON.stringify(info.icons).length).toBeLessThan(600);
    }
  });

  it("omits per-tool inline base64 icons from tools/list to keep handshakes compact", async () => {
    const server = createMoodleMcpServer({ submitAssignment: vi.fn() } as unknown as MoodleGateway);
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: modernMeta } });
    const tools = (response as { result: { tools: Array<{ name: string; icons?: McpIcon[] }> } }).result.tools;

    expect(tools.map((tool) => tool.name)).toEqual(TOOL_CATALOG.map((tool) => tool.name));
    expect(tools.every((tool) => tool.icons === undefined)).toBe(true);
    expect(JSON.stringify(tools).length).toBeLessThan(12000);
  });

  it("serves the brand mark as a public favicon from the Worker", async () => {
    const mcpServer = { handle: vi.fn() };
    const worker = createWorkerHandler({ mcpServer, broker: () => ({}) as SessionBrokerApi });
    const env = {
      EXPECTED_HOST: "moodle-mcp.example.workers.dev",
      MCP_ACCESS_TOKEN_DIGEST: await digestBearerToken("access-token"),
      SESSION_SYNC_TOKEN_DIGEST: await digestBearerToken("sync-token"),
    };

    const ico = await worker.fetch(new Request("https://moodle-mcp.example.workers.dev/favicon.ico"), env);
    expect(ico.status).toBe(200);
    expect(ico.headers.get("content-type")).toBe("image/png");
    expect([...new Uint8Array(await ico.arrayBuffer()).subarray(0, 8)]).toEqual(PNG_MAGIC);

    const svg = await worker.fetch(new Request("https://moodle-mcp.example.workers.dev/favicon.svg"), env);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(await svg.text()).toBe(BRAND_SVG);
    const wrongHost = await worker.fetch(new Request("https://other.example/favicon.svg"), env);
    expect(wrongHost.status).toBe(403);
    const queryCredential = await worker.fetch(new Request("https://moodle-mcp.example.workers.dev/favicon.svg?token=secret"), env);
    expect(queryCredential.status).toBe(401);
    expect(mcpServer.handle).not.toHaveBeenCalled();
  });
});
