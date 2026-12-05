# Connect MCP servers

PiX connects external Model Context Protocol servers through its Pi SDK extension.
You can use local stdio programs or Streamable HTTP endpoints.

## Add a server

1. Open **Settings > MCP servers**.
2. Select **Global** to use the server across projects, or **Project** to configure the current project.
3. Add the server under `mcpServers` in the JSON editor.
4. Save the configuration.
5. Run **Test connection** to check the server and list its tools. A stdio test starts a temporary process and closes it afterward.
6. Start a new session, or send `/reload` in an idle session to load the saved configuration.

For a local stdio server, specify its executable and arguments:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}
```

For a Streamable HTTP server, specify its endpoint:

```json
{
  "mcpServers": {
    "docs": {
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${DOCS_TOKEN}"
      }
    }
  }
}
```

Replace the example endpoint with your server's URL. Set `DOCS_TOKEN` in the environment of the PiX Host process.
For a server that uses OAuth, omit the `Authorization` header and use **Sign in**.
If the browser cannot reach the callback host, paste the final redirect URL into the sign-in dialog.

## Choose how the agent calls tools

Set `exposure` on a server to control tool discovery:

| Value      | Agent behavior                                                                      |
| ---------- | ----------------------------------------------------------------------------------- |
| `codemode` | Default. Scripts discover tools with `searchTools()` and call them through `tools`. |
| `deferred` | The agent discovers tools through `tool_search` before calling them.                |
| `direct`   | Tools appear beside the agent's built-in tools.                                     |
| `hidden`   | Tools remain unavailable to the agent.                                              |

For a small tool set, add `"exposure": "direct"` to its server entry.
Set `"enabled": false` to disable a server without removing its configuration.

## Override a global server for one project

In the **Project** configuration, use the same server name.
A complete entry replaces the global server. An entry with only `enabled`, `exposure`, or `toolExposure` overrides those fields:

```json
{
  "mcpServers": {
    "filesystem": {
      "enabled": false
    }
  }
}
```

Global configuration is stored in `~/.pix/agent/mcp.json`.
Project configuration is stored in `<project>/.pi/mcp.json`.
`PIX_HOME` relocates the PiX profile.
Treat project configuration as executable code because a stdio entry can start a program.

## Use a remote workspace

Open the remote workspace before editing MCP settings.
The configuration, stdio executable, environment variables, and OAuth credentials belong to that workspace's Host.
Install stdio programs on that host.
Credentials stay on their host and are not copied from your desktop.

## Check a running session

Send `/mcp` to report the session's server status.
Use `/mcp reconnect <server>` to reconnect, `/mcp login <server>` to sign in, or `/mcp logout <server>` to sign out.

The settings panel's connection test is temporary. Its result does not describe another session's live connection.
Each session owns its MCP connections and stdio processes. Closing or reloading that session closes them.
PiX does not implement p2's `shared` or `runOn` configuration options.
