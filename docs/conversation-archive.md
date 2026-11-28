# Conversation summary archive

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
immediate refresh (or joins one already running).

### Archive layout

Generation captures the full session graph, including branch files, and
summarizes ready intervals while other turns may still be running. It writes to
`<project>/.pix/memory/<project-key>/<session-key>/`. On first use, an existing
`.pix/summaries` directory is renamed to `.pix/memory` if the latter does not
exist, preserving cached contents and relative links. If both exist, the legacy
directory is left untouched. Roots, actual fork points and the first node of
each outgoing branch have directories, nested beneath the previous key node. A
newly created fork backfills the first node of the existing path as well as the
new path, making both branches visible. Linear intermediate turns between these
boundaries live in the endpoint `meta.json` (`nodes` and `segmentNodeIds`).
Nodes beyond the last boundary are recorded in session `meta.json` as
`unsummarizedNodes`, with their original parents and source entry IDs, and in
the nearest key node’s `meta.json` for local browsing. A branch start summarizes
its own turn, without replaying its parent’s context. Its directory remains
stable as ordinary turns are appended. After the last stable boundary, each
branch also summarizes its linear tail through the most recent settled reply or
persisted turn footer. A later reply replaces this tail interval. A fork can
reuse it when its selected messages and parent boundary still match. A running
turn or an unanswered follow-up appears in uncovered navigation. The latest
settled tail remains available while that follow-up is running.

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

### Navigation pages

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

### Interval summaries and the session overview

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

Unchanged intervals reuse summaries even when their directories move. Changes to
source messages or interval boundaries regenerate the affected summaries.
Regeneration replaces the session directory only
after all summaries succeed, removing stale directories for deleted nodes. A
failed or cancelled model request leaves the previously installed archive intact.

### Scheduling, cancellation and recovery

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

### Usage ledger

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
a local Markdown application is offered only for local projects. Very deep trees
that exceed filesystem path limits are rejected before generation.
