# Connect MCP servers

PiX connects external Model Context Protocol servers through its Pi SDK extension.
You can use local stdio programs or Streamable HTTP endpoints.

## Built-in desktop control

PiX desktop builds include the [Cua Driver 0.73.7 CLI](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.73.7). Local canvas sessions and their branches start `cua-driver mcp --direct` over stdio and expose its tools through `codemode` by default. There is no separate driver to install. Pixie and remote SSH or WSL hosts do not register this bundled server.

Open **Settings > MCP servers** and select **Test connection** beside `cua-driver` to verify tool discovery. The `--direct` flag runs Cua in the stdio process. Pi still exposes the tools through Codemode. Run `return await api("mcp__cua_driver__get_window_state")` in Codemode to inspect the window tool’s arguments. If the driver is still connecting, the lookup waits for it.

The built-in `cua-driver` skill is available to the model by default. Invoke it explicitly with `/skill:cua-driver`, or change its invocation preference in **Settings > Skills**. Its [PiX entry point](../desktop-skills/cua-driver/SKILL.md) reads the [official skill](https://github.com/trycua/cua/tree/cua-driver-rs-v0.73.7/libs/cua-driver/rust/Skills/cua-driver) from the running driver through `get_guide` and MCP resources. The guides follow the bundled version and work offline. A user skill with the same name takes priority.

On macOS, grant Accessibility and Screen Recording when prompted. Direct mode runs without Cua's AppKit cursor overlay. On GNOME Wayland, accessibility tools can work without the optional [WinRects helper](https://github.com/trycua/cua/blob/cua-driver-rs-v0.73.7/libs/cua-driver/wayland-helper/README.md#gnome-shell-compatibility). PiX omits that helper, so window screenshots and some foreground input are unavailable there by default.

An entry named `cua-driver` in the global or trusted project's `mcp.json` takes precedence, even when disabled. To turn off desktop control, add the following entry alongside your other servers. Keep `command` because Pi requires a complete server definition to override a bundled server.

```json
{
  "mcpServers": {
    "cua-driver": { "command": "cua-driver", "enabled": false }
  }
}
```

Overriding the bundled server also hides its built-in skill. Remove the entry to restore both. After either change, send `/reload` in the idle session, then `/mcp` to check its status. The standalone `pix mcp list` command lists only servers defined in configuration files.

Both `npm run dev` and `npm run build` prepare the driver for the local platform automatically. The first run needs network access to download the pinned release and notices unless they are already cached. Server-only builds skip this step.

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

| Value      | Agent behavior                                                              |
| ---------- | --------------------------------------------------------------------------- |
| `codemode` | Default. Scripts discover tools with `api()` and call them through `tools`. |
| `deferred` | The agent discovers tools through `tool_search` before calling them.        |
| `direct`   | Tools appear beside the agent's built-in tools.                             |
| `hidden`   | Tools remain unavailable to the agent.                                      |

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
