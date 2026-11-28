# Architecture

How PiX fits together: the session model, the Pi SDK boundary, which process
owns what, how sessions live and die locally and on remote hosts, and how
settings resolve. The subsystems with notes of their own are
[Pixie](pixie.md), the [conversation archive](conversation-archive.md),
[built-in skills](builtin-skills.md) and
[provider balances](provider-balances.md).

## Canonical session model

`projectSession(entries, leafId)` follows raw Pi parent links. It aggregates one
user turn with its assistant/tool/summary entries, creates graph edges between
nearest user ancestors, and derives branch chat from the selected leaf path.
`entryAnchorForNode()` returns the raw entry belonging to that node on the
currently active branch, avoiding cross-branch navigation mistakes.

Pi 1.0 and later keep the v3 JSONL format. `parentToolCallId` identifies live
nested tool calls; `nestedCalls` on a saved tool result contains a bounded
summary of names, arguments and status, not each nested result. These are tool
calls, not PiX graph branches or Durable conversations. PiX projects their
summaries and persisted image blocks into branch chat.

## Pi SDK integration

PiX embeds `pi-coding-agent` and `pi-ai`; it does not use `pi-server`.
`pi-sdk.ts` builds the services every session starts from and explicitly
registers the official Codemode, MCP and tool-search extension factories
because SDK sessions do not load them automatically.
The built-in MCP extension uses PiX's agent profile, including on remote hosts.
Loading an extension and activating its tools are separate steps; see the
[user instructions](../README.md#built-in-extensions) for Codemode activation.

The SDK boundary is two files. `pi-sdk.ts` loads the SDK module, builds the
services options and reads the agent profile; `sdk-internals.ts` is the only
place that reaches modules the package entry does not export, each behind a
loader naming the members PiX uses. `test/sdk-internals.test.ts` loads every
one, so an SDK upgrade reports a moved path or a renamed function there
rather than inside a running session. `PiRuntime` (`pi-runtime.ts`) owns one
agent session on top of them: lifecycle, input queue, controls and
projections. The desktop's model broker is a `ModelBrokerOverlay` that a
runtime lays over each model runtime it builds. A graph's branch workers are
`PiRuntime.fork()` runtimes: they share the main runtime's loaded SDK and
prompt defaults and start from its broker catalog, but own their session,
input queue and event stream.

Extension UI is bound in RPC mode. Selection, input and confirmation use
`ExtensionDialogs` and the `ui.request` / `ui.dismiss` events; replies use
`ui.respond` so they can resolve a command waiting for input. `ui.pending`
restores in-memory requests after a renderer reconnect. Remote requests retain
their `projectId` even when the user switches projects. Abort or runtime close
cancels the corresponding requests. Custom TUI components are unsupported.

Pi Durable remains an [isolated recovery probe](../experimental/pi-durable/README.md),
with its own dependencies and storage. It is not loaded or packaged by PiX,
and upgrading the SDK does not add automatic process-crash recovery to PiX.

## Desktop authority

```text
Renderer -> isolated preload -> DesktopHostController -> local execution host
                                                          MainController
                                                          |- PiRuntime (models, skills, login)
                                                          |- SessionRegistry -> GraphRuntime
                                                          |- RemoteSlot pool (WSL/SSH)
                                                          |- WorkspaceService
                                                          |- GitService
                                                          |- ShellService
                                                          |- PixieRuntime -> Pi RPC subprocess
                                                          `- SettingsService
```

Routes are runtime-validated before dispatch. Workspace paths are confined to
the active project. Browser content uses an isolated webview partition.

## Session lifecycle and the remote pool

Opening a session switches the view; it never closes another session's
runtime. `SessionRegistry` (`src/core/session/session-registry.ts`) keeps one
`GraphRuntime` per session file, keyed by the canonical (realpath'd) session
path, and survives project switches — `configure()` only repoints the view at
the entered project's remembered session. Every listing (`PiRuntime.list`,
`SessionFiles.list`) spells that same canonical path, so rows, history, and
registry keys agree even when the project is reached through a junction or
symlink. Only four things close an entry:
idle LRU eviction (`PIX_MAX_LIVE_SESSIONS`, default 4; running entries are
never evicted, and each victim is re-read for liveness and view ownership
right before it is disposed, so a project switch during the pass keeps its
entry), the
project's session directory changing, explicit deletion, and quitting. Every
disposal drains the in-flight operations it races first — cold opens, creates
still writing their file, and the reopen of an entry whose cached runtime
died — refuses new opens for the disposed path or project until the caller's
destructive step finishes, rejects any snapshot an open tries to serve from
inside that window, and a coalesced
background refresh scheduled for an entry that has since been disposed
publishes nothing, so a late open or a late timer cannot outlive the disposal.
Deleting a session drains its in-flight open the same way and unlinks inside
the blocked window, so the late open cannot resurrect the deleted file.

Selection follows request order, not completion order. The registry, desktop
controller, and renderer invalidate older selection requests when another
session or project is chosen. A late load may populate the background cache,
but cannot change the active session, its project's remembered selection, or
the current loading state. Creating a session and opening a read-only fallback
follow the same rule; pending file operations retain their original directory.

### Event routing

Only the session in view drives `current` snapshots and
token streams. A local session's lifecycle events update its project's
history, coalesced to one write per 500 ms burst whether the session is in
view or not; background sessions also push decorated project groups
(`{type:"sessions", payload:{projects}}`). A background session's token events
are stamped with the session's graph id and recorded — never forwarded — so
switching back replays
the in-flight text through the `session.snapshot` resync path; their notices are
dropped the same way a pooled host's are — an invisible workspace must not
toast, and a failed run's state stays on its row and in the session when it is
reopened. A restarted
session (new graph epoch) invalidates only its own progress baselines.
Remote events and delayed replies retain their owning slot's project; both
the project and its selected session must match before a snapshot reaches the
view, and the selection moves both for `session.open` and for the actions that
migrate the runtime to a new file (`newSession`, `fork`, `clone`).
Remote background progress is replayed by its host. List events are
translated into desktop project groups, retaining only the slot's workspace.
Running markers use local registry liveness or the connected remote project's
latest state; foreground snapshots update the row and stop menu immediately.

### Guards

Deleting a session with work in flight is refused until it is
stopped; the `session.stop` route aborts a session's runs from any project.
Navigator requests include `projectId` so identical paths on different hosts
resolve to the correct owner before dispatch; path-only callers remain supported.
Removing a project from the list is refused while any of its sessions run,
whether they live in the local registry or on a pooled remote host; otherwise
the removal disposes that project's pooled host and live entries together, so
neither can write the removed project back into the history. Renames go through
the owning runtime so a static append cannot race the session's own writes.
Local cross-project stop, rename, and delete resolve paths against the owning entry's
session directory (`registry.resolve`), never a directory traversal hole.

### Remote pool

Each remote workspace's host connection lives in a pool keyed
by project id. Switching projects parks the previous client instead of
disposing it, and reconnecting to a pooled project adopts its slot — a second
host would trip the graph ownership lock the pooled one still holds. Each
runtime holds its own `ModelBrokerOverlay`; a session runtime adopts the
project runtime's broker catalog as it is created,
and a later `setBrokerProviders` is pushed into every settled entry, so a
login or a new custom model reaches sessions that were already open. Idle
recycling disposes only quiet hosts: never the workspace in view, never a
host whose `session.list` still reports running work, bounded by
`PIX_MAX_REMOTE_CONNECTIONS` (default 2) and `PIX_REMOTE_IDLE_MS` (default
5 min). Recycling a host also closes its remote terminals and shell runs —
`slotBusy` only weighs session runs, so a shell-only workspace recycles when
its idle window passes. Disconnects keep the slot until replaced so the
degraded bootstrap can present remembered rows. An unplanned disconnect of
the workspace in view recovers on its own: the connection is retried with
exponential backoff (capped by `PIX_REMOTE_RECONNECT_MAX_MS`, default 30 s)
until it returns, the user switches or closes the workspace, or the app
quits. A protocol mismatch stops automatic retries and reports how to
reconnect with a compatible PiX version. A restored transport is announced as `remote.connection
{connected:true}` so the view rehydrates without a manual click. Background
hosts are not reconnected — the idle recycler reaps them as before.

### Lingering hosts and model autonomy

Hosts start detached from their
ssh/wsl launcher and outlive the connection: an unplanned disconnect leaves
their running work alive, and the host exits on its own after
`PIX_HOST_LINGER_MS` (default 10 min) with no client and no running
sessions — or immediately on the desktop's `shutdown` message. Each host's
port, token and pid are remembered in `~/.pix/remote-hosts.json`, so any
later connect (manual, automatic retry, or a fresh desktop session)
reattaches to the lingering host. An incompatible or unreachable host keeps
its handle. Automatic replacement requires either an idle-shutdown
acknowledgement from the old host or confirmation on the remote machine that
its recorded process has exited. Quitting parks hosts that are
mid-run for the next session to reattach to. Model calls prefer the host's
own credentials (its pi CLI login, environment, or deployed keys) and call
providers directly; the desktop brokers only providers the host cannot
authenticate itself. The Remote settings page holds the opt-in
`deployModelCredentialsToRemote`: when on, connecting pushes this
desktop's model API keys and custom model definitions to the host (which
accepts them only when started with `--allow-credential-deploy`), and the
page lists deployed hosts with a per-host revoke. OAuth logins never
leave the desktop, logins the server already had are never removed, and a
desktop logout only revokes providers this desktop deployed. The model
picker still lists the desktop's configured chat models; server-only providers
are not surfaced. Model settings also lists available image and classifier
models, with type counts, filters and grouped provider details. Only chat models
participate in default-model, cycling and thinking preferences; image and
classifier models are called through Codemode.

The broker carries `stream`, `streamSimple`, `generateImages` and `classify`.
Its catalog includes chat, image and classifier models without credential
fields, and each request is checked against the advertised catalog. Image and
classifier calls return one result rather than chat stream events. Host installers
compare the host version, `PIX_REMOTE_PROTOCOL` and the Pi version
(`hostIsCurrent` in `src/core/remote/ssh-host-installer.ts`) so older hosts are
updated before use.

### Shutdown

Quitting flushes pending background history writes, aborts
every local run (settling as `interrupted` with recovered inputs — this is
in-process continuation, not persisted resumption), releases the graph
ownership files, stops idle remote hosts, and detaches from busy remote hosts
so they can finish and be reattached later. Per-graph parallelism stays
capped by `PIX_MAX_PARALLEL_RUNS` (default 8); nothing bounds how many
sessions may run at once beyond the user starting them, which is why the
navigator's running markers are the visibility surface for it.

## Settings precedence

PiX keeps its own profile under `~/.pix` — separate from the pi CLI's `~/.pi`.
On first launch an existing `~/.pi/agent` (logins, custom models, skills) is
copied into `~/.pix/agent` once; afterwards the two profiles evolve
independently. PiX reads:

1. `~/.pix/agent/settings.json`
2. `<project>/.pi/settings.json`

Project settings override global settings. PiX-specific layout and appearance
are stored in `~/.pix/gui.settings.json`.

Settings-page edits save on change. For Pi settings, the renderer schedules a
reload of the current session after a short quiet period, waiting while it is
streaming or compacting; a new session reads the saved settings directly.
Adding `+codemode` under Default tools therefore needs no manual `/reload`.
`codemode.mode` only controls tool exposure after activation. Direct edits to
MCP configuration files still require `/reload` in an existing session.

Model choice resolves in two scopes. Inside a session a draft inherits the model
of the node it branches from (`node.footer.model`), falling back to the session's
current model, so a node runs on its predecessor's model and only a deliberate
pick changes it. Any pick in a model menu is that "last set" model: it writes the
profile defaults (`defaultProvider`/`defaultModel`; Settings → Default model
writes the same keys), so the next new session starts from it, while the open
session keeps its own transcript model — the TUI's split between switching a model
and setting one as the default. Inheriting a model never writes anything, so a
run on an inherited model leaves the default untouched. Every new session resolves
its model like a fresh Pi session: transcript model on resume, then
`defaultProvider`/`defaultModel`, then the first model with configured
credentials.
