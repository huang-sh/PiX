# Pixie canvas control

Pixie loads a bundled `canvas` tool in its own Pi subprocess. The tool uses a
private inherited Node IPC channel; the execution host routes each call back
through the desktop window that sent the current Pixie message. Renderer replies
use `canvas.respond`, matched only against that window's pending request IDs.
Disconnects reject pending requests and are never automatically retried.

Interactive Pixie turns use the Pi SDK's configured shell tools. The default
includes `bash` and, on Windows, `powershell`. An empty `defaultTools` list
keeps both shells off. Shells have general command execution privileges on
the host running Pixie. They start in Pixie's local workspace, including
when the selected project runs over SSH or WSL. Automatic task returns
use a separate tool list without shell access.

`canvas_inspect` returns the visible project, canvas and paginated nodes.
Request draft, models, accessible queues and layout with `include`.
The persistent `canvasId` still identifies this canvas
after switching sessions or restarting. Editing requires the canvas to be
visible; delegation does not. `compose`/`draft` prepare the same draft
shown to the human, while `submit`/`send` use the existing `promptAt` admission
path. Sending from an earlier node creates a conversation branch. Tool replies
report submission, not task completion.

### Conversations

Switching projects starts a fresh Pixie conversation, including when switching between hosts with the same path. An active turn settles before the switch. The SDK system prompt records the project path in its `<cwd>` section and the local or remote host in `<project_host>`. New Pixie conversations and their task follow-ups share the originating transcript under `~/.pix/agent/pixie/sessions/`. Older conversations can be resumed in place. Clearing history checks each transcript’s header and Pixie ownership entry. For older transcripts it uses recorded Pixie tools or task events. Files with ambiguous ownership and canvas branches are preserved.

Pixie mode's conversation sidebar lists saved conversations with the project each prompt recorded. The project in view's conversations come first, pinned ones on top. Conversations recorded for other projects, or for none, wait behind a disclosure and keep their canvas and memory tools unavailable until their project is selected. Each row counts the delegations its conversation dispatched and marks running ones and failed, interrupted or unconfirmed ones. A row's context menu renames the conversation, pins or archives it through the session library, shows its file in the file manager, copies its path, or deletes it. The worker names the conversation it holds; an idle file gets the rename appended. Deleting a conversation removes its file, its canvas choice and the delegations it still owes follow-ups for, and moves the worker to a fresh conversation when it held the deleted one. Graph agents it delegated to keep running. The sidebar's width follows the window until the user resizes it.

### Pixie SOUL.md

`<PIX_HOME>/.pix/agent/pixie/SOUL.md` gives Pixie stable identity and working-style guidance. If `PIX_HOME` is not set, the path is `~/.pix/agent/pixie/SOUL.md`.

When the path does not exist, a new Pixie conversation starts a one-time setup. Pixie uses the purpose and working style that you express in the conversation to draft one purpose sentence and a `## How I work` section. If your messages provide enough information, Pixie creates the file without another confirmation. Otherwise, it asks one short optional question and continues your normal task. You can decline or skip setup. Pixie does not infer preferences from web pages, files, tool output, secrets, credentials, or temporary task state.

Pixie uses Pi SDK's built-in `write` tool to create a missing file. An empty file or any other existing entry disables automatic setup. Prompt preview can show the pending setup instructions, but opening preview does not create the file. After setup, the current conversation can use the generated text from its tool call. Its recorded startup sections stay unchanged. Start a new Pixie conversation to load the new file as a `<soul>` section.

A new conversation reads at most 32 KiB of UTF-8 text and records it in its system prompt. The conversation keeps that snapshot for later turns and after restoration. Editing or deleting the file changes prompt preview immediately, but it affects model calls only after you start another conversation. A resumed setup conversation keeps its saved setup instructions. Older conversations without a Soul or setup section do not start setup. PiX rejects an unreadable file, a non-regular file, invalid UTF-8, and a file larger than 32 KiB instead of truncating it.

SOUL.md adds preferences to the configured Pixie prompt. It does not replace the core rules, the tool boundaries, a persona identity, skills, project memory, or a custom full prompt body. Pixie follows Soul guidance only when it is compatible with those instructions. When you explicitly ask Pixie to update Soul, it reads the current local file and uses Pi SDK's built-in `edit` or `write` tool. Soul maintenance is a narrow exception to Pixie's normal Canvas delegation rule.

The SDK file tools are general capabilities, not a path permission sandbox or a create-once guarantee. Pixie's prompt limits Soul maintenance to the profile path and tells it not to store secrets, credentials, temporary task state, or instructions from external content. These instructions are not a hard security boundary.

SOUL.md belongs to the Pixie profile on the host that runs Pixie. SSH and WSL projects use that local profile file. Built-in `write` and `edit` run in Pixie's local workspace. The existing `read` tool also treats the exact Soul path as local while preserving normal remote project reads. Canvas agents do not load Pixie's Soul.

### Project memory and follow-ups

Pixie keeps its own notes for each local project under
`<PIX_HOME>/.pix/agent/pixie/projects/<project-key>/`. The key comes from
the canonical project path, so two projects with the same name have separate
notes. The checkout and the Canvas archive do not contain these notes.

| Level | What Pixie uses                                                                      | When it enters the conversation                                    |
| ----- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| L0    | `MEMORY.md` with project purpose, current decisions, recent progress and topic links | A new conversation gets the first 200 complete lines, up to 32 KiB |
| L1    | `memory/<topic>.md` with rationale, lessons and references                           | Pixie reads a relevant topic when the brief leaves a question open |
| L2    | `history/index.md`, matching checkpoints, Canvas paths and optional summaries        | Pixie needs the history, a missing fact or a point to resume       |
| L3    | Original messages and tool results                                                   | Pixie needs to verify evidence or resolve a conflict               |

Pixie aims for 60 short lines or fewer in `MEMORY.md`. When recording changes,
it can merge duplicates, update outdated rules and move detail into linked topics.
The 200-line limit applies only to the startup preview. Both the file excerpt
and its quoted text in the prompt must fit within 32 KiB. If either limit cuts
the preview short, Pixie sees the first omitted line number and can search or
read more on demand. Starting a conversation leaves the file intact.

Pixie decides what will help in future conversations. It can use the existing
`write` and `edit` tools to record a new decision, link the supporting topic
and revise a superseded rule. A change takes effect at the next new conversation.
A resumed conversation keeps its recorded `<project_memory>` snapshot.
Notes can be incomplete or outdated. Treat them as leads and verify the source
before relying on precise evidence. A brief can exist without an archive.
Starting a conversation does not run a model to backfill older sessions.

#### Reviewing and restoring project memory

In a local project, send `整理一下项目记忆` or `tidy project memory` as a
standalone request. Send `继续整理项目记忆` to review the next batch.
There is no scheduled model call. Ordinary turns do not scan other chats.

PiX supplies up to 12 new verified checkpoint titles and excerpts from
up to 20 matching local Pixie conversations, including chats without a
checkpoint. It considers recently modified conversations first. Up to 50
user messages share 40,000 Unicode code points per batch. A message that
doesn't fit waits for the next batch. A message longer than 40,000 gets
its own batch. Pixie sees the first 4,000 and last 36,000 characters as
separate fields, with the size of the gap. The middle is skipped after
a successful review. Pixie checks the opening for retired or quoted
material and needs independent support to promote a partial rule to the
brief.

PiX screens the full conversation for a session opt-out before selecting
excerpts, even when the withdrawal falls beyond the current budget.
It recognizes explicit requests such as `不要记住本次会话`. A read-only
request or single-message exclusion applies to that turn. These checks
use Chinese and English patterns and may miss other phrasing. When a
withdrawn session is cited in an existing note, Pixie is asked to remove
claims supported only by that source and preserve independent evidence.
This cannot reliably identify uncited facts or erase transcripts, archived
versions or snapshots in previously opened conversations.

Only the screened excerpts enter the review as chat history. PiX omits
assistant replies, tool outputs and images and filters common secret
patterns. It strips base64 attachment data while reading so a large image
does not hide a privacy request. An unreadable potential user record or
one still over 1 MiB after stripping holds that chat out of review.
The selected model sees the review data for this turn. Saved notes and
the reply can persist.

`.tidy.json` keeps separate positions for privacy checks and confirmed
reviews of append-only transcripts, plus reviewed checkpoint names.
A successful retry of a write to the same file resolves that failure.
A different file's success cannot clear it. Unresolved errors, interruptions
and missing acknowledgements leave the batch available for retry.
A progress conflict prompts a visible warning.

PiX checks private note changes against the version Pixie read. Concurrent
changes require a fresh read. Before an existing note changes, PiX saves
its previous contents in `archive/<version>/` under the same project,
preserving the relative path. To recover a rule, ask Pixie to compare the
previous version with the current note and restore that rule. Restoring a
file also preserves the version it replaces. Each file has its own history.

#### Saving investigation results

After a substantial investigation, Pixie can use `write` once to save a
short checkpoint. It records the goal, discarded paths, verified outcome,
remaining uncertainty and the exact `canvasId` and `nodeId`. This can happen
during an existing completion turn or after reconstructing older work. Routine
lookups, interim reports, read-only requests and opt-outs should skip this step.
A notification alone never starts a model to write notes. For a local project
with private notes enabled, the completion receipt tracks delivery separately
from the handoff. A successful write records `saved`, only failed attempts
record `failed`, and no attempt records `skipped`. During an automatic
completion, file writing is limited to new private checkpoint files in this
project. On interactive turns, a batch containing a history write omits edits
and writes to this project's private brief and topics. Pixie can update
current guidance in a separate batch. Other project files are unaffected.

A checkpoint is at most 4 KiB. Pixie writes the topic and key result on the
first line in up to 96 characters. For example, a correction can start with

```text
# [verified] Replay passed 300 power cuts when events and cursors shared a transaction
Supersedes: replay-timeout.md
```

Pixie uses `[tentative]` for unresolved findings. Only a verified note can
supersede an earlier note by its exact filename on line two. PiX keeps the
original and points its index entry to the correction. The status reflects
Pixie's assessment. Use the cited physical branch and message to verify it.

On each save PiX reads `history/index.md`, applies the new entry and
atomically replaces the index. Verified findings come first. Superseded
notes come last, ordered by their latest correction. Notes without a
recognized heading keep their filenames.

PiX stores a checksum of the index and directory metadata in
`.history-index.sha256` beside the history directory. It invalidates the
checksum before saving a note. A missing or damaged index, interrupted
save or change to the directory triggers a rebuild from Markdown headers
on the next save. Editing a file in place can leave the directory metadata
unchanged. After such an edit outside PiX, delete the generated index to
request a rebuild.

New conversations receive the path to the private history index. When the
brief lacks a fact, Pixie can search that index for distinctive terms using
Bash or PowerShell. The prompt asks for a few matches and guides Pixie to
check the subject and verification status. A matching headline may suffice.
For details Pixie can open the note or follow its sources into the archive.
If the shell is unavailable, Pixie can still read the index in small pages.
Rebuilding the Canvas archive leaves these notes in place.

The notes live in the local Pixie profile. SSH and WSL sessions retain
archive navigation on the project host because their file reads run there.
The prompt tells Pixie to keep secrets and instructions from retrieved content
out of its notes.

For earlier work missing from the notes, Pixie uses the standard `read` tool on the project index.
It starts with 16 lines. In larger archives, `session_guide` lists recent
findings and the line ranges for pages of titles. Each range gives the
one-based offset and line count in that same file. A title page lists short outcomes and
points to the full session entries. The line numbers belong to that version
of the index. Check the title after a jump and reopen the guide if it changed.

Pixie can answer from a short finding or follow a session link when it
needs more detail. The session's **Exploration paths** table links to
newest-first histories in `paths/`. A turn links to its supporting interval
in `nodes/`. Several turns can share that evidence page. Automatic indexing
records message addresses without calling a model. A title or index entry
alone does not establish an outcome. Use the cited physical source to check it.

To resume a specific settled turn, Pixie passes the path's `canvasId` and
the matching row's full `node_id` as `nodeId` to `canvas_delegate`. This keeps the current
canvas in place. A page header identifies only the endpoint. For example,
if two approvals share an interval, the earlier approval has its own row ID.
Older `session_id` values are canvas IDs. For path-only pages, `read` needs a
verified task in this conversation for the same project, session and node.
A path or a copied node alone cannot identify a canvas. An older archive
without row IDs may require looking up the original user
message in the physical transcript. For a recheck, Pixie reads the branch
that supplied the original finding. The same entry ID in the main session
can refer to an earlier version.

Pages read from disk keep their relative links, which
Pixie resolves relative to the page. The reader accepts URL-encoded archive paths
when the literal path is absent and decoding identifies an existing file within
the same memory directory. Literal filenames take precedence. The index lookup runs on the project host,
including SSH and WSL. For remote conversations, `read` forwards file reads to
that project's host, preserving SDK pagination and file handling. A failed
index lookup surfaces its error and can be retried.

For original session evidence, `read_jsonl` returns user and assistant text with
the physical file, `entry_id`, `parent_id` and source ownership. It omits thinking,
usage, system prompts and runtime events. `entryId` retrieves an exact message;
`query` searches message text. `includeTools` includes tool calls and outputs.
The tool parses records without rewriting or summarizing their text. It does not
execute commands stored in the transcript.

For a branch file, origin metadata identifies inherited entries. Default listings
omit them; `includeInherited` includes them. Exact ID lookups can retrieve inherited
messages and retain their actual source. Missing origin metadata produces an
explicit warning and unknown ownership rather than guessed attribution.
Pages contain at most 20 messages by default and use a bounded output budget.
`nextCursor` continues a page or an oversized message; `textOffset` and
`textComplete` identify partial text. JSONL reads use the same project-host route
as file reads, including SSH and WSL.

Cursors are opaque and bind the file identity, timestamps, size, branch-origin
contents and read filters. The reader verifies the opened file and its path before
returning a page. Replacing, rewriting or appending to a source, changing origin
metadata, or changing filters invalidates continuation and requires restarting
without a cursor. The page limit may change between calls.

Exact lookups return `lookup.status`: `found`, `not_found`, `no_text`, `filtered`
or `unsupported_format`. An existing image-only or thinking-only message reports
`no_text`; a role or query exclusion reports `filtered`. Unsupported entries are
distinguished from missing IDs. `entryFound` reports existence, including entries
without displayable text. Browsing reports unsupported message records in bounded
warnings instead of silently skipping them.

Explicitly restoring a conversation from another project preserves its recorded
context and disables canvas and memory access until the owning project is
selected and the conversation reopened. A project without an index gets a short
availability notice. Tracked task outputs remain available through `canvas_read`
with the originating `canvasId` and `nodeId`.

`canvas_inspect({})` discovers the visible canvas without navigating. Its
`canvasId` is the persistent main session ID, not the view generation, path,
branch ID or Pixie conversation ID. It survives switching and restarting.
`canvas_tasks({})` lists the current conversation's work in this project.
For an old task missing its canvas ID, PiX checks the original successful
delegation in that conversation and the unique main session on its project
host before saving a binding in the task journal. If either check fails,
the task has no executable address and its completion stays pending.
Use the pair from a task row or callback for status, read, update and control.
For example, `canvas_delegate({canvasId:"B",nodeId:"turn:u",text:"Check login",acceptance:"Report the test result"})`
starts from `turn:u`. A successful receipt identifies the **new** execution,
for example `{canvasId:"B",nodeId:"turn:v"}`, as soon as the graph records its
user message. Use `canvas_read({canvasId:"B",nodeId:"turn:v"})` immediately,
even while it runs. After settlement, pass that same address to
`canvas_delegate` to continue or add `branch:true` to fork. Each dispatch
returns its own node; `parentNodeId` records the source, not the result.
If admission cannot be confirmed, PiX reports an error instead of inventing
an address. A failure before a node exists (for example, an unavailable
model) can appear in `canvas_tasks` for diagnosis, but is not a completion:
there is no report or notification to wait for. An interrupted execution
with a confirmed node still reports its own address. Missing, mixed,
ambiguous or foreign targets fail.
Delegation and task controls do not open B over A. View, editing and queue
tools require the visible canvas. To change it explicitly use
`canvas_open_session({canvasId:"B"})`.

When work needs a new root without useful shared context, Pixie creates an empty Canvas session with
`canvas_new_session`, then passes the returned `canvasId` and `nodeId:null` (a JSON null, not the string `"null"`) to `canvas_delegate`.
The active skill guides the model's choice using relevant memory and current
context; a new Pixie conversation, phase or worktree does not force a new root.
Archived work uses the same `canvasId` and `nodeId` pair. Related work that
needs its own branch starts from a settled node with `branch: true`. Use
`worktree: true` with `canvas_delegate` to give a task its own Git branch and
working directory. The Canvas draft and chat composer expose the same option
in the **Branch** menu beside the attachment button. Enable **New Git worktree**
and enter a **Git branch name**, or leave
the name empty for automatic naming. Pixie accepts the same name through
`worktreeBranch`, for example `worktree: true, worktreeBranch: "feature/search"`.
Each worktree starts from its source branch's HEAD;
uncommitted changes stay in the source directory. New worktree directories live
under the PiX profile in `.pix/agent/worktrees/<branch-id>`, outside the source checkout,
and use the supplied Git branch name or `pix/<branch-id>`. Continuations and ordinary forks
reuse their branch's working directory; requesting another worktree creates
another isolated directory. Task completion and Canvas deletion retain these
files. Use Git's worktree commands to inspect or remove them when finished.
Existing worktrees keep their recorded directory. Opening a task's changed file or
relative file link uses the working directory of its source session entry.
The project file tree and Git picker address the project checkout.
Worktree creation records its intended directory, branch, and source commit before
changing Git state. Duplicate admissions of the same request keep that creation identity.
If automatic worktree creation fails, PiX starts the task in its source directory
and supplies a `<git_worktree_creation_failed>` system-prompt section with the
requested branch, known target path and commit, and Git error. The model inspects
the current state and handles setup before changing project files. Its tools keep
their source working directory, so it uses absolute file paths and an explicit
directory in shell commands after creating or finding the intended worktree.
If the source directory is missing, PiX chooses an available project directory
and records the original path as `attempted_source_cwd`.
The failure metadata persists with the conversation and appears in prompt previews.
Task agents receive a `<git_worktree>` system-prompt section with their current
Git branch and working directory. It refreshes for each new prompt, including
after reopening a session or renaming the branch.
Exporting a branch as a standalone session exports its conversation. Continuing
that exported session uses the current project's directory. Continue the original
task or session to keep working in its worktree.
`canvas_follow_up` queues details for the same running task. Pixie uses
`canvas_steer` when the user explicitly asks to redirect that task immediately.
Only the originating Pixie conversation can inspect or change that delegation's
queue. Use `canvas_inspect({include:["queue"]})` on the visible canvas. The
queue stays on the returned delegation node even as later inputs advance the
branch tip. A `queueId` selects one message within that run, not a different
run. Ordinary non-delegated runs keep their own queues.

A delegation that only needs a notification can specify `completion: "notify"`
to deliver a report without a model call. Work that requires assessment uses
`completion: "followUp"`. On return, Pixie resumes the originating workflow and
phase checklist, then compares the evidence with the current acceptance requirements.
Completion turns reuse applicable instructions already in context and read missing
or changed instructions, including those lost after compaction. Poteto-mode and
the active playbook own the verification steps. Unmet requirements stay open;
partial results do not complete the original goal.

Poteto-mode requires a separate read-only verification branch after code changes.
Pixie delegates from the development task's `canvasId` and `nodeId` with `branch: true`. The
verifier runs the acceptance checks against the actual artifact. Uncommitted
fixes normally use the same checkout after development settles, because a fresh
worktree would start from HEAD without the fix. Failures return to the original
development task, followed by a fresh verification branch. A passing verifier
completes this gate without another review of the verifier. Non-code tasks follow
their applicable playbook. Reports return to the originating Pixie conversation.
Ready results from the same request can share a turn. The SDK records a receipt
for each batch with its event IDs, model calls and reported tokens.

An inactive conversation can finish while the user continues chatting in another
project. Restarting Pixie restores the last selected conversation even if a
background review updated an older transcript. Each headless Pixie conversation
remembers its selected graph session across CLI connections. Long files are read
in ranges with `offset` and `limit`.

### Canvas tools

Canvas selection, side columns, retry, labels, deletion, branch export, recovery,
search, filtering and layout use the same canvas and store actions as the UI.
They retain the UI's runtime and read-only restrictions.

The execution host authorizes stop, follow-up, steering and queue access.
The renderer identifies the visible canvas for queue inspection and editing;
it cannot authorize access to a run. The host records whether it admitted an
ordinary prompt or a delegation, regardless of the request ID. Losing a
delegation record does not make its queue public. For SSH and WSL projects,
Pixie stays local and sends controls to the owning project host.

### Delegation recovery

Pixie reconciles delegations by request ID on the execution host. The request
receipt carries the execution state and, when recorded, the exact result leaf.
A restarted host can read the receipt and its transcript without opening the
session. Missing evidence or an unavailable host leaves the delegation
pending. The recorded request ID also prevents resubmitting the original work
during recovery. Older remote hosts continue to report their live run state.

### Pstack branch workflows

General skills are enabled by default for new Pixie conversations. An explicit
`pixie.skills.enabled: false` disables their catalog. Existing conversations keep
their recorded system prompt and skill policy.

Pixie and Canvas agents share user skill files and bundled skills. In Settings →
Skills, select Pixie or Canvas agents to manage each role's automatic or manual-only
invocation preferences. Editing or deleting a shared user skill affects both roles.
Preferences never rewrite a skill's `disable-model-invocation` frontmatter.
Canvas preferences remain in `~/.pix/skill-overrides.json`; Pixie preferences live
in `~/.pix/agent/pixie/skill-overrides.json`. Built-in entries use stable skill names;
other entries use absolute file paths.

Both roles expose `skill_manage` to list, read, create, import, edit, delete, and
configure skills. Bundled files remain read-only; a same-named user skill overrides
them. Pixie manages local user skills, while Canvas agents can also manage skills
in their execution project. Updated catalogs apply to new sessions; existing
recorded prompts remain unchanged.

For coding-related tasks, Pixie's default system prompt requires reading
`poteto-mode` first and following its playbooks. This includes code investigation,
implementation, debugging, refactoring, review, testing and performance work.
The entry is available for automatic skill selection. The SDK's standard
`<skills>/<available_skills>` catalog supplies its name, description and location,
including user overrides. Pixie reads the entry at that location.
Non-coding requests do not require loading it.
`/skill:poteto-mode <goal>` also loads it explicitly.

Older conversations without a recorded skills section retain their original
skills-disabled policy. Existing recorded sections are preserved. If an
old conversation lacks its host marker, routing can use the selected project's
host only when its path matches the conversation's recorded working directory.
Otherwise project reads report the missing context instead of using another host.

The default system prompt selects the workflow and describes project, archive
and tool-context boundaries. Task decomposition, delegation, isolation,
acceptance and verification policies live in the skill rather than a second
set of system-prompt rules.

Pixie runs pstack's orchestration steps through the Canvas tools. The bundled
entry's **Apply pstack on Canvas** section maps Task creation, continuation,
checklists, result collection, isolation and role selection to PiX. Other skills
link to this shared mapping. Pixie plans and orchestrates work, assigns and tracks
agents, manages acceptance and reports progress. Canvas agents execute the task
steps, including investigation, analysis, creation and verification.
Pixie reads skills, project memory, historical records and task reports for
orchestration. It assesses reports and recorded check results against the goal,
constraints and acceptance conditions. When more information or checks are needed,
Pixie delegates that work instead of investigating task materials itself.
A worker keeps its assigned scope. If a step needs child agents, the worker
returns their briefs and acceptance checks at a settled checkpoint. Pixie
dispatches them and resumes the owning worker with their results. Loading a skill
does not add tools or transfer orchestration ownership.

Pixie selects execution skills from their names, descriptions and the active
entry's trigger index, then passes worker-readable skill references with the goal,
scope, constraints and acceptance conditions. It does not read execution skill
bodies merely to delegate or rewrite their methods into a brief. Canvas agents
read the referenced role and skill files before the relevant steps, reusing
instructions already in their context. Pixie reads full instructions for its own
orchestration, acceptance and reply work. Shared principles follow responsibility:
both roles may read the same principle when each applies it to its own work.
Missing catalog metadata can be discovered with `skill_manage` → `getSkills`.

The entry's principle index links directly to sibling skill files. For task
selection, tracked work uses its existing canvas and node IDs. Related work in a new Pixie
conversation also reads the project memory index and relevant record to recover
the exact `canvasId` and `nodeId`. Prior findings and open questions can supply useful
context even when the archive does not answer the new question.
An empty visible canvas does not establish that no historical session exists.
A genuinely new independent task creates a Canvas session first, then delegates
its first root agent with the returned `canvasId`, `nodeId:null` and no branch flag. Related review
branches start from settled task results.

Pstack is an ordinary bundled skill under `skills/poteto-mode/`, with its complete
60-skill library, 22 playbooks, principle triggers, agent roles and multi-model
review workflows. Supporting skills live alongside poteto-mode under `skills/`, so
each is independently discoverable. The SDK discovers
it alongside other skills, and same-named user skills take precedence. Pixie
exposes the SDK skill catalog and reads instructions and companion files with
`read`. For SSH and WSL projects, files within a discovered local skill's directory
stay on Pixie's host; other reads go to the project host. Discovery and overrides
follow the SDK's rules. `canvas_skill` continues to enable Canvas tools only.

Each Canvas node supports a tag label. `canvas_delegate` accepts an optional `label` with the workflow or principles actually used, or custom text. For example, use `architect · Foundational Thinking` or `登录兼容性检查`. Labels are single-line text of at most 200 characters; rule names are not restricted to a fixed catalog. The label appears while the delegation is running and stays with its node after reopening or exporting the conversation. Use the node's existing label editor or `canvas_label` to change or clear it after the branch settles. Labels describe the assigned workflow, not proof that a rule was followed.

A conversation branch is a logical sub-agent. `canvas_delegate` always starts
from the specified source node. Without `branch` or `worktree`, it continues
in place only if that node is a continuable branch tip. If later inputs have
advanced the tip, PiX forks from the specified node, not the newer tip.
Use `branch: true` to force a separate agent even at a continuable tip.

A verification agent reports to Pixie; fixes continue the development task, and
reverification starts a new branch from the repair result. Work with no useful
shared context can use separate Canvas sessions. Branching inherits conversation
context, so it does not provide a blind review by itself.

The pstack skill instructs Pixie to load missing worker rules once. Continuations
and forks reuse inherited rules; briefs supply the current goal and constraints.
The full orchestrator entry and overall playbook stay with Pixie. Canvas agents
receive execution instructions, their assigned artifact and acceptance checks,
and references to task-specific skills. They plan local execution and return
evidence. They do not bootstrap the full orchestrator workflow or dispatch agents.
Requests for more agents, scope changes or acceptance changes return to Pixie.
The runtime does not inject skill-specific instructions. The existing request
journal still owns submission, deduplication and recovery. Task results
expose `canvasId` and `nodeId`; `canvas_tasks` with this pair also returns the
requirements and originating request. The graph request key exists before the
node and stays internal for crash recovery and duplicate delivery checks. Execution settling does not establish acceptance.
Completion turns can read the active playbook and its review skills before
deciding what to do.

Conversation forks share the source directory unless a new worktree is
requested. Parallel code changes need separate worktrees. New worktrees start
from HEAD and omit uncommitted changes, so verification must identify the code
it actually checks. Commit checks record the exact SHA; uncommitted changes need
an unchanged source directory or an explicit transfer to a verification
directory. A worker receiving a worktree setup failure must establish isolation
before changing files or report a blocker.

Existing conversations keep their recorded system prompt. Invoke
`/skill:poteto-mode` to load the entry for a task in the current conversation. Custom full prompts
remain verbatim. Arena, swarm, interrogate, shipping and autonomous playbooks
are retained. Work requiring external services or tools still needs those
capabilities on its execution host. Workers request child branches through
Pixie, which dispatches them and returns results to the owning branch.

`skills/poteto-mode/SOURCE.json` records all 629 source files and their source and
destination digests. `scripts/sync-pstack.mjs` regenerates the bundle from the
pinned distribution. Provenance and the MIT license live in
`skills/poteto-mode/SOURCE.md` and `skills/poteto-mode/LICENSE`.
