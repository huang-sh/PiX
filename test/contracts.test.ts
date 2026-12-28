import test from "node:test";
import assert from "node:assert/strict";
import { customModelInput, validateRouteInput } from "../src/shared/contracts.js";

test("CLI exports, imports and local auth refresh preserve their inputs", () => {
  const control = (input: unknown) => validateRouteInput("agent.control", input);
  assert.deepEqual(control({ action: "exportJsonl", outputPath: "/tmp/named export.jsonl" }), {
    action: "exportJsonl",
    outputPath: "/tmp/named export.jsonl",
  });
  assert.deepEqual(control({ action: "refreshModels", allowNetwork: false }), {
    action: "refreshModels",
    allowNetwork: false,
  });
  assert.throws(() => control({ action: "refreshModels", allowNetwork: "false" }));
  assert.deepEqual(validateRouteInput("session.import", undefined), {});
  assert.deepEqual(validateRouteInput("session.import", { path: "/tmp/import.jsonl" }), { path: "/tmp/import.jsonl" });
  assert.throws(() => validateRouteInput("session.import", { path: 12 }));
});

test("memory reads validate paths and preserve SDK pagination", () => {
  assert.deepEqual(validateRouteInput("memory.read", { path: "/remote/index.md", offset: 2001, limit: 100 }), {
    path: "/remote/index.md",
    offset: 2001,
    limit: 100,
  });
  assert.throws(() => validateRouteInput("memory.read", { path: "" }), /path/);
  assert.throws(() => validateRouteInput("memory.read", { path: "/remote/index.md", offset: "2" }), /offset/);
  assert.throws(() => validateRouteInput("memory.read", { path: "/remote/index.md", limit: Infinity }), /limit/);
});

test("layout save validates the persisted workbench shape", () => {
  const layout = {
    version: 1,
    navigatorPinned: true,
    branchOrders: {
      "D:\\p\\s.jsonl": [
        ["turn:a", 2],
        ["turn:b", 1],
      ],
    },
    chatPinWidth: { from: 400, to: 640 },
    pixieSprite: { left: 240, top: 120 },
    pixieSize: { width: 740, height: 500 },
    widths: { navigator: 240, chat: 480, content: 800.5, settings: 360 },
    collapsed: { navigator: false, chat: false, content: true },
    minimap: true,
    utility: { open: true, collapsed: false, height: 220, activeTab: "terminal" },
  };
  assert.deepEqual(validateRouteInput("layout.save", { layout }), { layout });
  const withPixieWidth = { ...layout, widths: { ...layout.widths, pixie: 520 } };
  assert.deepEqual(validateRouteInput("layout.save", { layout: withPixieWidth }), { layout: withPixieWidth });
  for (const pixie of [0, -1, Number.NaN, Infinity])
    assert.throws(
      () => validateRouteInput("layout.save", { layout: { ...layout, widths: { ...layout.widths, pixie } } }),
      /widths\.pixie/,
    );
  const withSidebarWidth = { ...layout, widths: { ...layout.widths, pixieSession: 312 } };
  assert.deepEqual(validateRouteInput("layout.save", { layout: withSidebarWidth }), { layout: withSidebarWidth });
  for (const pixieSession of [0, -1, Number.NaN, Infinity])
    assert.throws(
      () => validateRouteInput("layout.save", { layout: { ...layout, widths: { ...layout.widths, pixieSession } } }),
      /widths\.pixieSession/,
    );
  assert.deepEqual(validateRouteInput("layout.save", { layout: { ...layout, pixieSize: null } }), {
    layout: { ...layout, pixieSize: null },
  });
  assert.throws(
    () => validateRouteInput("layout.save", { layout: { ...layout, pixieSize: { width: 0, height: 500 } } }),
    /pixieSize/,
  );
  assert.throws(() => validateRouteInput("layout.save", { layout: { ...layout, minimap: "yes" } }), /minimap/);
  assert.throws(
    () =>
      validateRouteInput("layout.save", {
        layout: { ...layout, widths: { ...layout.widths, chat: Number.NaN } },
      }),
    /widths\.chat/,
  );
  assert.throws(
    () =>
      validateRouteInput("layout.save", {
        layout: { ...layout, utility: { ...layout.utility, activeTab: "nope" } },
      }),
    /activeTab/,
  );
  assert.throws(
    () =>
      validateRouteInput("layout.save", {
        layout: { ...layout, branchOrders: { "D:\\p\\s.jsonl": [["turn:a"]] } },
      }),
    /branchOrders/,
  );
  assert.throws(
    () =>
      validateRouteInput("layout.save", {
        layout: { ...layout, pixieSprite: { left: Number.NaN, top: 120 } },
      }),
    /pixieSprite\.left/,
  );
  assert.throws(() => validateRouteInput("layout.save", { layout: {} }), /widths/);
});
test("custom model input is validated standalone for models.json writes", () => {
  const input = {
    provider: "openrouter",
    modelId: "gpt-x",
    name: " GPT X ",
    baseUrl: "https://api.example.com/v1",
    api: "openai-completions",
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: true,
    imageInput: false,
  };
  assert.deepEqual(customModelInput(input), { ...input, name: "GPT X", apiKey: undefined });
  assert.throws(() => customModelInput({ ...input, api: "carrier-pigeon" }), /API/);
  assert.throws(() => customModelInput({ ...input, provider: "../evil" }), /provider/i);
  assert.throws(() => customModelInput({ ...input, baseUrl: "ftp://x" }), /HTTP/);
});
test("node deletion preserves its target across IPC and rejects missing identifiers", () => {
  const input = { action: "deleteNode", nodeId: "turn:b", graphId: "D:\\project\\session.jsonl" };
  assert.deepEqual(validateRouteInput("agent.control", input), input);
  for (const field of ["nodeId", "graphId"])
    for (const value of [undefined, null, "", " ", 123])
      assert.throws(() => validateRouteInput("agent.control", { ...input, [field]: value }), new RegExp(field));
});
test("validates route inputs", () =>
  assert.deepEqual(validateRouteInput("workspace.read", { path: "src/a.ts" }), {
    path: "src/a.ts",
  }));
test("contextual workspace paths require a source session and entry", () => {
  const input = { session: "/sessions/one.jsonl", entryId: "branch:answer", path: "src/a.ts" };
  assert.deepEqual(validateRouteInput("workspace.resolvePath", input), input);
  for (const field of ["session", "entryId", "path"])
    for (const value of [undefined, "", " ", 123])
      assert.throws(() => validateRouteInput("workspace.resolvePath", { ...input, [field]: value }), new RegExp(field));
});
test("rejects malformed inputs", () => assert.throws(() => validateRouteInput("session.open", { path: "" })));
test("clearing all Pixie history requires explicit confirmation to skip the native prompt", () => {
  for (const value of [undefined, {}, { confirmed: false }, { confirmed: "yes" }])
    assert.deepEqual(validateRouteInput("pixie.clearHistory", value), {});
  assert.deepEqual(validateRouteInput("pixie.clearHistory", { confirmed: true }), { confirmed: true });
});
test("Pixie conversation routes name one saved conversation", () => {
  assert.deepEqual(validateRouteInput("pixie.rename", { path: "/s.jsonl", name: "Plans" }), {
    path: "/s.jsonl",
    name: "Plans",
  });
  for (const name of [undefined, "", " ", "\n"])
    assert.throws(() => validateRouteInput("pixie.rename", { path: "/s.jsonl", name }), /name/);
  const deletion = { path: "/s.jsonl", confirmed: true, deleteToken: "listed-version" };
  assert.deepEqual(validateRouteInput("pixie.delete", deletion), deletion);
  for (const deleteToken of [undefined, null, "", " ", 1])
    assert.throws(() => validateRouteInput("pixie.delete", { ...deletion, deleteToken }), /deleteToken/);
  assert.deepEqual(validateRouteInput("pixie.delete", { path: "/s.jsonl", confirmed: "yes" }), { path: "/s.jsonl" });
  assert.throws(() => validateRouteInput("pixie.delete", { path: "" }), /path/);
  // The workspace itself, or one conversation inside it.
  assert.deepEqual(validateRouteInput("pixie.reveal", undefined), { path: undefined });
  assert.deepEqual(validateRouteInput("pixie.reveal", { path: "/s.jsonl" }), { path: "/s.jsonl" });
});
test("session stop targets one session file", () => {
  const targeted = { path: "/same/path.jsonl", projectId: "ssh:host:/project" };
  assert.deepEqual(validateRouteInput("session.stop", targeted), targeted);
  assert.throws(() => validateRouteInput("session.stop", { ...targeted, projectId: "" }));
  assert.deepEqual(validateRouteInput("session.stop", { path: "D:/p/.pi/sessions/s.jsonl" }), {
    path: "D:/p/.pi/sessions/s.jsonl",
  });
  assert.throws(() => validateRouteInput("session.stop", { path: "" }));
  assert.throws(() => validateRouteInput("session.stop", {}));
});
test("rejects unsafe external protocols", () =>
  assert.throws(() => validateRouteInput("app.openExternal", { url: "file:///tmp/pix" })));
test("file links retain the raw href so decoding cannot erase URL semantics", () => {
  const href = "file:///Downloads/%E4%B8%AD%E6%96%87%20report%3A12.docx";
  assert.deepEqual(validateRouteInput("app.openFileLink", { href }), { href });
  assert.throws(() => validateRouteInput("app.openFileLink", { path: "/report.docx" }), /href/);
  assert.deepEqual(validateRouteInput("app.openPath", { path: "report:12", lineSuffix: true }), { path: "report:12" });
});
test("validates WSL connection input", () => {
  assert.deepEqual(
    validateRouteInput("wsl.connect", {
      distro: "Ubuntu-24.04",
      cwd: "/home/pix/project",
    }),
    { distro: "Ubuntu-24.04", cwd: "/home/pix/project" },
  );
  assert.throws(() => validateRouteInput("wsl.connect", { distro: "", cwd: "/tmp" }));
});
test("validates SSH connection input", () => {
  assert.deepEqual(
    validateRouteInput("ssh.connect", {
      host: "user@example.org",
      cwd: "/home/user/project",
    }),
    { host: "user@example.org", cwd: "/home/user/project" },
  );
  assert.throws(() => validateRouteInput("ssh.connect", { host: "", cwd: "/tmp" }));
});
test("validates remote directory operations", () => {
  assert.deepEqual(validateRouteInput("workspace.directories", { path: "/data/project" }), { path: "/data/project" });
  assert.deepEqual(validateRouteInput("remote.openProject", { path: "/data/project" }), { path: "/data/project" });
  assert.throws(() => validateRouteInput("workspace.open", { path: "" }));
});

test("validates saved project operations", () => {
  assert.deepEqual(validateRouteInput("app.openProject", { id: "local:D:/PiX" }), {
    id: "local:D:/PiX",
  });
  assert.deepEqual(validateRouteInput("app.forgetProject", { id: "ssh:host:/project" }), {
    id: "ssh:host:/project",
  });
});
test("validates interactive terminal operations", () => {
  assert.deepEqual(validateRouteInput("terminal.create", { cols: 80, rows: 24 }), { cols: 80, rows: 24 });
  assert.deepEqual(validateRouteInput("terminal.write", { id: "terminal", data: "pwd\r" }), {
    id: "terminal",
    data: "pwd\r",
  });
  assert.throws(() => validateRouteInput("terminal.resize", { id: "terminal", cols: 0, rows: 24 }));
});
test("validates persistent model and API key actions", () => {
  assert.deepEqual(
    validateRouteInput("settings.update", {
      scope: "global",
      patch: { modelThinkingLevels: {} },
    }),
    { scope: "global", patch: { modelThinkingLevels: {} } },
  );
  assert.deepEqual(
    validateRouteInput("agent.control", {
      action: "setModel",
      provider: "openai",
      modelId: "gpt-5.6",
      persist: true,
    }),
    { action: "setModel", provider: "openai", modelId: "gpt-5.6", persist: true },
  );
  assert.deepEqual(
    validateRouteInput("agent.control", {
      action: "loginApiKey",
      provider: "openai",
      apiKey: "secret",
    }),
    { action: "loginApiKey", provider: "openai", apiKey: "secret" },
  );
  assert.deepEqual(
    validateRouteInput("agent.control", {
      action: "loginOAuth",
      provider: "openai-codex",
      method: "device-code",
    }),
    { action: "loginOAuth", provider: "openai-codex", method: "device-code" },
  );
});

test("extension installs and removals are limited to recommended sources", () => {
  for (const action of ["installExtension", "removeExtension"] as const) {
    assert.deepEqual(validateRouteInput("agent.control", { action, source: "npm:pi-web-access" }), {
      action,
      source: "npm:pi-web-access",
    });
    for (const source of [
      "",
      "npm:not-recommended",
      "git:github.com/user/repo",
      "./local",
      "npm:pi-web-access; rm -rf /",
    ])
      assert.throws(() => validateRouteInput("agent.control", { action, source }));
  }
});

test("node export preserves and validates the chosen direction across IPC", () => {
  for (const direction of ["ancestors", "descendants"] as const) {
    const input = { action: "exportBranchSession", nodeId: "turn:b", graphId: "/session.jsonl", direction };
    assert.deepEqual(validateRouteInput("agent.control", input), input);
  }
  assert.throws(
    () =>
      validateRouteInput("agent.control", {
        action: "exportBranchSession",
        nodeId: "turn:b",
        graphId: "/session.jsonl",
        direction: "sideways",
      }),
    /Invalid export direction/,
  );
});

test("explicit branch intent survives IPC and rejects non-boolean flags", () => {
  const input = {
    action: "promptAt",
    requestId: "branch-intent",
    nodeId: "turn:root",
    text: "branch",
    forceFork: true,
  };
  assert.equal((validateRouteInput("agent.control", input) as { forceFork?: boolean }).forceFork, true);
  assert.throws(() => validateRouteInput("agent.control", { ...input, forceFork: "true" }), /forceFork/);
});

test("root admission preserves the empty-session requirement across the wire", () => {
  const input = { action: "promptAt", requestId: "first-root", nodeId: null, text: "root", requireEmptySession: true };
  assert.equal(
    (validateRouteInput("agent.control", input) as { requireEmptySession?: boolean }).requireEmptySession,
    true,
  );
  assert.throws(
    () => validateRouteInput("agent.control", { ...input, requireEmptySession: "true" }),
    /requireEmptySession/,
  );
});

test("conversation summary switch validates host scope and boolean values", () => {
  for (const enabled of [true, false, null]) {
    const input = { scope: "global", patch: { conversationArchive: { enabled } } };
    assert.deepEqual(validateRouteInput("settings.update", input), input);
  }
  assert.throws(
    () =>
      validateRouteInput("settings.update", { scope: "global", patch: { conversationArchive: { enabled: "false" } } }),
    /must be boolean/,
  );
  assert.throws(
    () =>
      validateRouteInput("settings.update", { scope: "project", patch: { conversationArchive: { enabled: false } } }),
    /global setting/,
  );
});

test("conversation summary model validates selectors and supports removal", () => {
  for (const model of ["session", "provider/model", "provider/org/model", null]) {
    const input = { scope: "global", patch: { conversationArchive: { model } } };
    assert.deepEqual(validateRouteInput("settings.update", input), input);
  }
  for (const model of [false, 42, "", "model", "/model", "provider/", "provider/model name"]) {
    assert.throws(
      () =>
        validateRouteInput("settings.update", {
          scope: "global",
          patch: { conversationArchive: { model } },
        }),
      /conversationArchive.model/,
    );
  }
});

test("graphLayout routes validate per-session persisted canvas layout payloads", () => {
  const target = { projectId: "ssh:devbox:/srv/app", sessionPath: "/srv/app/s1.jsonl" };
  assert.deepEqual(validateRouteInput("graphLayout.get", target), target);
  assert.deepEqual(validateRouteInput("graphLayout.delete", target), target);
  assert.throws(() => validateRouteInput("graphLayout.get", { projectId: "", sessionPath: "/a" }), /projectId/);

  const layout = {
    version: 1 as const,
    sessionId: "sess-1",
    nodes: {
      "turn:a": { x: 100, y: 200 },
      "turn:b": { x: 300.5, y: 400.25, branch: true },
    },
    viewports: {
      canvas: { x: -50, y: 25, zoom: 0.9 },
      pixie: { x: 10, y: 20, zoom: 0.6 },
    },
    focusedNode: "turn:b",
  };
  assert.deepEqual(validateRouteInput("graphLayout.save", { ...target, layout }), {
    ...target,
    layout,
  });

  assert.throws(
    () => validateRouteInput("graphLayout.save", { ...target, layout: { version: 2 } }),
    /graphLayout\.version/,
  );
  assert.throws(
    () =>
      validateRouteInput("graphLayout.save", {
        ...target,
        layout: { version: 1, nodes: { "draft:root": { x: 1, y: 2 } } },
      }),
    /Invalid graphLayout node id/,
  );
  assert.throws(
    () =>
      validateRouteInput("graphLayout.save", {
        ...target,
        layout: { version: 1, nodes: { "pending:run1": { x: 1, y: 2 } } },
      }),
    /Invalid graphLayout node id/,
  );
  assert.throws(
    () =>
      validateRouteInput("graphLayout.save", {
        ...target,
        layout: { version: 1, nodes: { "turn:a": { x: Number.NaN, y: 2 } } },
      }),
    /nodes\.turn:a\.x/,
  );
  assert.throws(
    () =>
      validateRouteInput("graphLayout.save", {
        ...target,
        layout: { version: 1, viewports: { canvas: { x: 0, y: 0, zoom: 0 } } },
      }),
    /zoom must be positive/,
  );
  assert.throws(
    () =>
      validateRouteInput("graphLayout.save", {
        ...target,
        layout: { version: 1, focusedNode: "pending:run1" },
      }),
    /Invalid focusedNode/,
  );
});
