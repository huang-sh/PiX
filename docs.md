# Architecture and delivery notes

## Canonical session model

`projectSession(entries, leafId)` follows raw Pi parent links. It aggregates one
user turn with its assistant/tool/summary entries, creates graph edges between
nearest user ancestors, and derives branch chat from the selected leaf path.
`entryAnchorForNode()` returns the raw entry belonging to that node on the
currently active branch, avoiding cross-branch navigation mistakes.

Pi 1.0 keeps the v3 JSONL format. `parentToolCallId` identifies live nested
tool calls; `nestedCalls` on a saved tool result contains a bounded summary of
names, arguments and status, not each nested result. These are tool calls,
not PiX graph branches or Durable conversations. PiX projects their summaries
and persisted image blocks into branch chat.

## Pi 1.0 SDK integration

PiX embeds `pi-coding-agent` and `pi-ai`; it does not use `pi-server`.
`pi-sdk.ts` builds the services every session starts from and explicitly
registers the official Codemode, MCP and tool-search extension factories
because SDK sessions do not load them automatically.
The built-in MCP extension uses PiX's agent profile, including on remote hosts.
Loading an extension and activating its tools are separate steps; see the
[user instructions](README.md#built-in-extensions) for Codemode activation.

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

Pi Durable remains an [isolated recovery probe](experimental/pi-durable/README.md),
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

## Pixie canvas control

Pixie loads a bundled `canvas` tool in its own Pi subprocess. The tool uses a
private inherited Node IPC channel; the execution host routes each call back
through the desktop window that sent the current Pixie message. Renderer replies
use `canvas.respond`, matched only against that window's pending request IDs.
Disconnects reject pending requests and are never automatically retried.

`inspect` returns the visible project/session, paginated nodes, draft, models,
run queues and layout. Other actions require its context identifier; switching
sessions invalidates that identifier. `compose`/`draft` prepare the same draft
shown to the human, while `submit`/`send` use the existing `promptAt` admission
path. Sending from an earlier node creates a conversation branch. Tool replies
report submission, not task completion.

Switching projects starts a fresh Pixie conversation, including when switching between hosts with the same path. An active turn settles before the switch. The SDK system prompt records the project path in its `<cwd>` section and the local or remote host in `<project_host>`. New Pixie conversations and their task follow-ups share the originating transcript under `~/.pix/agent/pixie/sessions/`. Older conversations can be resumed in place. Clearing history checks each transcript’s header and Pixie ownership entry. For older transcripts it uses recorded Pixie tools or task events. Files with ambiguous ownership and canvas branches are preserved.

Pixie mode's conversation sidebar lists saved conversations with the project each prompt recorded. The project in view's conversations come first, pinned ones on top. Conversations recorded for other projects, or for none, wait behind a disclosure and keep their canvas and memory tools unavailable until their project is selected. Each row counts the delegations its conversation dispatched and marks running ones and failed, interrupted or unconfirmed ones. A row's context menu renames the conversation, pins or archives it through the session library, shows its file in the file manager, copies its path, or deletes it. The worker names the conversation it holds; an idle file gets the rename appended. Deleting a conversation removes its file, its canvas choice and the delegations it still owes follow-ups for, and moves the worker to a fresh conversation when it held the deleted one. Graph agents it delegated to keep running. The sidebar's width follows the window until the user resizes it.

At session creation, Pixie captures the opening project's index paths in `<project_memory>` along with up to 4,000 characters of their Markdown bodies. The SDK records this prompt with the conversation. Resuming it restores the same snapshot; a new Pixie session captures a fresh index. On a task status or result question, Pixie opens the relevant archive page with the SDK's built-in `read` tool. Reading a main session JSONL also names the physical branch transcripts this conversation already read, so a recheck rereads them instead of repeating an earlier reply. Multi-branch overviews link to individual branch pages. The project host resolves archive navigation links to literal read paths when presenting the startup index to Pixie; pages read from disk keep their relative links. The index lookup runs on the project host, including SSH and WSL. `read` opens local files only, so a remote project's archive pages and session records cannot be opened from the desktop. A failed index lookup surfaces its error and can be retried. Explicitly restoring a conversation from another project preserves its recorded context and disables canvas and memory access until the owning project is selected and the conversation reopened. A project without an index gets a short availability notice. Tracked task outputs remain available through `canvas_read` with a task ID. A delegation that only needs a notification can specify `completion: "notify"` to deliver a report without a model call. Otherwise the originating conversation reads a bounded execution report and decides what to do next. Ready results from the same request can share a turn. The SDK records a receipt for each batch with its event IDs, model calls and reported tokens. An inactive conversation can finish while the user continues chatting in another project. Restarting Pixie restores the last selected conversation even if a background review updated an older transcript. Each headless Pixie conversation remembers its selected graph session across CLI connections. Long files are read in ranges with `offset` and `limit`.

The canvas tools also support selection and side columns,
retry, stopping a branch, follow-up/steering and queue editing, labels, deletion,
branch export, recovery, search/filtering, moving nodes/branches, pan/zoom,
centering, automatic layout and the minimap. These call the canvas/store actions
used by the UI and retain their runtime/read-only restrictions. Pixie does not
rewrite session files to manipulate the graph. Remote workspaces use the same
renderer actions and existing SSH/WSL dispatch; Pixie itself stays local.

Pixie reconciles delegations by request ID on the execution host. The request
receipt carries the execution state and, when recorded, the exact result leaf.
A restarted host can read the receipt and its transcript without opening the
session. Missing evidence or an unavailable host leaves the delegation
pending. The recorded request ID also prevents resubmitting the original work
during recovery. Older remote hosts continue to report their live run state.

## Provider balances

Settings → Usage separates session token/cost statistics and provider balances
into tabs, sharing the Agent settings page's tab style. The statistics tab
splits Pixie's own sessions (found through the coordinator workspace's session
directories, even when a shared custom sessionDir sweeps them into a project's
scan) from canvas execution usage; both rows always sum to the totals, and a
Pixie session never attributes to the project whose scan found it. Switching tabs retains
filters and unsaved balance-query edits; automatic balance polling pauses while
its tab is hidden. `usage.balances` follows the desktop's provider catalog and logins,
including while an SSH/WSL project is selected; it is not a remote project
route. Requests use the existing SDK auth resolution and global proxy support.

Automatic queries match the effective model endpoint's origin for DeepSeek,
Kimi/Moonshot, OpenRouter and SiliconFlow. Other providers can save a same-origin
HTTP(S) URL, dot-separated JSON field, currency and positive amount multiplier
under `app.usage.balanceQueries[providerId]`. For example, a relay reporting
500000 quota units per dollar can use `data.total_available`, `USD`, and
`0.000002`. Fields are traversed as data; expressions are not evaluated.
Saving patches only the selected provider; resetting sends that provider as
`null`, preserving other providers' queries and concurrent settings changes.
Subscription quota windows require their own provider adapters and are not
inferred from local costs.

Cards refresh independently, with a one-minute cache and visible-page polling.
Concurrent reads share one request. The last successful amount/time survives
temporary failures and restarts; failed authentication clears that reading.
Cache keys fingerprint endpoint, query and resolved auth, so changing accounts
or query configuration cannot reuse another account's balance. Credentials and
response bodies never enter the cache or renderer. Requests reject redirects,
share an eight-second deadline across auth checks, auth resolution and fetching,
and bound response reads to 64 KiB.

Run `npm run test:gui:usage` for the isolated Electron/local-server check.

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

**Event routing.** Only the session in view drives `current` snapshots and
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

**Guards.** Deleting a session with work in flight is refused until it is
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

**Remote pool.** Each remote workspace's host connection lives in a pool keyed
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

**Lingering hosts and model autonomy.** Hosts start detached from their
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
classifier calls return one result rather than chat stream events. The Pi 1.5
integration uses remote protocol 17 and host version 0.0.31; host installers
check both values so older hosts are updated before use.

**Shutdown.** Quitting flushes pending background history writes, aborts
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

## Built-in skills

Skills that ship with PiX live in `skills/<name>/SKILL.md` at the repo root,
one folder per skill with auxiliary files beside `SKILL.md`. They are plain
markdown — no npm install, the same tree ships everywhere.

- **Distribution.** electron-builder copies the tree to `<resources>/skills`
  outside the asar; the SSH/WSL installer uploads it beside the server bundle
  (`~/.pix/server/current/skills`); dev runs read the repo directory directly.
  `src/core/agent/builtin-skills.ts` resolves all three layouts from the module
  location, and `checkPackagedSkills` (afterPack hook) fails a package whose
  tree went missing.
- **Discovery and precedence.** The tree is injected through
  `resourceLoaderOptions.additionalSkillPaths`, which pi ranks below every
  user-discovered skill: a same-named user or project skill always wins. The
  bundled row is then absent from the list, and the winning row carries a
  "shadows built-in" badge (fed by pi's collision diagnostics) so the list
  explains itself.
- **Read-only by design.** Bundled files are never written — install dirs are
  replaced on upgrade and may not be writable at all. The settings page shows
  them under their own "built-in" category with a lock badge and a read-only
  viewer. `getSkill` reads anything the loader lists; every write path stays
  behind the editable-roots assertion in `skill-files.ts`.
- **Manual-only toggle.** The per-skill "manual only" switch records a runtime
  override in `~/.pix/skill-overrides.json` — per machine, so a remote host
  keeps its own — which the `skillsOverride` hook applies at load time. The
  preference survives upgrades without touching the bundled files.
- **Adding one.** Drop a folder with a spec-valid `SKILL.md` into `skills/`.
  `test/builtin-skills.test.ts` validates every entry, and the packaged smoke
  test exercises list/view/toggle against a real build. Note that a host only
  refreshes its bundled skills when `PIX_HOST_VERSION` changes.

## Conversation summary archive

Conversation summaries are a PiX-registered inline Pi SDK extension, alongside
file-changes and git-branch. No package installation or removal is required.
**Settings → Sessions → Conversation tree summaries** controls the extension,
using the execution host's global `conversationArchive.enabled` setting (default
`true`). The switch applies to all open canvas sessions on that host immediately,
without reloading or interrupting agents. Disabling cancels queued/active summary
work and also disables manual refresh; existing files remain. Reenabling schedules
a fresh check and reuses cached summaries. Global settings reset restores enabled.

The inline extension sends change/cancel notifications to a separate Node process,
one per agent profile. IPC contains session/project/profile paths, active source
file names, and system proxy lookups; it contains no transcript snapshots or
model-execution callbacks.
The service reads persisted JSONL and graph sidecars in read-only mode, builds the
tree, initializes its own Pi SDK model services, reads credentials/configuration
from its own agent profile and calls native compact directly. Selection, projection,
serialization, hashing, rendering, cache reads and all archive writes run there.
PiX's main thread does not prepare data or execute the summary model.

The service can run without PiX: after `npm run build:server`, execute
`node server/dist/core/archive/conversation-archive-process.js --once '<JSON request>'`,
where the request contains absolute `projectPath`, `sessionPath` and `agentDir`.
The selected model must be available in that profile; in-memory host-only providers
and desktop broker callbacks are not used. Networking uses profile `httpProxy`
and proxy environment variables. Remote hosts therefore need their own model
configuration and credentials, just as any independently running Pi SDK service.
The graph toolbar's **Refresh conversation summaries** action also requests an
immediate refresh (or joins one already running). Generation captures the full
session graph, including branch files, and summarizes ready intervals while other
turns may still be running. It writes
to `<project>/.pix/memory/<project-key>/<session-key>/`. On first use, an existing
`.pix/summaries` directory is renamed to `.pix/memory` if the latter does not exist,
preserving cached contents and relative links. If both exist, the legacy directory
is left untouched. Roots, actual fork points
and the first node of each outgoing branch have directories, nested beneath the
previous key node. A newly created fork backfills the first node of the existing
path as well as the new path, making both branches visible. Linear
intermediate turns between these boundaries live in the endpoint
`meta.json` (`nodes` and `segmentNodeIds`). Nodes beyond the last boundary are
recorded in session `meta.json` as `unsummarizedNodes`, with their original parents
and source entry IDs, and in the nearest key node’s `meta.json` for local browsing.
A branch start summarizes its own turn, without replaying its parent’s context.
Its directory remains stable as ordinary turns are appended. After the last stable
boundary, each branch also summarizes its linear tail through the most recent
settled reply or persisted turn footer. A later reply replaces this tail interval.
A fork can reuse it when its selected messages and parent boundary still match.
A running turn or an unanswered follow-up appears in uncovered navigation.
The latest settled tail remains available while that follow-up is running.

The application owns directory names, `meta.json`, Markdown titles and relative
navigation links. Project directory encoding is unchanged. Explicit session names
are preserved; unnamed sessions use the root task title instead of a timestamp
filename. Node directories combine a readable task title with the original node
identity, so same-titled siblings remain distinct. Names are sanitized and bounded;
sanitized or case-insensitive node-name collisions receive a numeric suffix.
deep trees fall back to identifier-only node paths within the platform path budget.
Path checks include each directory component's byte limit, using the existing
short-name fallback when a readable component cannot fit.
Renaming adopts the existing archive by identity and reuses unchanged summaries.

Project `index.md` lists sessions by capture time. Each linked topic has a bounded
outcome excerpt, including the commit or version when the model identifies one.
A valid source node citation links to its archived interval. Partial coverage
appears beside the result with the latest uncovered turn title. The session page
opens with generated YAML front matter. Its `source_jsonl` map gives absolute
paths for `main` and each persisted `branch:<id>`. Interval pages list sources
for that interval and its child cards. The project index lists the main JSONL
files of the indexed sessions. The overview request receives the complete
`summaryTree`, including settled tails and interval timestamps. Session `index.md`
opens with the session finding, coverage and any uncovered turns, followed by
one linked line per interval in the original branch hierarchy. Historical tasks
and constraints stay on the corresponding interval page. For a folded root,
`root.md` holds the initial interval beside the session index.

Interval pages present their evidence once. A short text-only reply to a question
fully represented by the title can be quoted directly with its source and entry ID.
Longer exchanges retain the model summary with empty template sections omitted.
The complete model output remains in metadata. A branch summary link opens the
archived interval, whose YAML names the physical JSONL sources.

Interval summaries retain their branch hierarchy. Pi compact
compresses the tree into a session overview, faithfully summarizing the
existing information without additional inference. Complete original interval text remains in interval metadata and nested
`summaryTree` metadata. The session's `summary` is the compact routing tree
(`summaryFormat: routing-tree`). Existing cached summaries can be reformatted and
renamed without regenerating unchanged interval summaries. The session `overview`
stores its text, semantic input hash, prompt version, model and generation time.
An unchanged tree reuses this overview; a changed tree or missing overview
generates it before publication. Capture timestamps and model provenance alone
do not invalidate it. Pending-only trees do not request an overview. Failure or
cancellation preserves the previously published archive. Source entry IDs, ancestry, hashes, model provenance,
generation time, pending nodes and coverage remain in metadata. Generated/reused
counts refer only to interval model summaries; execution token and model-time
metrics include the session overview request.

The application selects each key-node interval (previous boundary exclusive,
current boundary inclusive) and its branch-local context edits. Pi's entry projector
applies those edits and converts the selected entries to native messages. Interval
summaries serialize each visible message with the SDK's `convertToLlm()` and
`serializeConversation()`. PiX prefixes its serialized text with the physical
`entry_id` and source alias, then sends the labeled transcript through native
`compact()`. The summary prompt asks for source and entry ID citations on key
findings. To inspect a citation, open the JSONL identified by the YAML alias
and look for its file-local `id` field. Inherited messages keep their original
source. When a context edit replaces visible text, its entry supplies the citation.
The session overview still summarizes the interval tree and cites its nodes.
Generating summaries leaves the live session and original JSONL files untouched.

Pi's own preprocessing rules apply: thinking and non-text media are omitted,
context-excluded bash executions are excluded, and tool result text is truncated
at 2,000 characters per result in SDK 1.5.0. File read/write lists are collected and
appended by Pi compact. Raw entries remain intact in the original session files;
archive source IDs identify selected messages, not a guarantee that every byte
was sent to the model. When a settled interval grows, its verified prefix summary and new messages feed the next update. Changed prefixes require a fresh summary. Oversized intervals and overview inputs are processed in bounded pages, carrying the preceding summary into the next request. A provider error preserves the installed archive. The compact result is used only as archive text, never appended
as a compaction checkpoint or applied to the live session. SDK version is included
in the summarizer cache identity so upgrades invalidate old summaries.

Unchanged intervals reuse summaries even when their directories move. Changes to
source messages or interval boundaries regenerate the affected summaries.
Regeneration replaces the session directory only
after all summaries succeed, removing stale directories for deleted nodes. A
failed or cancelled model request leaves the previously installed archive intact.

Opening a nonempty session, completed replies and finished metadata edits schedule
a check on the next event-loop turn, after persistence. There is no timed debounce
or whole-session idle gate. Streaming tokens and in-progress turn writes do not
trigger their own summaries. Intervals containing unfinished turn entries are
marked `pending` in their metadata and index instead of being sent to the model;
other ready intervals update immediately. Session summaries include the pending
state alongside available interval summaries. A session with no ready intervals
only writes pending metadata and navigation, without a model request. Changes
during generation schedule a subsequent check against a fresh snapshot, while
unchanged interval and session summaries reuse their caches. Background failures
emit an error notice and wait for another change or manual refresh before retrying.
Cancel clears the pending check and cancels active generation; future changes
schedule new checks. Closing the session or disabling the extension cancels
pending and running work without awaiting the provider. Cancellation releases
archive generation even if a provider ignores abort; late results cannot publish.
Summary work does not contribute to `GraphRuntime.busy`, block agent admission,
or hold the graph's admission queue while awaiting the model. CPU and filesystem
work run in the service process, with awaitable writes so its IPC remains responsive
to cancellation. Summary files use atomic replacement without per-file `fsync`:
they are derived data that can be regenerated, so they do not need the source
session's durability policy. The machine's disk bandwidth and provider quota are
still shared.
The service reads explicit proxy settings itself. When a desktop is connected,
system proxy/PAC decisions use the host's existing resolver; only the destination
URL and proxy route cross IPC. Credentials, HTTP bodies, response streams and
model execution remain in the summary process. Standalone services without a
desktop use configured/environment proxies or a direct connection.
Different sessions may generate concurrently; the service queues requests per
session so a reopened session waits for its cancelled predecessor's file cleanup.
Filesystem locks protect each session's staging/backup files and each project's
publication/index step across independent processes. Model requests for different
sessions remain concurrent. Waiting for a filesystem lock is cancellable and stays
inside the summary process. A force-killed process's lock becomes recoverable after
about 10 seconds without a heartbeat; this can delay summary recovery, never agent turns. A service
disconnect or crash settles the affected requests; a later change or manual
refresh starts a fresh process. Per-session staging/backup directories allow that
process to discard an interrupted generation and restore the previous tree if
publication stopped between renames. Cleanup failures always release the in-memory
session guard, so fixing the filesystem permits another refresh.
Manual refresh is available while agents run; unfinished intervals remain pending.
An immediate refresh after opening waits for the summary extension to initialize.
Publication rolls back the session directory and duplicate moves if the project
index cannot be written, preserving the previously published links after a rename.
Recovery from interrupted publication repairs the project index before requesting
any new summaries, so model unavailability cannot leave navigation pointing at a
directory that was moved during the interrupted publication.
Each summary model request (including retries and the session overview) appends a
`type: "usage"` record to `<project>/.pix/usage/summary-usage.jsonl` before its
result is validated or published. Records contain a unique ID, timestamp, source
session/node, provider/model, request status, and the SDK's token/cache/cost usage.
Missing provider usage is marked `unavailable`, not estimated as zero. Cache reuse
does not append usage. The independent, locked and flushed ledger survives archive
replacement or deletion; an interrupted final line is ignored when reading.
Settings → Usage includes reported summary usage under its source session and
project, using the same cost calculation and unbilled-provider settings as ordinary
session usage. Deleted session files retain their summary usage through the ledger.
The ledger stays with its project when the project directory moves or is renamed;
the recorded project path remains historical provenance. When projects share a
session directory, each ledger's summary usage remains attributed to its own project.
Usage matches both the canonical session path and session ID, so path aliases
merge while replacing a file with a different session preserves separate history.
Usage shows canvas, Pixie and Memory as equally accessible rows: click a row to
filter or its arrow to expand token details. Memory remains included in its
owning agent, so the three rows are not added together. Daily trends switch between cost and tokens.
Preset or inclusive custom date ranges, project, session and usage type (all,
canvas, Pixie or Memory) combine as filters before aggregation. Canvas and Pixie
include their own summaries; Memory selects that subset without adding charges.
Project, session, model and Memory tabs all follow the same filters. Clicking a
project opens its sessions; clicking a session selects it while retaining the
usage type and period. Session choices and totals are not limited to the latest
200 records. Pixie's shared sessions have no reliable project attribution and
appear under "Unassigned project", which also keeps project sums equal to totals.
The Memory tab shows its subtotal and the latest 200 matching request records.
Search and status filters apply to those loaded records, with ten per page;
expanding a record reveals exact token counts, its source path and timestamp.
This subtotal is already included in the
agent and overall totals. Requests without reported usage remain visible with
unavailable token/cost fields, without contributing guessed amounts to totals.
Groups containing only unreported requests display “—” in totals, daily trends
and detail tables; genuinely reported zero usage remains zero. Partially reported
groups show the known subtotal with the count of unavailable requests. Clearing
filters also resets the session search, Memory record search and request status.
Worker shutdown briefly drains aborted requests and waits for usage writes already
underway; a forced kill or a provider that
never returns usage cannot supply a reliable token count. Earlier summaries have
no historical usage to backfill.
Switching sessions clears the summary dialog and ignores replies from its previous
session, while that session's background work keeps its own lifecycle.
Remote projects write on their host and display the resulting path; opening with
a local Markdown application is offered only for local projects. Very deep trees
that exceed filesystem path limits are rejected before generation.

## Session fixture provenance

`scripts/install-fixtures.mjs` looks for the two uploaded session UUIDs. When an
uploaded JSONL is visible, it copies that complete session and only rebinds the
header `cwd` to the validation workspace. When attachment bytes are unavailable,
it creates a documented Pi v3 fallback session with the same ID and a branched
entry tree. `artifacts/session-manifest.json` records the actual source, SHA-256,
size, and entry count used by the verification run.

## Running multiple development worktrees

Use a separate terminal in each worktree. Give each process its own PiX profile
and Electron user-data directory to keep settings, sessions and browser storage
independent. The Vite renderer selects another port if its default is occupied.

```powershell
$env:PIX_HOME = Join-Path $PWD 'artifacts/dev-profile'
$env:PI_CODING_AGENT_DIR = Join-Path $env:PIX_HOME '.pix/agent'
$env:PIX_PROJECT = $PWD.Path
npm run dev -- -- --user-data-dir="$env:PIX_HOME/electron"
```

A new profile needs its own model credentials/configuration. Install dependencies
with `npm ci` in a fresh worktree; run `npm run fixtures` before the full test suite.
