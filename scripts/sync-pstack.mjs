import { createHash } from "node:crypto";
import { readFile, readdir, mkdir, writeFile, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as prettier from "prettier";

const destination = fileURLToPath(new URL("../skills/", import.meta.url));
const formattingOptions = await prettier.resolveConfig(fileURLToPath(import.meta.url));
const modePrefix = "skills/poteto-mode/";
const modelFile = "~/.pix/agent/skills/pstack-models/SKILL.md";
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const targetPath = (path) => {
  return path.startsWith("skills/") ? path.slice("skills/".length) : "poteto-mode/" + path;
};

const canvasAgents = `## Canvas agents

Pixie owns the playbook, branch assignments, evidence and final verdict.
Delegates execute their assigned brief and return evidence to Pixie. The target
selection and completion steps below belong to the orchestrator.

### Apply pstack on Canvas

For each \`canvas_delegate\`, set \`label\` to the workflow or principles actually used, or a short custom task label. Keep original rule names, such as \`architect\`, \`Fix Root Causes\`, or \`Prove It Works\`. Join multiple names with \` · \`, within 200 characters. Do not copy the full rule catalog or claim unused rules. If the work changes, update the settled node with \`canvas_label\`.

For a run orchestrated by Pixie, use these mappings when following any pstack
skill or playbook. Pixie runs the orchestration steps and operates the PiX
Canvas through its tools. Reading a skill does not make a delegated worker the orchestrator.

| Pstack operation | Pixie and Canvas execution |
| --- | --- |
| Start a Task or subagent | Pixie calls canvas_delegate with the role's brief and acceptance checks. |
| Resume an agent or return a fix | Pixie continues with the development canvasId and taskId. Independent work or verification gets its own branch. |
| Maintain todos or a phase checklist | Pixie maintains the overall checklist in the originating conversation. Workers track their assigned steps. |
| Wait for agents and collect results | Delegations run asynchronously. completion=followUp resumes Pixie in the originating conversation to assess results. |
| Request a cloud or isolated agent | Use a worktree when file isolation is required. A Canvas branch isolates conversation history, not files or the machine. |
| Select an agent type or model | Role files supply brief instructions. Resolve model preferences to the actual Canvas tool schema and available models. |
| Execute a task step | A Canvas agent performs the assigned investigation, analysis, creation or verification and returns results. |

Pixie selects the workflow, maintains the overall plan, assigns and tracks agents,
and manages acceptance. Pixie delegates task execution to Canvas agents.
It assesses reports and recorded check results against the user's goal,
constraints and acceptance conditions. Delegate investigation when information is missing
or contradictory. Pixie reads skills, project memory, historical records and task
reports for orchestration. It does not investigate task materials or perform task
steps itself. When a playbook asks its runner to do task work, Pixie assigns that
step to the appropriate Canvas agent and manages the returned result.

A worker that reaches a step requiring child agents returns their proposed roles,
briefs, acceptance checks, source context and isolation needs at a settled
checkpoint. Pixie dispatches those agents and continues the owning worker with
their results. Keep its original scope and acceptance conditions. Workers must
not assume that a skill or role file grants Task, Canvas or other absent tools.

### Load skills by responsibility

Use skill names, descriptions and this entry's trigger index to select execution
skills for a delegate. Pass their names and readable file paths in the brief;
do not read their bodies merely to select, assign or summarize them. If catalog
metadata is missing, use skill_manage with action=getSkills to discover it.
Keep briefs to the goal, scope, artifact, constraints, acceptance conditions and
skill references. Workers load the execution instructions and plan their local steps.

Read full instructions for work Pixie itself owns: orchestrating the active
playbook, dispatching agents, managing acceptance and writing its own reply.
Shared principles follow the same rule. For example, Pixie may read Prove It
Works to assess evidence while a verifier reads it to produce evidence. Assigning
a principle to a worker does not require Pixie to load it. A label is not a skill
reference or evidence that the worker followed it.

### Choose the task target

1. Recover relevant work before choosing a session. Use canvas_tasks and
   canvas_read for work tracked by this conversation. Read the project_memory
   index and relevant linked records for related project work, even when the
   user does not mention history or is asking in a new Pixie conversation.
   canvas_inspect describes the visible canvas; it does not search memory.
   session:null says nothing about historical sessions.
2. Compare candidate goals, established findings, constraints and latest settled
   results. Match the underlying problem and useful context, not exact titles
   or wording. A changed performance target, investigation-to-implementation
   phase, read/write permission, role or worktree does not by itself make a new
   problem. A shared keyword or incidental file mention alone is insufficient.
   Useful context need not already answer the new question: prior eliminations,
   configuration distinctions, measurements and open questions can make this the
   next step of the same investigation. Extend that investigation by continuing
   or forking; an unanswered subquestion is not a reason to discard its context.
   Check relevant candidates before concluding no useful context exists; the
   newest session is not automatically the best ancestor. Preserve current user
   scope and treat old reports as evidence, not authorization.
3. Continue the same deliverable with its canvasId and current taskId and no branch flag.
   For related work needing independent reasoning, fork a relevant settled node
   with branch:true in the same session. File isolation is orthogonal: add
   worktree:true when needed. Across Pixie conversations, read project memory
   for canvasId and the exact node_id to supply as nodeId. For old records use
   session_id as canvasId or copy the address returned by read. An unavailable taskId does not require a new
   Canvas session. Read the relevant record or physical transcript when needed
   to find a useful settled node and avoid reviving cancelled work by accident.
   Always supply canvasId and exactly one of taskId or nodeId. Use the same
   pair for running-task controls; use canvasId and taskId for canvas_read,
   canvas_update_task or a single-task lookup. Delegation is background work.
   Only use canvas_open_session to explicitly navigate to another canvas.
4. Choose a fresh root when no existing session supplies useful context, or the
   user requests one. A fork inherits its ancestor's transcript; a narrower brief
   does not remove unrelated history. Do not reuse a tree merely because it is
   visible, shares the project or already contains worker instructions.
   Confirm the project with canvas_inspect, create it with
   canvas_new_session, then delegate using the returned canvasId and nodeId:null
   for the empty root, without branch. Missing or ambiguous evidence is a context gap to
   assess, not an automatic choice to resume or create. Explain the chosen
   session and relevant ancestor briefly. This remains the model's judgment;
   do not encode a runtime default that always resumes or always creates.

### Run delegates

The first root delegation uses the canvasId returned by canvas_new_session:

\`\`\`json
{"name":"canvas_delegate","arguments":{"canvasId":"<new canvasId>","nodeId":null,"label":"<actual workflow or custom label>","text":"Goal: execute the assigned task and return evidence. This root has no prior worker instructions; read <skill directory>/worker.md once before executing. Execution skills: <skill name> at <worker-readable skill file path>. Read the referenced instructions before the relevant step unless already in context. Plan local steps within the assigned scope.","acceptance":"Return the deliverable and actual check output.","completion":"followUp"}}
\`\`\`

Independent verification forks a settled development task:

\`\`\`json
{"name":"canvas_delegate","arguments":{"canvasId":"<development canvasId>","taskId":"<development taskId>","label":"Prove It Works","branch":true,"worktree":false,"text":"Goal: independently verify the assigned artifact. Reuse the worker instructions inherited from development. Execution skill: Prove It Works at <skills root>/principle-prove-it-works/SKILL.md. Read it unless already in context, inspect the actual artifact and run the acceptance checks within the read-only scope.","acceptance":"Return the observed check output and verdict.","completion":"followUp"}}
\`\`\`

- Continue the same work with its canvasId and latest taskId, omitting branch and worktree.
  Queue details for a running agent with canvas_follow_up. Use canvas_steer only
  when the user explicitly asks to redirect the running task. Trials, competing
  candidates and independent reviewers get fresh branches.
- canvas_delegate accepts text, acceptance, label, canvasId, taskId or nodeId, branch, worktree,
  provider, modelId, thinkingLevel and completion. Use the actual tool schema.
  Agent types such as poteto-agent, generalPurpose and comment-sicko select the
  role instructions to reference in text, not extra API parameters. Give workers
  [agents/poteto-agent.md](agents/poteto-agent.md) or
  [agents/comment-sicko.md](agents/comment-sicko.md) for those roles; a
  general-purpose worker uses [worker.md](worker.md) and its assigned brief.
  Workers read their role instructions; Pixie need not read them to assign a role.
  Resolve these links against this entry's directory, even after reading a role
  file. read opens files, not directories; use the linked paths without probing.
- Bootstrap worker.md once when its contents are missing from the receiving
  context. Pixie keeps the full pstack orchestrator entry and overall playbook;
  workers receive the goal, scope, artifact, constraints, acceptance checks and
  task-specific skill references they need. Do not require workers to load the
  orchestrator entry or run its delegation and completion workflow.
  Same-branch continuations and forks reuse inherited execution instructions;
  another canvas_delegate call or process restart is not a new instruction
  context. Reload changed or missing execution instructions, including content
  lost after compaction. A path alone is not the contents.
  For missing instructions, give readable paths on the worker's host; otherwise
  read and include their contents. Orchestrator-only paths cannot be read on a
  remote project host. Workers needing children report the requests and settle
  at a checkpoint; launch the child branches and return their results by
  continuing the owning worker's task. Keep its scope and acceptance intact.
- All delegations run asynchronously. Use completion=followUp when you need to
  assess results or continue a playbook. Use notify only for a report with no
  next decision. Yield while work runs. canvas_tasks and canvas_read return
  attributable results; a submission receipt does not prove completion.
- Roles marked read-only investigate and report without changing the deliverable.
  Concurrent writers use worktree=true and separate outputs, ports and test data.
  Worktrees isolate files on the selected host; they do not provide separate VMs.
  New worktrees start from HEAD without uncommitted changes. Name the artifact
  under verification, transfer uncommitted changes explicitly when necessary,
  and confirm isolation before writes if worktree creation failed.
- Use canvas_inspect with include=[models] to discover provider/modelId and
  thinkingLevel choices. Read the pstack-models skill when it is available.
  Resolve each role's default family and effort against available models before
  delegating; never send an unrecognized slug as modelId. The role defaults below
  are preferences, not executable Pixie model IDs. If a preferred family is absent,
  report that gap and use the user's selected available model for non-panel work.
  Do not discover availability by dispatching a task to an unlisted model.
  Aliases inherit the
  task's model. Keep all panel seats and cross-vendor constraints. If the required
  diversity is unavailable, report that gap instead of claiming a diverse review.
  Record the resolved role choices in phase notes so completion turns can reuse
  the originating project's model scope without inspecting another project.
  Model configuration belongs in the user's pstack-models skill, not a runtime
  registry. Configuration writes require an execution agent on that local host.
- Keep the active playbook, phase, canvasId, development taskId, verification taskId and
  artifact location in the originating conversation. branchId identifies an agent,
  nodeId a turn, taskId a delegation and runId an execution. Recover those identities
  with canvas_read before resuming work.
- Use available repository drivers to satisfy control-ui/control-cli and other
  plugin gates. When a step needs an unavailable service, cloud VM or automation
  API, report that specific dependency and the unproven step. Keep the workflow
  and its checks; do not silently skip a gate or claim the capability ran.
- Follow the user's delivery scope and host permissions. PR, publication, merge,
  deployment and external messages require authorization in that scope.
  Preserve restrictions precisely. A ban on Git branches or publication does not
  ban Canvas agent branches. Do not add an unspecified ban on branching to briefs.

### Canvas completion

When a delegate returns, recover the user's goal, latest constraints, active
playbook and phase checklist from the originating conversation and task brief.
Reuse this entry and the applicable playbook and principle instructions already
present in context. Read missing or changed instructions before applying them,
including instructions lost after compaction. A task return or worker restart
alone does not require rereading instructions.

- Compare the returned evidence with each acceptance requirement for the current
  phase. Identify the artifact checked, the checks run and their results. Update
  the phase checklist before choosing the next action. Keep unmet or unverified
  requirements open. Report partial results within their verified scope; do not
  replace the original goal or acceptance conditions with a narrower result.
- After code changes, a developer's passing-test report starts verification. It
  does not complete acceptance. Launch a new read-only verifier with canvas_delegate,
  using the development canvasId and taskId, branch:true and completion:followUp. Include the
  original goal, current constraints, artifact location and acceptance commands.
  The verifier must run the checks and inspect the actual diff. Reading source or
  quoting the developer's output does not replace this branch.
- For an uncommitted fix, the verifier normally reads the same checkout with
  worktree:false after the developer settles. A new worktree starts from HEAD and
  would omit the fix unless the artifact is transferred explicitly.
- A verification failure returns to the original development canvasId and taskId without
  branch or worktree. After the fix, create a fresh verification branch. A passing
  verification report completes this gate. Do not recursively verify the verifier.
- For read-only investigation or other non-code deliverables, apply the playbook's
  acceptance requirements without inventing a code-verification round. If a required
  verification cannot run, report the unverified step instead of declaring done.

`;

function replaceRequired(text, before, after) {
  if (!text.includes(before)) throw new Error(`pstack source changed: ${before.slice(0, 100)}`);
  return text.replace(before, after);
}

function nativeEntry(text) {
  text = text.replace(/^disable-model-invocation: true\n/m, "");
  text = text.replace(
    /^description:.*$/m,
    "description: Pixie's engineering orchestration workflow. Select playbooks, apply principles, delegate branch agents and verify results.",
  );
  text = text.replace(/^In Claude Code,.*\n\n/m, "");
  text = replaceRequired(
    text,
    "Bundled skills live at `../<name>/SKILL.md` from this file, so put this file's absolute path in every `poteto-agent` prompt.",
    "Bundled skills live at `../<name>/SKILL.md` from this file. Give workers worker.md and the task-specific skill paths they need.",
  );
  text = text.replace("## Non-negotiables", canvasAgents + "## Non-negotiables");
  text = replaceRequired(
    text,
    "In your reply, name each principle that shaped a decision and the specific choice it changed. Cite only principles whose leaf SKILL.md you read this session.",
    "In your reply, distinguish principles Pixie applied to its own decisions from skills assigned to workers. Name a worker-applied principle only when its returned evidence supports that claim; Pixie need not read the leaf to report the worker's use.",
  );
  text = replaceRequired(
    text,
    "Read the leaf skill in full for any principle you apply.",
    "Read the leaf skill in full when applying a principle to Pixie's own work. For delegated execution, select from the descriptions below and pass the linked skill to the worker without loading its body.",
  );
  text = replaceRequired(
    text,
    "- Starting any agent, whether a Task subagent or a Project worker → the first line of its kickoff is `Read <path>/worker.md before anything else.`, with `<path>` the absolute path of this skill's folder. The operator's rules live in skills that only load from a slash command, so they reach another agent no other way. Keep the rest of the kickoff to the goal and the task, plus this file's absolute path for a `poteto-agent`.",
    "- Worker instruction context → load worker.md once when missing. Pixie owns the full orchestrator workflow. Give workers their goal, scope, constraints, acceptance checks and applicable execution skills. Continuations and forks reuse inherited execution instructions. Reload only changed or missing content. Put the actual goal first in each brief.",
  );
  text = text.replace(
    '`completion: "followUp"`, agent mode (readonly strips MCP), file pointers not inlined context, and an explicit model per role, Project workers included.',
    '`completion: "followUp"`, role and execution skill references in the brief, and an explicit available model per role. Select execution skills from their descriptions without reading their bodies. Give file pointers when the worker can read them on its host; otherwise include the required instructions. Read-only scope does not hide tools.',
  );
  text = replaceRequired(
    text,
    "**Fresh subagents by default.** Give a fix round, a follow-up, a retry, or the next queue item to a fresh subagent with the original brief, every later directive, and the prior agent's report and branch. Resume an existing subagent only when the work needs state that lives in it and is costly to move: its checkout, its uncommitted changes, or a process it still runs.",
    "**Fresh branches for independent work.** Give a new task, trial or independent review a fresh branch with the original brief, later directives and the relevant prior report. Continue the same development branch for its follow-ups and fixes, preserving its checkout, uncommitted changes and running processes.",
  );
  text = replaceRequired(
    text,
    "You own every subagent's work. Review the diff and write your own summary.",
    "You own the workflow and acceptance decisions. Assign execution and verification to Canvas agents. Assess their reports against the goal, constraints and acceptance conditions, then report the outcome.",
  );
  return text;
}

function relocateLinks(text, sourcePath, files) {
  return text.replace(/(\]\()([^\s)]+)(\))/g, (whole, open, href, close) => {
    if (/^(?:[a-z]+:|#|\/)/i.test(href)) return whole;
    const [path, fragment] = href.split("#");
    const absolute = resolve("/pstack", dirname(sourcePath), path);
    const sourceTarget = relative("/pstack", absolute).replaceAll("\\", "/");
    if (!files.has(sourceTarget)) return whole;
    let relocated = relative(dirname(targetPath(sourcePath)), targetPath(sourceTarget)).replaceAll("\\", "/");
    if (fragment !== undefined) relocated += `#${fragment}`;
    return open + relocated + close;
  });
}

function executableInstruction(path) {
  return (
    /^skills\/[^/]+\/SKILL\.md$/.test(path) ||
    /^skills\/poteto-mode\/(?:playbooks\/[^/]+|worker)\.md$/.test(path) ||
    /^agents\/[^/]+\.md$/.test(path)
  );
}

function nativeInstructions(text, path) {
  if (path === "skills/poteto-mode/worker.md") {
    text = replaceRequired(
      text,
      "- If you start an agent, the first line of its kickoff is `Read <path>/worker.md before anything else.`, with `<path>` the absolute path of the folder that holds this file.",
      "- Reuse execution instructions already in context, including after a continuation or fork. Read worker.md when missing or changed. Load task-specific skills only when needed for the assigned work: read the role and skill files referenced in the brief before their relevant steps, and discover additional applicable skills from your catalog. Pixie's selection or label does not load a skill into your context. Pixie's full orchestrator entry is not required.",
    );
    text = replaceRequired(
      text,
      "\n\n- Reuse execution instructions",
      "\n\nExecute the assigned brief and acceptance checks. Pixie owns the overall workflow, agent dispatch and final acceptance. Plan local steps and make implementation decisions within your scope. Return requests for extra agents, scope changes or changed acceptance conditions to Pixie at a settled checkpoint. Report the artifact, checks run, results and outstanding issues.\n\n- Reuse execution instructions",
    );
  }
  if (path === "agents/poteto-agent.md") {
    text = text.replace(
      /^description:.*$/m,
      "description: Canvas execution agent for an assigned development or investigation task. Uses worker instructions and task-specific skills, then returns evidence to Pixie.",
    );
    text = text.replace(
      /^# Poteto subagent\n[\s\S]*$/m,
      "# Poteto subagent\n\nPixie owns the playbook, phase checklist and Canvas delegations. Execute your assigned brief and acceptance checks.\n\nUse the [worker instructions](../worker.md) already in context. Read them when missing or changed. Read the task-specific skill files referenced in your brief before their relevant steps unless already in context; select additional skills from your catalog when needed. If required instructions or tools are unavailable, report the missing dependency to Pixie.\n\nPlan local steps, make implementation decisions and run checks within your scope. Return the artifact location and revision, actual check results, remaining issues and any requested scope changes. If extra agents are needed, return their proposed work to Pixie at a settled checkpoint. Pixie dispatches them and resumes your task with their results.\n",
    );
  }
  const canvasEntry = relative(dirname(targetPath(path)), "poteto-mode/SKILL.md").replaceAll("\\", "/");
  text = text.replace(
    /^In Claude Code, read .*\n\n/m,
    `For Pixie-orchestrated work, use the [Canvas workflow](${canvasEntry}#apply-pstack-on-canvas) to interpret orchestration steps.\n\n`,
  );
  text = text.replaceAll("Task subagent", "Canvas branch agent");
  text = text.replaceAll("from its error message", "from the available model registry");
  text = text.replaceAll(
    "because `poteto-agent` defaults to Opus 5.5",
    "because the poteto-agent role otherwise prefers Opus 5.5",
  );
  text = text.replace(/`subagent_type:\s*"?([^"`]+)"?`/g, (_whole, role) => `the ${role} role instructions in text`);
  text = text.replaceAll("omit Task `model`", "omit both provider and modelId");
  text = text.replaceAll("omit `model`", "omit both provider and modelId");
  text = text.replaceAll(
    "`model` and spawn `generalPurpose`",
    "provider and modelId and use the general-purpose role in text",
  );
  text = text.replaceAll("spawn `generalPurpose`", "use the general-purpose role in text");
  text = text.replaceAll("Open a todolist", "Keep a phase checklist in the originating conversation");
  text = text.replaceAll("the todolist tool", "the phase checklist in the originating conversation");
  text = text.replaceAll("the todolist", "the phase checklist");
  text = text.replaceAll(
    "Prefer AskQuestion over free text.",
    "Use a structured question tool when the host exposes one; otherwise ask in chat.",
  );
  text = text.replaceAll(
    "confirm intent with `AskQuestion`",
    "confirm intent in chat or with an available structured question tool",
  );
  text = text.replaceAll(
    "Use the `AskQuestion` tool (structured multi-choice) rather than asking the user to type from scratch.",
    "Use an available structured question tool, or ask a short multiple-choice question in chat.",
  );
  text = text.replaceAll(
    "`allow_multiple: true` for category questions",
    "multiple selections for category questions when supported by the host",
  );
  text = text.replaceAll("or use `AskQuestion`", "or ask unnecessary questions");
  text = text.replaceAll(
    "in agent mode because readonly strips MCP access",
    "with access to the required source tools and a read-only scope",
  );
  if (
    [
      "skills/swarm/SKILL.md",
      "skills/arena/SKILL.md",
      "skills/interrogate/SKILL.md",
      "skills/setup-pstack/SKILL.md",
    ].includes(path)
  ) {
    text = text.replace(
      /^# .+$/m,
      (heading) =>
        heading +
        "\n\nRead the model-resolution rules in [poteto-mode](../poteto-mode/SKILL.md#run-delegates) before assigning roles. Role slugs below are preferences, not Canvas API identifiers. Resolve them to available provider/modelId pairs and supported thinkingLevel values; inherit-parent and auto omit both provider and modelId. Preserve panel seats and cross-vendor constraints, and report unavailable diversity.",
    );
  }
  if (path === "skills/recall/SKILL.md") {
    text = text.replace(
      /^Transcripts live at .*$/m,
      "Locate history through the active project's project_memory indexes and linked source_jsonl records. Use canvas_tasks and canvas_read for tracked work. Read only the identified source files on their owning host; do not construct transcript paths from a workspace slug. If the archive or source is unavailable, report the missing evidence.",
    );
  }
  text = text.replaceAll(
    "The system prompt names the workspace's `agent-transcripts/` directory. Use only that path. Don't glob across `~/.cursor/projects/*/`. That crosses workspace boundaries and reads private chats from unrelated projects.",
    "Read the project_memory indexes and follow their source_jsonl links on the project's host. Use canvas_tasks and canvas_read for tracked work. Do not guess transcript locations or search unrelated projects. Report an unavailable archive as a gap.",
  );
  text = text.replaceAll(
    "under the active workspace's `agent-transcripts/` directory (the system prompt names the path). Don't glob across `~/.cursor/projects/*/`. That reads unrelated private chats.",
    "at the source_jsonl path linked from this project's project_memory archive, or recover tracked work with canvas_tasks and canvas_read. If the original transcript is unavailable, report that audit gap. Do not search other projects.",
  );
  text = text.replaceAll(
    "under the active workspace's `agent-transcripts/` directory (the system prompt names this path). Do not glob across `~/.cursor/projects/*/`. That crosses workspace boundaries and reads private chats from unrelated projects.",
    "at its identified source_jsonl path on the project's host. Recover the path from the relevant project_memory record or tracked task evidence. If a candidate has no accessible original transcript, report the adherence check as unverified. Do not search unrelated projects.",
  );
  text = text.replaceAll(
    "under the active workspace's `agent-transcripts/` directory (the system prompt names the path. Do not glob across `~/.cursor/projects/*/`, that crosses workspace boundaries and reads private chats from unrelated projects)",
    "at the source_jsonl path identified by the project's project_memory record or tracked task evidence. Read that record to recover canvasId and node_id; use canvas_read for a tracked task. If no matching trail is available, report the context gap without guessing another project's history",
  );
  if (path === "skills/automate-me/SKILL.md" || path.endsWith("/playbooks/authoring-a-skill.md")) {
    text = text.replaceAll(
      "Cursor's built-in `create-skill`",
      "an available skill-authoring skill such as `skill-creator`",
    );
    text = text.replaceAll(
      "Use the **create-skill** skill (Cursor's built-in for authoring SKILL.md files).",
      "Use an available skill-authoring skill such as skill-creator. If none is installed, follow the repository's existing SKILL.md format directly and validate it with the host's skill loader.",
    );
    text = text.replaceAll(
      "`create-skill`'s YAML rules",
      "the available authoring skill's YAML rules, or the host loader's frontmatter schema",
    );
    text = text.replaceAll("`create-skill`'s writing guidelines", "the available authoring skill's writing guidelines");
    text = text.replaceAll(
      "`create-skill` alone, no mining required",
      "an available skill-authoring skill, with no mining required",
    );
    text = text.replaceAll("`create-skill`-style", "skill-authoring");
    text = text.replaceAll("via create-skill + unslop", "with available skill-authoring guidance and unslop");
    text = text.replaceAll(".cursor/skills", ".pi/skills").replaceAll("~/.pi/skills", "~/.pix/agent/skills");
    text = text.replaceAll(
      "(authoring), and",
      "(when installed; otherwise use the existing SKILL.md format and host loader validation), and",
    );
    text = text.replaceAll(
      "Use an available skill-authoring skill such as `skill-creator` skill to author the skill.",
      "Use an available skill-authoring skill such as skill-creator; otherwise follow the existing SKILL.md format and validate it with the host loader.",
    );
  }
  if (path.endsWith("/playbooks/session-pickup.md"))
    text = text.replace(
      /^1\. Locate the prior trail\..*?(?= Read the metadata overview)/m,
      "1. Locate the prior trail through this project's project_memory indexes and linked source_jsonl records, or recover tracked work with canvas_tasks and canvas_read. A cloud-agent URL or pushed branch may also supply the trail. Recover canvasId and node_id from the matching record. If it is unavailable, report the context gap without guessing another project's history.",
    );
  if (path === "skills/setup-pstack/SKILL.md")
    text = text.replaceAll("an always-applied rule", "a model configuration skill read before assigning role models");
  return text;
}

function linkPrinciples(text, sourcePath, principles) {
  return text.replace(/(?<!\[)\*\*([^*\n]+)\*\*(?!\]\()/g, (whole, title) => {
    const target = principles.get(title.replace(/\.$/, "").toLowerCase());
    if (!target) return whole;
    const path = relative(dirname(targetPath(sourcePath)), targetPath(target)).replaceAll("\\", "/");
    return `[${whole}](${path})`;
  });
}

async function formatted(path, content) {
  const info = await prettier.getFileInfo(path);
  return info.inferredParser ? prettier.format(content, { ...formattingOptions, filepath: path }) : content;
}

export async function syncPstack(source, output = destination) {
  source = resolve(source);
  output = resolve(output);
  if (source === output || source.startsWith(output + "/") || output.startsWith(source + "/"))
    throw new Error("Source and destination must be separate directories");
  const plugin = JSON.parse(await readFile(join(source, "plugin.json"), "utf8"));
  if (plugin.name !== "pstack" || plugin.version !== "0.15.51") throw new Error("Expected pstack 0.15.51");
  const entries = await readdir(source, { recursive: true, withFileTypes: true });
  const paths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(source, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
  const sources = new Set(paths);
  const principlesByName = new Map();
  for (const path of paths.filter((path) => /^skills\/principle-[^/]+\/SKILL\.md$/.test(path))) {
    const text = await readFile(join(source, path), "utf8");
    const title = text.match(/^# (.+)$/m)?.[1];
    if (!title) throw new Error(`Missing principle title: ${path}`);
    principlesByName.set(title.toLowerCase(), path);
    principlesByName.set(path.split("/")[1], path);
  }
  const writes = [];
  for (const path of paths) {
    const original = await readFile(join(source, path));
    const mode = (await stat(join(source, path))).mode & 0o777;
    const target = targetPath(path);
    let content = original;
    if (path.endsWith(".md")) {
      let text = relocateLinks(original.toString("utf8"), path, sources);
      if (executableInstruction(path)) {
        text = text.replaceAll("~/.cursor/rules/pstack-models.mdc", modelFile);
        text = text.replaceAll("`Task`", "`canvas_delegate`");
        text = text.replaceAll("Task tool", "canvas_delegate tool");
        text = text.replaceAll("`run_in_background: true`", '`completion: "followUp"`');
        text = text.replaceAll('`subagent_type: "poteto-agent"`', "the poteto-agent role in the brief");
        text = text.replaceAll("`subagent_type: generalPurpose`", "the general-purpose role in the brief");
        text = text.replaceAll('`subagent_type: "generalPurpose"`', "the general-purpose role in the brief");
        text = text.replaceAll("`subagent_type`", "role instructions");
        text = text.replaceAll("`readonly: true`", "a read-only scope in the brief");
        text = text.replaceAll("`readonly: false`", "an execution scope in the brief");
        text = text.replaceAll('`environment: "cloud"`', "`worktree: true`");
        text = text.replaceAll('`environment: "local"`', "the current project host");
        text = text.replaceAll("Cursor cloud agent", "isolated Canvas branch agent");
        text = text.replaceAll("Assume the VM dies.", "Assume the execution host or process dies.");
        text = text.replace(
          "When a worker must start from a non-default pushed branch, pass `cloud_base_branch`.",
          "When a worker must start from a non-default branch, name its branch and exact commit in the brief and establish that worktree baseline before running.",
        );
      }
      if (path === modePrefix + "SKILL.md") text = nativeEntry(text);
      if (path.startsWith(modePrefix) && path.endsWith(".md")) {
        text = linkPrinciples(text, path, principlesByName);
        if (path === modePrefix + "SKILL.md") {
          text = replaceRequired(
            text,
            "Each leaf is the **principle-<title>** skill, with the title in kebab case, hyphens kept and other punctuation dropped, unless the entry gives its name.",
            "Use each principle's linked SKILL.md below. These are sibling skills at ../principle-<name>/SKILL.md, not children of poteto-mode. Resolve the link against this file's directory before calling read.",
          );
        }
      }
      if (/^skills\/poteto-mode\/playbooks\/(bug-fix|feature|refactoring|perf-issue|hillclimb)\.md$/.test(path)) {
        const step = path.endsWith("refactoring.md")
          ? 6
          : path.endsWith("feature.md")
            ? 5
            : path.endsWith("hillclimb.md")
              ? 7
              : 4;
        text = text.replace(
          new RegExp(`^${step}\\. (.+)$`, "m"),
          (line) =>
            line +
            " Pixie runs this acceptance step through [Canvas completion](../SKILL.md#canvas-completion), using a separate verification branch before the final verdict.",
        );
      }
      if (path === "skills/setup-pstack/SKILL.md") {
        text = text.replace("an always-applied rule", "a model configuration skill");
        text = text.replace(
          "description: pstack per-role model choices (overrides skill defaults)\nalwaysApply: true",
          "name: pstack-models\ndescription: Per-role model choices for pstack branch agents.",
        );
        text = text.replace("with `alwaysApply: true`", "with the skill frontmatter shown below");
        text = text.replace(
          "Enumerate the model slugs you can pass to a `canvas_delegate` subagent in this session.",
          "Use canvas_inspect with include=[models] to enumerate the provider/modelId and thinkingLevel choices available for branch agents.",
        );
      }
      if (executableInstruction(path)) text = nativeInstructions(text, path);
      content = Buffer.from(await formatted(join(output, target), text));
    } else if (/\.(?:ts|mjs|json)$/.test(path)) {
      content = Buffer.from(await formatted(join(output, target), original.toString("utf8")));
    }
    writes.push({ path: target, source: path, original: sha256(original), mode, content, sha256: sha256(content) });
  }
  // Complete and validate the import before replacing the previous generated tree.
  if (
    writes.filter((file) => file.source.endsWith("/SKILL.md")).length !== 60 ||
    writes.filter((file) => file.source.startsWith(modePrefix + "playbooks/")).length !== 22
  )
    throw new Error("Expected all 60 skills and 22 playbooks");
  const directories = new Set(writes.map((file) => file.path.split("/")[0]));
  let owned = new Set();
  try {
    const previous = JSON.parse(await readFile(join(output, "poteto-mode", "SOURCE.json"), "utf8"));
    owned = new Set(previous.files.map((file) => file.path.split("/")[0]));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const directory of directories) {
    try {
      await stat(join(output, directory));
      if (!owned.has(directory)) throw new Error(`Refusing to overwrite unrelated skill: ${directory}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  for (const directory of directories) await rm(join(output, directory), { recursive: true, force: true });
  for (const file of writes) {
    await mkdir(dirname(join(output, file.path)), { recursive: true });
    await writeFile(join(output, file.path), file.content, { mode: file.mode });
  }
  const entry = await readFile(join(source, modePrefix, "SKILL.md"), "utf8");
  const principleSection = entry.slice(entry.indexOf("## Principles"), entry.indexOf("## Autonomy"));
  const principles = [...principleSection.matchAll(/^- \*\*([^*]+)\*\*/gm)].map((match) => match[1]);
  const manifest = { version: plugin.version, principles, files: writes.map(({ content: _content, ...file }) => file) };
  const provenance = join(output, "poteto-mode");
  await writeFile(
    join(provenance, "SOURCE.json"),
    await formatted(join(provenance, "SOURCE.json"), JSON.stringify(manifest)),
  );
  await writeFile(
    join(provenance, "SOURCE.md"),
    await formatted(
      join(provenance, "SOURCE.md"),
      `# Pstack source\n\nLauren Tan's pstack ${plugin.version}, from https://github.com/cursor/plugins/tree/main/pstack.\n\nAll ${writes.length} distributed files are retained, including 60 skills, 22 playbooks, agent roles, principles, scripts, references and fixtures. SOURCE.json records each source path, source digest, destination path relative to the bundled skills directory, and destination digest.\n\nThe complete poteto-mode entry is poteto-mode/SKILL.md. All other skills are its siblings, so the SDK discovers them individually. Local links follow the move. The entry uses Canvas branches, the available model registry and ordinary skill files. Role defaults, panel rules, principle triggers and playbook steps remain. The same-task continuation rule follows Pixie's branch identity. User instructions and host permissions govern external actions.\n\nRegenerate with \`node scripts/sync-pstack.mjs <installed-pstack-directory>\`. MIT license and copyright are in poteto-mode/LICENSE.\n`,
    ),
  );
  return manifest;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (!process.argv[2]) throw new Error("Usage: node scripts/sync-pstack.mjs <installed-pstack-directory>");
  const manifest = await syncPstack(process.argv[2]);
  console.log(`Restored ${manifest.files.length} pstack files, 60 skills and 22 playbooks`);
}
