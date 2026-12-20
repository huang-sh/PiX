<p align="center">
  <img src="resources/icon.png" width="180" alt="PiX logo">
</p>

<h1 align="center">PiX</h1>

<p align="center">A non-linear AI agent workbench — sessions are graphs: branch anytime, and context follows the branch</p>

<p align="center">English · <a href="README.zh.md">中文</a> · <a href="README.ja.md">日本語</a></p>

---

<p align="center">
  <img src="assets/images/pix-session-tree.png" alt="PiX session graph with branches growing left to right">
</p>

A PiX session is not a line — it is a graph that keeps growing: every conversation turn is a node, and any node can sprout a new branch at any time.

## Non-linear sessions

A traditional AI chat is a single timeline: to change direction you either start over or keep piling questions onto the same thread until the context becomes a mess.

PiX organizes a session as a graph that grows left to right:

- Every turn (your prompt plus the assistant's reply and tool calls) is a node on the graph.
- Several directions can live on the same graph — switch to another branch at any time and keep going, without interference.
- When a path works out, keep going deeper; dead ends stay on the graph, and you can always come back and try another route.
- Sessions are real Pi sessions — no new format — so they remain usable outside PiX.
- Session files default to `~/.pix/agent/sessions/<encoded-project-path>/`, using Pi's project directory naming. Settings → Sessions → Session directory can override this location; leave it empty to use the default. `PIX_HOME` relocates the PiX profile.
- Existing sessions in a project's `.pi/sessions/` remain listed alongside profile sessions and can be resumed in place. New sessions use the configured directory; no migration is required.

## Branch anytime

Branching is an everyday action in PiX, not something you have to plan ahead:

- **Fork from any user message**: unhappy with an answer? Fork a new branch from that turn with a different prompt or approach — the original branch stays untouched.
- **Continue from a turn**: select any earlier node on the graph and pick up the conversation from that moment.
- **Clone the active branch**: clone the current branch as a save point and experiment freely. Every branch stays visible on the graph, ready to switch back to at any time.

## Context follows the branch

Switching branches never means re-setting up context — context is part of the branch:

- The **branch chat panel** shows only the messages of the active branch. Switch to another branch and the chat switches with it.
- A single click highlights a node on the graph without touching any panel (graph commands such as /fork act on the highlighted node); a double-click aligns the primary chat panel to that node.
- Double-click a node on the graph to open its conversation in the primary chat panel. Ctrl+double-click (or the right-click menu's "Open in chat panel") pins that branch to a second or third side-by-side chat column — up to 3 columns at once for comparing branches. Each branch keeps a single panel: opening another node of an already-pinned branch retargets that column. Every column scrolls and replies independently. Replying from a pinned column grows that branch in place: the column follows the newly created node, and the primary column keeps the current selection. Closing the last pinned column — or the next start — restores the chat width.
- The **branch context panel** follows the selected node and shows how that turn went: thinking, tool calls, duration, and step count — and you can reply to the selected node right from there.

<p align="center">
  <img src="assets/images/pix-multi-chat-panels.png" alt="Multi chat panels: Ctrl+double-click nodes on different branches to pin up to three side-by-side chat columns for comparison">
</p>

## Working with Pixie

Tell Pixie what you want to accomplish and how to verify it. Pixie can delegate work to agents on the Canvas, track each branch and report back in the conversation where you started.

1. Open a project and configure a chat model in **Settings → Model**.
2. Click the **Pixie** sparkles icon in the left activity bar, or press `⌘E` on macOS or `Ctrl+E` on Windows or Linux. Choose a model at the bottom right of the message box. If the model supports reasoning, you can also set the thinking level.
3. Send a request with a clear goal. For a first task, try asking Pixie to run a few tests.

> Find out how to run this project's unit tests. Run a subset that covers the most recent changes. Show me the exact commands and which tests passed or failed. Leave the code unchanged for now.

<p align="center">
  <img src="assets/images/pixie-workbench.png" alt="Pixie reports three passing CSV export tests and one failure beside a canvas with branches for quoted fields and empty values.">
  <br>
  <em>Example project with simulated test results.</em>
</p>

**Follow the work.** Click **Nodes** at the top right of the Pixie chat and select a task to preview its canvas alongside the conversation. Choose **Open in Canvas mode** to explore the full graph. If a test failed, follow up in the same chat.

> Reproduce the first failure and make the smallest fix. Have a second agent verify it independently. Report which files changed and which tests passed.

**Pick up where you left off.** Use the button beside the PiX logo to open the conversation list. Select a previous conversation or click **New chat**.

**Review project memory.** In a local project, send `tidy project memory` as a standalone message to review earlier project decisions. Send `continue tidying project memory` for the next batch. The selected model receives screened excerpts from past conversations during review.

Learn more about [project memory](docs/pixie.md#project-memory-and-follow-ups), [personalizing Pixie with SOUL.md](docs/pixie.md#pixie-soulmd) and [coordinating agents with pstack](docs/pixie.md#pstack-branch-workflows).

## Built-in extensions

PiX embeds Pi 1.10.0, including its MCP, Codemode and tool-search extensions. Existing Pi v3 JSONL sessions keep working. Tool rows show elapsed time while running and saved durations after completion. Branch chat shows tool images and nested call records. Pi saves each nested call's name, arguments, status and duration. Some outputs are omitted.

Settings → Model groups available models into Chat, Image generation and Classifiers, with counts and type filters. Image and classifier models are used through Codemode; only chat models appear in conversation pickers or support default, cycling and thinking preferences. Saving OpenRouter credentials automatically refreshes the key's available chat models.

Configure MCP in `~/.pix/agent/mcp.json` or a trusted project's `.pi/mcp.json`, on the machine running the session. After editing these files, run `/reload`, then `/mcp` for status, `/mcp login [server]` to sign in, or `/mcp reconnect [server]` to reconnect. PiX supports extension selection, input and confirmation dialogs; TUI-specific custom components still need the Pi terminal.

Connecting an MCP server with the default `codemode` exposure activates Codemode automatically. To enable it yourself, append `, +codemode` to the existing list in Settings → Tools & images → Default tools, then click outside the field to save. This is a project setting: new sessions inherit it, and PiX automatically reloads the current session when it is idle. No manual `/reload` is needed for this settings-page change.

The Codemode tool access setting controls how an active Codemode tool presents other tools. `on` (Alongside other tools) keeps direct tool calls available. `only` (Only through Codemode) hides those direct calls from the model. See [Pi's MCP configuration](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/mcp.md) for server configuration.

**Desktop control.** PiX desktop builds bundle Cua Driver 0.73.7 for macOS, Windows and Linux. Local canvas sessions and their branches enable the `cua-driver` MCP server by default. They can inspect windows, click and type through Codemode. Grant the required OS permissions before use. See [desktop control settings](docs/mcp.md#built-in-desktop-control) to override or disable it.

**File and content search.** The bundled `@ff-labs/pi-fff` extension replaces `find` and `grep` with `fffind` for fuzzy file names, `ffgrep` for content and `fff-multi-grep` for multiple patterns. It indexes files in the background and prioritizes frequently used, recently used, modified and untracked files. An npm copy installed through Pi takes precedence.

`pi-web-access` does not ship with the installer: install it with one click on the Settings → Extensions page and keep it current with `pi update`. It gives the agent web search, URL fetching, PDF extraction, and GitHub research; web search services still use your own configuration and credentials.

PiX also loads internal extensions: `file-changes` snapshots files before and after the agent edits or writes them to power the "Changes" panel; `git-branch` records the working Git branch for each user turn.

PiX automatically indexes Canvas branches, turns and original message addresses in a separate process without calling a model. [Pixie](docs/pixie.md#project-memory-and-follow-ups) can save useful findings in private project notes and read them on demand. Use **Refresh conversation summaries** on the graph to generate detailed summaries with a model. **Settings → Sessions → Conversation index and manual summaries** controls both archive operations on the execution host. Disabling them keeps existing files and leaves agents running.

## CLI

Desktop installers register the `pix` terminal command; macOS registers it on first launch after moving the app to Applications. The desktop CLI uses the bundled runtime and requires no separate Node.js installation. See [CLI documentation](docs/cli.md) for removal and portable-format behavior.

The GUI and CLI share an independent background host and the existing PiX session tree. Multiple terminals can run branches concurrently. Accepted agent tasks survive CLI exits, macOS window closure and minimizing to the tray. “Quit PiX” stops the local host completely; active work requires confirmation, defaulting to cancel.

Interactive mode uses Pi's native terminal editor, Markdown and tool cards, model picker, and searchable tree selector. Type `/` for commands, `/tree` to choose a branch, or `/sessions` to resume.

After installation, open a new terminal in your project directory:

```sh
pix
pix run "Check the project tests"
pix sessions
pix tree --session <session-id-or-path>
```

See [CLI documentation](docs/cli.md) for commands, concurrency, and real agent verification.

## Download

Grab the installer for your platform from [GitHub Releases](https://github.com/huang-sh/PiX/releases):

- **Windows**: `PiX-Setup-x.y.z.exe` (installer) or `PiX-Portable-x.y.z.exe` (portable), x64.
- **macOS**: choose the installer that matches your Mac's chip (check ** → About This Mac**):
  - **Apple silicon** (M1, M2, M3, M4, etc.): `PiX-x.y.z-arm64.dmg`.
  - **Intel processor**: `PiX-x.y.z-x64.dmg`.
  - Open the DMG and double-click PiX. Installation proceeds normally when idle; only running tasks trigger cancellation, recheck, and confirmed interruption options.
  - Zip archives are also available; choose `arm64` for Apple silicon or `x64` for Intel.
- **Linux**: `PiX-x.y.z-x86_64.AppImage` (portable), `PiX-x.y.z-amd64.deb`, `PiX-x.y.z-x86_64.rpm`, plus tar.gz. x64.

Installers are unsigned: if Windows SmartScreen warns, choose "Run anyway"; on macOS, allow the app in System Settings → Privacy & Security on first launch.

## Community

Join our WeChat group and include `pix` in your request message:

<p>
  <img src="assets/images/Weixin.png" width="220" alt="PiX WeChat group QR code">
</p>

## Contributors

Thanks to everyone who has contributed to PiX:

<!-- CONTRIBUTORS:START -->

<a href="https://github.com/huang-sh"><img src="https://avatars.githubusercontent.com/u/24741118?v=4&s=80" width="80" height="80" alt="huang-sh"></a>
<a href="https://github.com/mugpeng"><img src="https://avatars.githubusercontent.com/u/52995448?v=4&s=80" width="80" height="80" alt="mugpeng"></a>
<a href="https://github.com/github-actions[bot]"><img src="https://avatars.githubusercontent.com/in/15368?v=4&s=80" width="80" height="80" alt="github-actions[bot]"></a>
<a href="https://github.com/kennyLeeCrunchy"><img src="https://avatars.githubusercontent.com/u/181809993?v=4&s=80" width="80" height="80" alt="kennyLeeCrunchy"></a>
<a href="https://github.com/kindredzhang"><img src="https://avatars.githubusercontent.com/u/120791467?v=4&s=80" width="80" height="80" alt="kindredzhang"></a>
<a href="https://github.com/xxnuo"><img src="https://avatars.githubusercontent.com/u/54252779?v=4&s=80" width="80" height="80" alt="xxnuo"></a>
<a href="https://github.com/jinjianghao"><img src="https://avatars.githubusercontent.com/u/147498917?v=4&s=80" width="80" height="80" alt="jinjianghao"></a>
<a href="https://github.com/eltociear"><img src="https://avatars.githubusercontent.com/u/22633385?v=4&s=80" width="80" height="80" alt="eltociear"></a>
<!-- CONTRIBUTORS:END -->

Contributions are welcome: open an [issue](https://github.com/huang-sh/PiX/issues) for bugs and ideas, or send a pull request.
