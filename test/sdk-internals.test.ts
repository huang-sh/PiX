import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as sdk from "../src/core/agent/sdk-internals.js";

test("every SDK module behind the package entry still exports what PiX loads from it", async () => {
  // The SDK does not export these members from its entry, so a path that
  // moved or a function that was renamed only shows up where it is used.
  // Loading each one here turns an SDK upgrade into a single named failure.
  const loaders = {
    piCliArgumentParser: ["parseArgs"],
    piSlashCommands: ["BUILTIN_SLASH_COMMANDS"],
    piSettingsSchema: ["SettingsSchema"],
    piSessionSharing: ["shareSession"],
    piBugReporting: ["reportBug"],
    piKeybindings: ["KeybindingsManager"],
    piSettingsSdk: ["FileSettingsStorage", "SettingsManager"],
    settingsDiagnostics: ["collectSettingsDiagnostics"],
    projectTrustPolicy: ["resolveProjectTrusted"],
    sessionHtmlExporter: ["exportSessionToHtml"],
    contextEntryProjector: ["projectContextEntry"],
    compactionFileOps: ["createFileOps", "extractFileOpsFromMessage", "computeFileLists", "formatFileOperations"],
    toolPathUtils: ["resolveToCwd"],
    piPackagePaths: ["getReadmePath", "getDocsPath", "getExamplesPath"],
    systemPromptBuilder: ["buildSystemPromptSections", "buildSystemPromptState", "buildSystemPrompt"],
  } as const;
  assert.deepEqual(
    Object.keys(sdk).sort(),
    [...Object.keys(loaders), "piCliEntry", "piChangelog"].sort(),
    "every SDK-internal loader belongs in this checklist",
  );
  for (const loader of Object.keys(loaders) as (keyof typeof loaders)[]) {
    const module = (await sdk[loader]()) as Record<string, unknown>;
    for (const member of loaders[loader]) {
      const expectedType = member === "SettingsSchema" || member === "BUILTIN_SLASH_COMMANDS" ? "object" : "function";
      assert.equal(typeof module[member], expectedType, `${loader}: the SDK module no longer exports ${member}`);
    }
  }
  assert.ok(Array.isArray((await sdk.piSlashCommands()).BUILTIN_SLASH_COMMANDS));
  for (const path of [sdk.piCliEntry(), sdk.piChangelog()])
    assert.ok(existsSync(path), `the SDK no longer ships ${path.href}`);
});
