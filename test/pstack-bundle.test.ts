import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { coreDir } from "../src/core/paths.js";
import { resolveBuiltinSkills } from "../src/core/agent/builtin-skills.js";
import { CANVAS_TOOLS } from "../src/shared/pixie-tools.js";
import { validateToolArguments } from "@earendil-works/pi-ai";

const skills = resolveBuiltinSkills(coreDir())[0]!;
const root = join(skills, "poteto-mode");
const manifest: {
  version: string;
  principles: string[];
  files: Array<{ path: string; source: string; original: string; sha256: string }>;
} = JSON.parse(readFileSync(join(root, "SOURCE.json"), "utf8"));

test("the complete pstack distribution is retained and matches the reproducible import", () => {
  assert.equal(manifest.version, "0.15.51");
  assert.equal(manifest.files.length, 629);
  assert.equal(new Set(manifest.files.map((file) => file.source)).size, manifest.files.length);
  assert.equal(new Set(manifest.files.map((file) => file.path)).size, manifest.files.length);
  assert.equal(manifest.files.filter((file) => file.source.endsWith("/SKILL.md")).length, 60);
  assert.equal(manifest.files.filter((file) => file.path.startsWith("poteto-mode/playbooks/")).length, 22);
  for (const file of manifest.files) {
    assert.match(file.original, /^[a-f0-9]{64}$/);
    const content = readFileSync(join(skills, file.path));
    assert.equal(createHash("sha256").update(content).digest("hex"), file.sha256, file.path);
  }
});

test("the entry retains all principle triggers and routes all playbooks and review roles", () => {
  const entry = readFileSync(join(root, "SKILL.md"), "utf8");
  for (const section of ["Non-negotiables", "Principles", "Autonomy", "Subagents", "Writing the reply", "Playbooks"])
    assert.ok(entry.includes(`## ${section}`), section);
  assert.equal(manifest.principles.length, 24);
  for (const principle of manifest.principles) assert.ok(entry.includes(`**${principle}**`), principle);
  for (const file of manifest.files.filter(
    (file) => file.source.startsWith("skills/principle-") && file.source.endsWith("/SKILL.md"),
  ))
    assert.ok(existsSync(join(skills, file.path)), file.path);
  for (const name of ["arena", "swarm", "interrogate", "setup-pstack", "figure-it-out", "no-comments"])
    assert.ok(existsSync(join(skills, name, "SKILL.md")), name);
  for (const role of ["poteto-agent", "comment-sicko"]) assert.ok(existsSync(join(root, "agents", `${role}.md`)), role);
  for (const role of ["arena runners", "arena cross-judge pool", "swarm workers", "interrogate reviewers"])
    assert.ok(readFileSync(join(skills, "setup-pstack", "SKILL.md"), "utf8").includes(role), role);
  assert.match(entry, /canvas_delegate/);
  assert.match(entry, /provider\/modelId/);
  assert.match(entry, /cross-vendor constraints/);
  assert.match(entry, /Continue the same development branch/);
});

test("executable instructions use host capabilities rather than Cursor-only tool fields and transcript paths", () => {
  for (const file of manifest.files.filter(
    (file) =>
      /^skills\/[^/]+\/SKILL\.md$/.test(file.source) ||
      /^skills\/poteto-mode\/(?:playbooks\/[^/]+|worker)\.md$/.test(file.source) ||
      /^agents\/[^/]+\.md$/.test(file.source),
  )) {
    const text = readFileSync(join(skills, file.path), "utf8");
    assert.doesNotMatch(text, /subagent_type\s*:|\btodolist\b|agent-transcripts\/|~\/\.cursor\/projects/, file.path);
    assert.doesNotMatch(text, /In Claude Code, read|Task subagent|every Task spawn/, file.path);
    assert.doesNotMatch(
      text,
      /omit (?:Task )?`model`|Use the `AskQuestion` tool|Use Cursor's built-in `create-skill`/,
      file.path,
    );
  }
});

test("orchestration skills route Pixie and Canvas workers through the same Canvas workflow", () => {
  const entry = readFileSync(join(root, "SKILL.md"), "utf8");
  assert.match(entry, /### Apply pstack on Canvas/);
  assert.match(entry, /Pixie runs the orchestration steps/);
  assert.match(entry, /Reading a skill does not make a delegated worker the orchestrator/);
  assert.match(entry, /Pixie delegates task execution to Canvas agents/);
  assert.match(entry, /Delegate investigation when information is missing/);
  assert.doesNotMatch(entry, /source-level review itself|read project context to plan/);
  assert.doesNotMatch(entry, /Review the diff and write your own summary/);
  for (const name of ["how", "arena", "swarm", "interrogate", "no-comments", "figure-it-out"]) {
    const file = join(skills, name, "SKILL.md");
    const text = readFileSync(file, "utf8");
    const link = text.match(/\[Canvas workflow\]\(([^)]+)#apply-pstack-on-canvas\)/);
    assert.ok(link, `${name} must route orchestration through the Canvas adapter`);
    assert.equal(resolve(dirname(file), link[1]!), join(root, "SKILL.md"));
  }
  const worker = readFileSync(join(root, "worker.md"), "utf8");
  assert.match(worker, /Pixie owns the overall workflow/);
  const role = readFileSync(join(root, "agents/poteto-agent.md"), "utf8");
  assert.match(role, /Pixie owns the playbook, phase checklist and Canvas delegations/);
});

test("Canvas workers bootstrap execution instructions without loading the orchestrator workflow", () => {
  const entry = readFileSync(join(root, "SKILL.md"), "utf8");
  const worker = readFileSync(join(root, "worker.md"), "utf8");
  const role = readFileSync(join(root, "agents/poteto-agent.md"), "utf8");
  const examples = [...entry.matchAll(/^```json\n([\s\S]*?)\n```/gm)].map((match) => JSON.parse(match[1]!));
  const rootBrief = examples.find((example) => example.arguments.canvasId && example.arguments.nodeId === null)
    .arguments.text;
  assert.match(rootBrief, /worker\.md/);
  assert.doesNotMatch(rootBrief, /SKILL\.md|entry instructions/);
  assert.doesNotMatch(entry, /Bootstrap worker\.md and this entry|load worker\.md and this entry in full/);
  assert.match(worker, /Load task-specific skills only when needed/);
  assert.match(worker, /read the role and skill files referenced in the brief before their relevant steps/);
  assert.doesNotMatch(worker, /SKILL\.md#apply-pstack-on-canvas/);
  assert.match(role, /\[worker instructions\]\(\.\.\/worker\.md\)/);
  assert.doesNotMatch(role, /full agent style|inline Principles index|full poteto-mode entry/);
});

test("documented delegation examples validate against the actual Canvas schema", () => {
  const entry = readFileSync(join(root, "SKILL.md"), "utf8");
  const examples = [...entry.matchAll(/^```json\n([\s\S]*?)\n```/gm)].map((match) => JSON.parse(match[1]!));
  assert.ok(examples.some((example) => example.arguments.canvasId && example.arguments.nodeId === null));
  assert.ok(examples.some((example) => example.arguments.nodeId && example.arguments.branch));
  const verification = examples.find((example) => example.arguments.nodeId && example.arguments.branch);
  assert.match(verification.arguments.text, /principle-prove-it-works\/SKILL\.md/);
  for (const example of examples) {
    const tool = CANVAS_TOOLS.find((tool) => tool.name === example.name);
    assert.ok(tool, example.name);
    validateToolArguments(tool, { type: "toolCall", id: "documentation-check", ...example });
  }
  const delegate = CANVAS_TOOLS.find((tool) => tool.name === "canvas_delegate")!;
  assert.throws(
    () =>
      validateToolArguments(delegate, {
        type: "toolCall",
        id: "old-cursor-field",
        name: delegate.name,
        arguments: {
          canvasId: "c",
          nodeId: "turn:existing",
          text: "Review comments",
          acceptance: "Report findings",
          subagent_type: "comment-sicko",
        },
      }),
    /subagent_type.*unknown field/,
  );
});

test("the SDK discovers every restored skill as an individual skill", async () => {
  const { loadSkillsFromDir } = await import("@earendil-works/pi-coding-agent");
  const loaded = loadSkillsFromDir({ dir: skills, source: "builtin" });
  const names = new Set(loaded.skills.map((skill) => skill.name));
  for (const file of manifest.files.filter((file) => file.source.endsWith("/SKILL.md")))
    assert.ok(names.has(file.path.split("/")[0]!), file.path);
});

test("principle links resolve to the distributed sibling skill files", () => {
  const entryPath = join(root, "SKILL.md");
  const entry = readFileSync(entryPath, "utf8");
  const section = entry.slice(entry.indexOf("## Principles"), entry.indexOf("## Autonomy"));
  const linked = new Set(
    [...section.matchAll(/\]\(([^)]+)\)/g)].map((match) => resolve(dirname(entryPath), match[1]!)),
  );
  for (const file of manifest.files.filter((file) => /^principle-[^/]+\/SKILL\.md$/.test(file.path))) {
    const path = join(skills, file.path);
    assert.ok(linked.has(path), `${file.path} must be reachable directly from the principle index`);
    assert.ok(readFileSync(path, "utf8").includes("\n# "), `${file.path} must contain the principle instructions`);
  }
});
