import test from "node:test";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import * as sdk from "../src/core/agent/sdk-internals.js";

test("SDK internal adapters resolve packaged files and required exports", async () => {
  // The SDK does not export these members from its entry, so a path that
  // moved or a function that was renamed only shows up where it is used.
  // Checking imports and packaged files here catches changes at the adapter boundary.
  const files = { piCliEntry: sdk.piCliEntry, piChangelog: sdk.piChangelog };
  const operations = {
    testMcpConnection: sdk.testMcpConnection,
    loginMcpServer: sdk.loginMcpServer,
    logoutMcpServer: sdk.logoutMcpServer,
  };
  const loaders = {
    mcpConfigSdk: { loadMcpConfig: "function", validateMcpServerConfig: "function" },
    piCliArgumentParser: { parseArgs: "function" },
    piSlashCommands: { BUILTIN_SLASH_COMMANDS: "array" },
    piSettingsSchema: { SettingsSchema: "object" },
    piSessionSharing: { shareSession: "function" },
    piBugReporting: { reportBug: "function" },
    piKeybindings: { KeybindingsManager: "function" },
    piSettingsSdk: { FileSettingsStorage: "function", SettingsManager: "function" },
    settingsDiagnostics: { collectSettingsDiagnostics: "function" },
    projectTrustPolicy: { resolveProjectTrusted: "function" },
    sessionHtmlExporter: { exportSessionToHtml: "function" },
    contextEntryProjector: { projectContextEntry: "function" },
    compactionFileOps: {
      createFileOps: "function",
      extractFileOpsFromMessage: "function",
      computeFileLists: "function",
      formatFileOperations: "function",
    },
    toolPathUtils: { resolveToCwd: "function" },
    piPackagePaths: { getReadmePath: "function", getDocsPath: "function", getExamplesPath: "function" },
    systemPromptBuilder: {
      buildSystemPromptSections: "function",
      buildSystemPromptState: "function",
      buildSystemPrompt: "function",
    },
  } as const;
  assert.deepEqual(
    Object.keys(sdk).sort(),
    [...Object.keys(loaders), ...Object.keys(files), ...Object.keys(operations)].sort(),
    "every SDK-internal adapter belongs in this checklist",
  );
  for (const operation of Object.values(operations)) assert.equal(typeof operation, "function");
  for (const [name, resolve] of Object.entries(files)) {
    const url = resolve();
    assert.equal(url.protocol, "file:", `${name}: the SDK resource must be a file URL`);
    assert.ok((await stat(url)).isFile(), `${name}: the SDK resource must be a regular file`);
  }
  for (const loader of Object.keys(loaders) as (keyof typeof loaders)[]) {
    const module = (await sdk[loader]()) as Record<string, unknown>;
    for (const [member, expected] of Object.entries(loaders[loader])) {
      const value = module[member];
      const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
      assert.equal(actual, expected, `${loader}: the SDK module must export ${member} as ${expected}`);
    }
  }
});
