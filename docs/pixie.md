# Pixie canvas control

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

### Conversations

Switching projects starts a fresh Pixie conversation, including when switching between hosts with the same path. An active turn settles before the switch. The SDK system prompt records the project path in its `<cwd>` section and the local or remote host in `<project_host>`. New Pixie conversations and their task follow-ups share the originating transcript under `~/.pix/agent/pixie/sessions/`. Older conversations can be resumed in place. Clearing history checks each transcript’s header and Pixie ownership entry. For older transcripts it uses recorded Pixie tools or task events. Files with ambiguous ownership and canvas branches are preserved.

Pixie mode's conversation sidebar lists saved conversations with the project each prompt recorded. The project in view's conversations come first, pinned ones on top. Conversations recorded for other projects, or for none, wait behind a disclosure and keep their canvas and memory tools unavailable until their project is selected. Each row counts the delegations its conversation dispatched and marks running ones and failed, interrupted or unconfirmed ones. A row's context menu renames the conversation, pins or archives it through the session library, shows its file in the file manager, copies its path, or deletes it. The worker names the conversation it holds; an idle file gets the rename appended. Deleting a conversation removes its file, its canvas choice and the delegations it still owes follow-ups for, and moves the worker to a fresh conversation when it held the deleted one. Graph agents it delegated to keep running. The sidebar's width follows the window until the user resizes it.

### Project memory and follow-ups

At session creation, Pixie captures the opening project's index paths in `<project_memory>` along with up to 4,000 characters of their Markdown bodies. The SDK records this prompt with the conversation. Resuming it restores the same snapshot; a new Pixie session captures a fresh index.

On a task status or result question, Pixie opens the relevant archive page with
the SDK's built-in `read` tool. Reading a main session JSONL also names the
physical branch transcripts this conversation already read, so a recheck rereads
them instead of repeating an earlier reply. Multi-branch overviews link to
individual branch pages. The project host resolves archive navigation links to
literal read paths when presenting the startup index to Pixie; pages read from
disk keep their relative links. The index lookup runs on the project host,
including SSH and WSL. `read` opens local files only, so a remote project's
archive pages and session records cannot be opened from the desktop. A failed
index lookup surfaces its error and can be retried.

Explicitly restoring a conversation from another project preserves its recorded
context and disables canvas and memory access until the owning project is
selected and the conversation reopened. A project without an index gets a short
availability notice. Tracked task outputs remain available through `canvas_read`
with a task ID.

A delegation that only needs a notification can specify `completion: "notify"`
to deliver a report without a model call. For work that Pixie will assess, it
sends an independent verification task with `canvas_delegate`, the completed
task's `taskId`, and `branch: true`. The verifier checks the original acceptance
criteria using source evidence or test results in a new branch of the same
Canvas session. Its report returns to the originating Pixie conversation, where
Pixie reports the verified results and any outstanding checks. Ready results
from the same request can share a turn. The SDK records a receipt for each
batch with its event IDs, model calls and reported tokens.

An inactive conversation can finish while the user continues chatting in another
project. Restarting Pixie restores the last selected conversation even if a
background review updated an older transcript. Each headless Pixie conversation
remembers its selected graph session across CLI connections. Long files are read
in ranges with `offset` and `limit`.

### Canvas tools

The canvas tools also support selection and side columns,
retry, stopping a branch, follow-up/steering and queue editing, labels, deletion,
branch export, recovery, search/filtering, moving nodes/branches, pan/zoom,
centering, automatic layout and the minimap. These call the canvas/store actions
used by the UI and retain their runtime/read-only restrictions. Pixie does not
rewrite session files to manipulate the graph. Remote workspaces use the same
renderer actions and existing SSH/WSL dispatch; Pixie itself stays local.

### Delegation recovery

Pixie reconciles delegations by request ID on the execution host. The request
receipt carries the execution state and, when recorded, the exact result leaf.
A restarted host can read the receipt and its transcript without opening the
session. Missing evidence or an unavailable host leaves the delegation
pending. The recorded request ID also prevents resubmitting the original work
during recovery. Older remote hosts continue to report their live run state.
