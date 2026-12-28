# @bunizao/moodle-mcp

MCP server for [Moodle](https://moodle.org): deadlines, grades, files and forums for your AI agent. This package starts the server that ships in [moodle-cli](https://github.com/bunizao/moodle-cli), the same as `moodle mcp serve`.

## Set up

Sign in to Moodle once:

```bash
npm install -g moodle-cli
moodle auth login
```

Then add the server to your MCP client:

```json
{
  "mcpServers": {
    "moodle": { "command": "npx", "args": ["-y", "@bunizao/moodle-mcp"] }
  }
}
```

In Claude Code: `claude mcp add moodle -- npx -y @bunizao/moodle-mcp`

The npm package named `moodle-mcp`, without `@bunizao/`, is a different project.

- [Docs](https://unicorn.tuuhub.com/docs/moodle/mcp-server), including a private remote server for Claude and ChatGPT on the web
- [Source and issues](https://github.com/bunizao/moodle-cli)
