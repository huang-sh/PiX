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
selection and completion steps below belong to the coordinator.

### Choose the task target

1. For tracked work, use canvas_tasks and canvas_read to recover its latest taskId
   and state. Continue a settled development task with taskId and no branch flag.
2. For work the user asks to resume from history, read the index in project_memory
   and the relevant linked record. Use its session_id and exact node_id with
   canvas_delegate. Older records may supply sessionPath instead of sessionId.
   A missing archive or ambiguous match is a context gap to report, not a reason
   to replace the old task with a new session.
3. For a genuinely new independent task, use canvas_inspect to confirm the project,
   then canvas_new_session. Delegate with the returned context, omitting branch
   and nodeId for the first root agent. session:null means no session is open on
   the current canvas. It does not mean no historical session exists.
4. For independent review of a settled task, use its taskId with branch:true.
   Keep related workers and reviewers in that task's session. A Canvas branch is
   a logical agent. It neither creates a Git branch nor isolates project files.

### Run delegates

The first root delegation uses the context returned by canvas_new_session:

\`\`\`json
{"name":"canvas_delegate","arguments":{"context":"<new session context>","text":"Read <skill directory>/worker.md before anything else. Execute the assigned goal and return evidence.","acceptance":"Return the deliverable and actual check output.","completion":"followUp"}}
\`\`\`

Independent verification forks a settled development task:

\`\`\`json
{"name":"canvas_delegate","arguments":{"taskId":"<development taskId>","branch":true,"worktree":false,"text":"Read <skill directory>/worker.md before anything else. Follow the assigned read-only verification brief. Inspect the actual artifact and run the acceptance checks.","acceptance":"Return the observed check output and verdict.","completion":"followUp"}}
\`\`\`

- Continue the same work with its latest taskId, omitting branch and worktree.
  Queue details for a running agent with canvas_follow_up. Use canvas_steer only
  when the user explicitly asks to redirect the running task. Trials, competing
  candidates and independent reviewers get fresh branches.
- canvas_delegate accepts text, acceptance, taskId or context, branch, worktree,
  provider, modelId, thinkingLevel and completion. Use the actual tool schema.
  Agent types such as poteto-agent, generalPurpose and comment-sicko select the
  role instructions to put in text, not extra API parameters. Read
  [agents/poteto-agent.md](agents/poteto-agent.md) or
  [agents/comment-sicko.md](agents/comment-sicko.md) for those roles; a
  general-purpose worker uses [worker.md](worker.md) and its assigned brief.
  Resolve these links against this entry's directory, even after reading a role
  file. read opens files, not directories; use the linked paths without probing.
- Every kickoff carries worker.md and this entry's instructions. When the worker
  can read their paths on its host, use those paths. Otherwise read the files
  yourself and include their contents. Coordinator-only paths cannot be read on
  a remote project host. Workers needing children report the requests and settle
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
- Keep the active playbook, phase, development taskId, verification taskId and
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

When a delegate returns, read this entry and the active playbook before choosing
the next step. Recover the phase from the originating conversation and task brief.

- After code changes, a developer's passing-test report starts verification. It
  does not complete acceptance. Launch a new read-only verifier with canvas_delegate,
  using the development taskId, branch:true and completion:followUp. Include the
  original goal, current constraints, artifact location and acceptance commands.
  The verifier must run the checks and inspect the actual diff. Reading source or
  quoting the developer's output does not replace this branch.
- For an uncommitted fix, the verifier normally reads the same checkout with
  worktree:false after the developer settles. A new worktree starts from HEAD and
  would omit the fix unless the artifact is transferred explicitly.
- A verification failure returns to the original development taskId without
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
    "description: Pixie's complete engineering workflow. Select playbooks, apply principles, delegate branch agents and verify results.",
  );
  text = text.replace(/^In Claude Code,.*\n\n/m, "");
  text = text.replace("## Non-negotiables", canvasAgents + "## Non-negotiables");
  text = text.replace(
    '`completion: "followUp"`, agent mode (readonly strips MCP), file pointers not inlined context, and an explicit model per role, Project workers included.',
    '`completion: "followUp"`, role instructions in the brief, and an explicit available model per role. Give file pointers when the worker can read them on its host; otherwise include the required instructions. Read-only scope does not hide tools.',
  );
  text = replaceRequired(
    text,
    "**Fresh subagents by default.** Give a fix round, a follow-up, a retry, or the next queue item to a fresh subagent with the original brief, every later directive, and the prior agent's report and branch. Resume an existing subagent only when the work needs state that lives in it and is costly to move: its checkout, its uncommitted changes, or a process it still runs.",
    "**Fresh branches for independent work.** Give a new task, trial or independent review a fresh branch with the original brief, later directives and the relevant prior report. Continue the same development branch for its follow-ups and fixes, preserving its checkout, uncommitted changes and running processes.",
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
    "at the source_jsonl path identified by the project's project_memory record or tracked task evidence. Read that record to recover session_id and node_id; use canvas_read for a tracked task. If no matching trail is available, report the context gap without guessing another project's history",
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
      "1. Locate the prior trail through this project's project_memory indexes and linked source_jsonl records, or recover tracked work with canvas_tasks and canvas_read. A cloud-agent URL or pushed branch may also supply the trail. Recover session_id and node_id from the matching record. If it is unavailable, report the context gap without guessing another project's history.",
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
      if (path === "agents/poteto-agent.md") {
        text = replaceRequired(
          text,
          "With no path, before any other work, search `~/.cursor/plugins/` for a file whose path ends in `skills/poteto-mode/SKILL.md`. If more than one file matches, use the copy whose `.cursor-plugin/plugin.json` has the highest `version`. Your skill catalog hides this skill, so a missing catalog entry does not mean pstack is absent. If no such file exists, stop and tell your parent.",
          "If the parent supplies the entry instructions in the kickoff, follow them directly. Otherwise use the poteto-mode entry location supplied by its explicit invocation. If neither the instructions nor a readable entry is available on this host, stop and tell your parent.",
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
