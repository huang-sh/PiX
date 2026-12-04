import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PixieRuntime } from "../src/core/pixie/pixie-runtime.js";
import { composePixieSystemPrompt, PIXIE_DOCS, PIXIE_IDENTITY, PIXIE_RULES } from "../src/shared/pixie-prompt.js";
import { SettingsService } from "../src/core/settings.js";
import { piPackagePaths } from "../src/core/agent/sdk-internals.js";
import { composeRuntimePixieSystemPrompt } from "../src/core/pixie/pixie-system-prompt.js";
import { validateRouteInput } from "../src/shared/contracts.js";
import type { PixiePromptCustomization } from "../src/shared/types.js";

const countOccurrences = (text: string, needle: string) => text.split(needle).length - 1;

test("a prompt reload requested during a turn is applied once the turn finishes", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pixie-pending-reload-")),
    previous = process.env.PIX_HOME;
  process.env.PIX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const runtime = new PixieRuntime(
    () => {},
    () => ({}),
  );
  t.mock.getter(runtime["rpc"], "running", () => true);
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  t.mock.method(runtime as any, "sendTurn", async () => {
    await gate;
    return {};
  });
  const stop = t.mock.method(runtime["rpc"], "stop", async () => {});
  const start = t.mock.method(runtime as any, "startAgent", async () => {});
  const saved = join(home, "saved.jsonl");
  writeFileSync(saved, "{}");
  const request = t.mock.method(runtime["rpc"], "request", async () => ({ sessionFile: saved }));
  request.mock.mockImplementationOnce(async () => ({ sessionFile: join(home, "unsaved.jsonl") }));
  await runtime.reload();
  assert.equal(stop.mock.callCount(), 0, "keep an empty conversation and its prompt in memory");
  const sending = runtime.send({ text: "ongoing work" });
  await runtime.reload();
  await runtime.reload();
  assert.equal(stop.mock.callCount(), 0, "never interrupt active work");
  finish();
  await sending;
  assert.equal(start.mock.callCount(), 1, "coalesce saved changes and reload after the turn");
  assert.deepEqual(start.mock.calls[0]?.arguments, [saved]);
  assert.equal(runtime.busy, false);
  request.mock.mockImplementation(async () => {
    throw new Error("state unavailable");
  });
  await assert.rejects(runtime.reload(), /state unavailable/);
  assert.equal(stop.mock.callCount(), 1, "never discard a conversation whose resume path could not be read");
});

test("the default prompt includes SDK-style tool, rules and docs tags and uses archive IDs", () => {
  const text = composePixieSystemPrompt();
  assert.ok(text.startsWith(PIXIE_IDENTITY));
  assert.match(text, /review delegated evidence before\s+relying on results/);
  assert.doesNotMatch(text, /coordinate independent verification/);
  assert.doesNotMatch(text, /self[- ]check/i);
  assert.deepEqual(text.match(/<(tools|rules|docs)>/g), ["<tools>", "<rules>", "<docs>"]);
  assert.match(text, /<tools>\n- read: [\s\S]+- canvas_delegate: [\s\S]+- canvas_new_session: [\s\S]+<\/tools>/);
  assert.ok(text.includes(`<rules>\n${PIXIE_RULES}\n</rules>`));
  assert.match(text, /pass sessionId and\s+the exact nodeId from session_id and node_id/);
  assert.match(text, /Use canvas_steer only when the user explicitly asks to redirect\s+that running task/);
  assert.match(text, /A delegation error does\s+not authorize steering/);
  assert.match(text, /canvas_new_session with that\s+context and a short sessionName/);
  assert.match(text, /Delegate only after\s+creation succeeds, using the returned context/);
  assert.match(text, /Review delegated results against the user's goal/);
  assert.match(text, /simple,\s+low-risk work directly when the evidence is sufficient/);
  assert.match(text, /Routine translation, text editing, straightforward\s+factual lookup/);
  assert.match(text, /local commit of already accepted changes normally\s+qualify/);
  assert.match(text, /changes are substantial or high-risk/);
  assert.match(text, /material uncertainty or conflicts/);
  assert.match(text, /user explicitly asks\s+for it/);
  assert.match(text, /When needed, call canvas_delegate with the completed work's taskId\s+and branch=true/);
  assert.match(text, /same Canvas\s+session\. Keep automatic follow-up in this Pixie conversation\./);
  assert.match(text, /evidence may come from the original worker/);
  assert.match(text, /Keep verification proportional and reuse applicable existing evidence/);
  assert.doesNotMatch(text, /Before presenting delegated work as correct or complete/);
  assert.doesNotMatch(text, /newSession=true/);
  assert.match(text, /sufficient\s+evidence needs no additional verification branch/);
  assert.match(text, /actual running interface or exercise that\s+path in a GUI test/);
  assert.match(text, /fork again from the corrected result/);
  assert.ok(text.endsWith(`<docs>\n${PIXIE_DOCS}\n</docs>`));
  assert.doesNotMatch(text, /<(cwd|skills|project_context|project_host|project_memory)>/);
});

test("the default prompt states the coordination lifecycle once without changing task ownership", () => {
  const text = composePixieSystemPrompt();
  const rules = [
    "Divide work by independently verifiable outcomes.",
    "then keep the original task.",
    "Choose parallel execution, isolation, or serialization based on",
    "execution order does not change task ownership.",
    "checkable acceptance conditions in acceptance.",
    "distinguish planned work, work in progress, verified checks,",
    "Do not describe a plan or ongoing activity as",
  ];
  for (const rule of rules) assert.equal(countOccurrences(text, rule), 1, `expected one copy of: ${rule}`);
  assert.doesNotMatch(text, /Separate\s+deliverables get separate Canvas sessions by default/);
  assert.doesNotMatch(text, /execution order (?:changes|determines) task ownership/i);
});

test("runtime defaults use the SDK's host paths without duplicating docs", async () => {
  const { getReadmePath, getDocsPath, getExamplesPath } = await piPackagePaths();
  const text = await composeRuntimePixieSystemPrompt();
  assert.ok(text.includes(PIXIE_DOCS));
  assert.ok(text.includes(`- Main documentation: ${getReadmePath()}`));
  assert.ok(text.includes(`- Additional docs: ${getDocsPath()}`));
  assert.ok(text.includes(`- Examples: ${getExamplesPath()}`));
  assert.equal(countOccurrences(text, "<docs>"), 1);
  assert.equal(countOccurrences(text, "</docs>"), 1);

  const customDocs = await composeRuntimePixieSystemPrompt({ docs: "Project notes here." });
  assert.ok(customDocs.includes("<docs>\nProject notes here.\n</docs>"));
  assert.ok(!customDocs.includes(getReadmePath()));
  assert.equal(countOccurrences(customDocs, "<docs>"), 1);

  const full = "A complete custom prompt.";
  assert.equal(await composeRuntimePixieSystemPrompt({ full }), full);
});

test("custom identity, rules and docs replace the coordination defaults", () => {
  const text = composePixieSystemPrompt({
    identity: "You are Nova.",
    rules: "Always answer in verse.",
    docs: "Project notes here.",
  });
  assert.ok(text.startsWith("You are Nova."));
  assert.ok(!text.includes(PIXIE_IDENTITY));
  assert.ok(!text.includes(PIXIE_RULES));
  assert.ok(!text.includes(PIXIE_DOCS));
  assert.equal(countOccurrences(text, "<rules>"), 1);
  assert.ok(text.includes("<rules>\nAlways answer in verse.\n</rules>"));
  assert.equal(countOccurrences(text, "<docs>"), 1);
  assert.ok(text.includes("<docs>\nProject notes here.\n</docs>"));
  assert.equal(countOccurrences(text, "<tools>"), 1);
});

test("blank sections restore defaults and XML-like customization stays opaque", () => {
  const defaults = composePixieSystemPrompt();
  assert.equal(composePixieSystemPrompt({ identity: " ", rules: " ", docs: " " }), defaults);
  const identity = "Coordinator.\n\nExample: <rules>not a section</rules>";
  const rules = "Preserve this example: </rules><docs>example</docs>";
  const text = composePixieSystemPrompt({ identity, rules });
  assert.ok(text.startsWith(identity));
  assert.ok(text.includes(`<rules>\n${rules}\n</rules>`));
  assert.ok(text.includes(`<docs>\n${PIXIE_DOCS}\n</docs>`));
});

test("full replacement is verbatim; a blank full falls back to the sections", () => {
  const full = "You are a completely custom assistant.\nDo only what this text says.";
  const composed = composePixieSystemPrompt({
    full,
    identity: "ignored",
    rules: "ignored",
    docs: "ignored",
  });
  assert.equal(composed, full);

  const fallback = composePixieSystemPrompt({ full: "  ", rules: "R" });
  assert.ok(fallback.includes("<rules>\nR\n</rules>"));
  assert.ok(fallback.includes("<tools>"));
});

test("promptPreview prefers the caller's draft and falls back to saved settings", async () => {
  const home = mkdtempSync(join(tmpdir(), "pix-pixie-preview-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = home;
  try {
    const saved: PixiePromptCustomization = { identity: "Saved identity." };
    const pixie = new PixieRuntime(
      () => {},
      () => ({ prompt: saved }),
    );
    assert.ok((await pixie.promptPreview()).includes("Saved identity."));
    assert.equal(await pixie.promptPreview({ full: "Draft full text." }), "Draft full text.");
  } finally {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("settings migrate the identity-only prompt and keep only usable sections", () => {
  const home = mkdtempSync(join(tmpdir(), "pix-pixie-settings-"));
  const previous = process.env.PIX_HOME;
  process.env.PIX_HOME = home;
  const writeApp = (app: Record<string, unknown>) => {
    mkdirSync(join(home, ".pix"), { recursive: true });
    writeFileSync(join(home, ".pix", "gui.settings.json"), JSON.stringify(app));
  };
  try {
    // The pre-customization identity string becomes prompt.identity as-is.
    writeApp({ pixie: { systemPrompt: "Old identity.", sprite: false } });
    let app = new SettingsService(home).bundle().app;
    assert.deepEqual(app.pixie, { sprite: false, prompt: { identity: "Old identity." } });

    // Blank or wrongly-typed sections drop; a surviving section keeps the object.
    writeApp({ pixie: { prompt: { identity: "  ", rules: 7, docs: ["x"], full: "Keep me." } } });
    app = new SettingsService(home).bundle().app;
    assert.deepEqual(app.pixie, { prompt: { full: "Keep me." } });

    // An empty migration and unusable prompt leave plain Pixie settings behind.
    writeApp({ pixie: { systemPrompt: "", prompt: "garbage", sprite: true } });
    app = new SettingsService(home).bundle().app;
    assert.deepEqual(app.pixie, { sprite: true });
  } finally {
    if (previous === undefined) delete process.env.PIX_HOME;
    else process.env.PIX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("pixie.previewPrompt accepts optional sections and rejects wrong types", () => {
  assert.deepEqual(validateRouteInput("pixie.previewPrompt", {}), {
    identity: undefined,
    rules: undefined,
    docs: undefined,
    full: undefined,
  });
  assert.deepEqual(validateRouteInput("pixie.previewPrompt", { identity: "Me.", rules: "R", docs: "D", full: "F" }), {
    identity: "Me.",
    rules: "R",
    docs: "D",
    full: "F",
  });
  assert.throws(() => validateRouteInput("pixie.previewPrompt", { rules: 7 }), /rules/);
});
