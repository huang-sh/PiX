import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSkillControls, loadPiSdk, sessionServicesOptions } from "../src/core/agent/pi-sdk.js";
import { setSkillInvocation } from "../src/core/agent/skill-preferences.js";
import { resolvePixieSkillPolicy } from "../src/shared/pixie-settings.js";
import type { RuntimeSkill } from "../src/shared/types.js";

test("skills default on, with shared user files and independent invocation preferences for each role", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pix-skill-owner-"));
  const previous = { PIX_HOME: process.env.PIX_HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  process.env.PIX_HOME = root;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(resolvePixieSkillPolicy(), { enabled: true });
  assert.deepEqual(resolvePixieSkillPolicy({ skills: { enabled: false } }), { enabled: false });
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const canvas = await createSkillControls("canvas", cwd);
  const pixie = await createSkillControls("pixie", cwd);
  const list = async (controls: typeof canvas): Promise<RuntimeSkill[]> => {
    const result = await controls.run({ action: "getSkills", reload: true });
    assert.ok(Array.isArray(result));
    return result;
  };
  const create = {
    action: "createSkill",
    scope: "user",
    name: "owned-guide",
    description: "Owned guide",
    body: "Canvas instructions",
    disableModelInvocation: false,
  } as const;
  await canvas.run(create);
  assert.ok((await list(canvas)).some((skill) => skill.name === "owned-guide"));
  assert.ok((await list(pixie)).some((skill) => skill.name === "owned-guide"));
  const own = (await list(pixie)).find((skill) => skill.name === "owned-guide");
  assert.ok(own);
  const other = (await list(canvas)).find((skill) => skill.name === "owned-guide");
  assert.ok(other);
  assert.equal(own.path, other.path);
  assert.equal(own.scope, "user");
  assert.equal(own.editable, true);
  await pixie.run({
    action: "updateSkill",
    path: own.path,
    name: own.name,
    description: own.description,
    body: "Updated Pixie instructions",
    disableModelInvocation: true,
  });
  assert.match(readFileSync(other.path, "utf8"), /Updated Pixie instructions/);
  assert.equal((await list(pixie)).find((skill) => skill.name === "owned-guide")?.disableModelInvocation, true);
  assert.equal((await list(canvas)).find((skill) => skill.name === "owned-guide")?.disableModelInvocation, false);
  assert.ok(!readFileSync(other.path, "utf8").includes("disable-model-invocation"));
  await assert.rejects(pixie.run({ ...create, scope: "project" }), /Open a project/);
  const builtin = (await list(pixie)).find((skill) => skill.name === "architect");
  assert.ok(builtin);
  await pixie.run({ action: "setSkillManualOnly", path: builtin.path, manualOnly: false });
  assert.equal((await list(pixie)).find((skill) => skill.name === "architect")?.disableModelInvocation, false);
  assert.equal((await list(canvas)).find((skill) => skill.name === "architect")?.disableModelInvocation, true);
  await pixie.run({ action: "deleteSkill", path: own.path });
  assert.ok(!(await list(canvas)).some((skill) => skill.name === "owned-guide"));
  assert.ok(!(await list(pixie)).some((skill) => skill.name === "owned-guide"));

  await Promise.all([setSkillInvocation("parallel-a", true), setSkillInvocation("parallel-b", false)]);
  const preferences = JSON.parse(readFileSync(join(root, ".pix", "skill-overrides.json"), "utf8"));
  assert.equal(preferences["parallel-a"], true);
  assert.equal(preferences["parallel-b"], false);

  // Exercise the real registered model tools for both roles without an external provider.
  const pi = await loadPiSdk(join(root, ".pix", "agent"));
  for (const owner of ["pixie", "canvas"] as const) {
    const services = await pi.createAgentSessionServices(
      sessionServicesOptions(pi, cwd, join(root, ".pix", "agent"), async () => {}, true, { skillOwner: owner }),
    );
    const extension = services.resourceLoader
      .getExtensions()
      .extensions.find((item: { tools: Map<string, unknown> }) => item.tools.has("skill_manage"));
    const tool = extension?.tools.get("skill_manage")?.definition;
    assert.ok(tool);
    const result = await tool.execute("owned-create", { ...create, name: `from-${owner}-tool` }, undefined, undefined, {
      isProjectTrusted: () => true,
    });
    assert.ok(result.content[0].text.includes("SKILL.md"));
    assert.ok((await list(owner === "pixie" ? pixie : canvas)).some((skill) => skill.name === `from-${owner}-tool`));
    assert.ok((await list(owner === "pixie" ? canvas : pixie)).some((skill) => skill.name === `from-${owner}-tool`));
    const created = (await list(owner === "pixie" ? pixie : canvas)).find(
      (skill) => skill.name === `from-${owner}-tool`,
    );
    assert.ok(created);
    await tool.execute(
      "owned-preference",
      { action: "setSkillManualOnly", path: created.path, manualOnly: true },
      undefined,
      undefined,
      { isProjectTrusted: () => true },
    );
    assert.equal(
      (await list(owner === "pixie" ? pixie : canvas)).find((skill) => skill.name === created.name)
        ?.disableModelInvocation,
      true,
    );
    assert.equal(
      (await list(owner === "pixie" ? canvas : pixie)).find((skill) => skill.name === created.name)
        ?.disableModelInvocation,
      false,
    );
  }
});
