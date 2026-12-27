# Conversation index and manual summaries

PiX automatically indexes persisted Canvas sessions without calling a model.
The graph toolbar's **Refresh conversation summaries** requests model summaries
for missing or changed content. [Pixie's private project notes](pixie.md#project-memory-and-follow-ups)
are separate from this archive.

**Settings → Sessions → Conversation index and manual summaries** controls the
built-in extension through the execution host's global `conversationArchive.enabled`
setting (default `true`). Disabling the extension cancels queued and running
archive work, keeps existing files and leaves agents running. Reenabling schedules
an index update for open sessions.

The inline extension sends change/cancel notifications to a separate Node process,
one per agent profile. IPC contains session/project/profile paths, active source
file names, the requested mode and system proxy lookups. It contains no transcript snapshots or
model-execution callbacks.
The service reads persisted JSONL and graph sidecars in read-only mode, builds the
tree and writes navigation pages. Only explicit summaries with cache misses
initialize Pi SDK model services, read the profile's model credentials and call
native compact. Selection, projection,
serialization, hashing, rendering, cache reads and all archive writes run there.
PiX's main thread does not prepare data or execute the summary model.

The service can run without PiX: after `npm run build:server`, execute
`node server/dist/core/archive/conversation-archive-process.js --once '<JSON request>'`,
where the request contains absolute `projectPath`, `sessionPath` and `agentDir`.
Use `"mode": "index"` for model-free navigation. The standalone default is
`"mode": "summary"`, which uses a model from that profile when needed. Networking uses profile `httpProxy`
and proxy environment variables. Remote hosts therefore need their own model
configuration and credentials, just as any independently running Pi SDK service.
Repeated clicks join the same summary request. A manual refresh during indexing
waits for publication and then reads the latest persisted sources.

### Archive layout

Indexing and manual summaries follow branch ancestry through extension state
such as `codemode-store`. Plain state entries contribute no transcript text.
Pi projects context messages and edits as usual. Missing parents and changed
inherited entries still stop publication. Standalone session export continues
to require compatible adapters for extension state.

Generation captures the full session graph, including branch files, and writes to
`<project>/.pix/memory/<project-key>/<session-key>/`. On first use, an existing
`.pix/summaries` directory is renamed to `.pix/memory` if the latter does not
exist, preserving cached contents and relative links. If both exist, the legacy
directory is left untouched. Each session contains these files.

| File                     | Contents                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `index.md`               | The session finding, coverage, uncovered turns and a link to each exploration path. |
| `paths/<title>--<id>.md` | Newest-first turns with Canvas `node_id` and links to shared history at forks.      |
| `nodes/<title>--<id>.md` | One interval's evidence, sources, parent, children and link back to the session.    |
| `meta.json`              | The summary tree, source identities, interval cache and relative page names.        |

Every path that visits the same interval links to the same node page. A long
history adds rows to a page without adding levels to the directory hierarchy.
PiX bounds filenames in bytes and reserves space for temporary files during
publication. A short identifier distinguishes same-titled nodes. If the project
root leaves too little room even for short names, move the project to a shorter
path and refresh the summaries.

### Navigation pages

Project `index.md` lists sessions by capture time. Automatic indexing includes
turn counts. When a verified cached overview exists, its outcome and valid
citation appear on the session card. Indexed node pages identify physical user
and reply messages by `source_jsonl` alias and `entry_id`.
Partial coverage includes the latest uncovered turn. Open a session to compare
exploration paths. Follow a path to trace its history, newest first. At a fork,
open a different child to explore that direction. Open a node for its evidence
or use its parent and child links to move through the graph.

Each path row carries the full Canvas `node_id` for that turn. Consecutive turns
can share an interval link and still have distinct IDs. The `node_id` in the YAML
header identifies the endpoint of the path or interval. To continue an earlier
turn, pass its row ID as `nodeId` with the page's `canvasId`. Read `session_id` only
on older pages, as the value of `canvasId`. An interval marked `indexed` has
navigation and no model summary. A `pending` interval still has unfinished work.
A `ready` interval has a model summary. Verify the settled turn before resuming it.

Roots, forks and the first turn of each
outgoing branch each have a node page. Manual generation summarizes the first turn of a branch
without replaying its parent's context. When a new fork appears, PiX backfills
the original branch start too. Each linear tail ends at its latest settled
reply or persisted turn footer. A later reply replaces that endpoint. Intermediate
turns stay in the interval's `nodes` and `segmentNodeIds`. Running and unanswered
turns that fall outside settled intervals appear under uncovered turns.

The project index lists main JSONL files in its YAML header. When the project
has more than four archived sessions, the same header starts with a
`session_guide` for line-based reading. It contains the three most recent
findings and a directory of title pages with up to 12 entries each.
Each entry gives the line range of its full Markdown record. Publishing the
project index updates these ranges together with the records. Older indexes
keep working and gain the guide on their next publication. The session page
maps `main` and each persisted `branch:<id>` to their physical JSONL paths.
PiX hides the generated YAML header in Memory previews. Editing the file shows the full header.
For a short text-only answer to a question already in the title, the
page can quote the answer with its entry ID. Longer exchanges keep the model
summary with empty template sections removed.

### Interval summaries and the session overview

During manual generation the model receives the complete `summaryTree`, including settled tails and
interval timestamps. Session metadata keeps the nested tree and a flat
`intervals` array. Each interval includes `nodePath`. Leaves also include
`pathPage`. Both are relative to the session directory. The `summary` field
stores the rendered path index with `summaryFormat` set to `path-index`.
Refreshing the archive adds row IDs to older path pages. Rendering the index
and history pages makes no model requests.

The session `overview`
stores its text, semantic input hash, prompt version, model and generation time.
An unchanged tree reuses this overview. Indexing drops stale overviews.
Manual generation fills missing overviews before publication. Capture timestamps and model provenance alone
do not invalidate it. Pending-only trees do not request an overview. Failure or
cancellation preserves the previously published archive. Source entry IDs, ancestry, hashes, model provenance,
generation time, pending nodes and coverage remain in metadata. Generated/reused
counts refer only to interval model summaries; execution token and model-time
metrics include the session overview request.

### Model input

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
at 2,000 characters per result. File read/write lists are collected and
appended by Pi compact. Raw entries remain intact in the original session files;
archive source IDs identify selected messages, not a guarantee that every byte
was sent to the model. When a settled interval grows, its verified prefix summary and new messages feed the next update. Changed prefixes require a fresh summary. Oversized intervals and overview inputs are processed in bounded pages, carrying the preceding summary into the next request. A provider error preserves the installed archive. The compact result is used only as archive text, never appended
as a compaction checkpoint or applied to the live session. SDK version is included
in the summarizer cache identity so upgrades invalidate old summaries.

### Reuse and regeneration

On refresh, PiX reads older nested archives, including sessions whose root
interval lives in session metadata. It reuses unchanged interval summaries
and the overview, then replaces the old layout on successful publication.
If the old archive used the short project key, PiX keeps that key.
Renaming the session or its pages preserves the interval cache. Changes to
source messages or interval boundaries invalidate affected summaries. Indexing
can keep a verified earlier summary when new turns extend its interval.
Successful publication replaces the session directory and removes stale pages.
A
failed or cancelled model request leaves the previously installed archive intact.

### Scheduling, cancellation and recovery

Opening a nonempty session, completed replies and finished metadata edits schedule
a check on the next event-loop turn, after persistence. There is no timed debounce
or whole-session idle gate. Streaming tokens and in-progress turn writes do not
trigger indexing. A change during a refresh schedules another index pass.
Only manual generation summarizes settled intervals. Unfinished intervals
stay pending. Background failures
emit an error notice and wait for another change or manual refresh before retrying.
Cancel clears the pending check and cancels active generation. Future changes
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

### Usage ledger

Automatic indexing produces no summary usage records. Pixie's own decisions
and note-writing tool calls count toward its conversation usage.

Each summary model request (including retries and the session overview) appends
a `type: "usage"` record to `<project>/.pix/usage/summary-usage.jsonl` before
its result is validated or published. Records contain a unique ID, timestamp,
source session/node, provider/model, request status, and the SDK's
token/cache/cost usage. Missing provider usage is marked `unavailable`, not
estimated as zero. Cache reuse does not append usage. The independent, locked
and flushed ledger survives archive replacement or deletion; an interrupted
final line is ignored when reading. Settings → Usage includes reported summary
usage under its source session and project, using the same cost calculation and
unbilled-provider settings as ordinary session usage. Deleted session files
retain their summary usage through the ledger. The ledger stays with its project
when the project directory moves or is renamed; the recorded project path
remains historical provenance. When projects share a session directory, each
ledger's summary usage remains attributed to its own project. Usage matches both
the canonical session path and session ID, so path aliases merge while replacing
a file with a different session preserves separate history. Usage shows canvas,
Pixie and Memory as equally accessible rows: click a row to filter or its arrow
to expand token details. Memory remains included in its owning agent, so the
three rows are not added together. Daily trends switch between cost and tokens.
Preset or inclusive custom date ranges, project, session and usage type (all,
canvas, Pixie or Memory) combine as filters before aggregation. Canvas and Pixie
include their own summaries; Memory selects that subset without adding charges.
Project, session, model and Memory tabs all follow the same filters. Clicking a
project opens its sessions; clicking a session selects it while retaining the
usage type and period. Session choices and totals are not limited to the latest
200 records. Pixie's shared sessions have no reliable project attribution and
appear under "Unassigned project", which also keeps project sums equal to
totals. The Memory tab shows its subtotal and the latest 200 matching request
records. Search and status filters apply to those loaded records, with ten per
page; expanding a record reveals exact token counts, its source path and
timestamp. This subtotal is already included in the agent and overall totals.
Requests without reported usage remain visible with unavailable token/cost
fields, without contributing guessed amounts to totals. Groups containing only
unreported requests display “—” in totals, daily trends and detail tables;
genuinely reported zero usage remains zero. Partially reported groups show the
known subtotal with the count of unavailable requests. Clearing filters also
resets the session search, Memory record search and request status. Worker
shutdown briefly drains aborted requests and waits for usage writes already
underway; a forced kill or a provider that never returns usage cannot supply a
reliable token count. Earlier summaries have no historical usage to backfill.
Switching sessions clears the summary dialog and ignores replies from its
previous session, while that session's background work keeps its own lifecycle.
Remote projects write on their host and display the resulting path; opening with
a local Markdown application is offered only for local projects.
