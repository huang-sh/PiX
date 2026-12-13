---
name: cua-driver
description: Use Cua Driver for computer use on the local desktop. Inspect windows, click controls, type text, and verify results in macOS, Windows, or Linux apps through PiX Codemode.
---

# Cua Driver in PiX

Use the connected `cua-driver` server through Codemode. PiX manages the executable and connection. Keep this transport when the upstream guide offers a CLI alternative.

On first use, read the official SKILL.md from the running driver in Codemode. Reuse it for the rest of the session.

```js
const guide = await tools.mcp__cua_driver__get_guide({ topic: "overview" });
text(guide.content[0].text);
```

Use `await searchTools("get_window_state", { namespace: "cua-driver" })` to check a tool's arguments. Call tools as `tools.mcp__cua_driver__<name>`. For screenshots, pass the returned image block to `image(block)`.

Load only the guidance needed for the task. The same `get_guide` call accepts `drag`, `browser`, `permissions`, `batching` and `menus`. Resolve links such as `WORKFLOW.md` against the driver's MCP resources. This Codemode call reads the beginning of the workflow guide.

```js
const doc = await tools.read_mcp_resource({ server: "cua-driver", uri: "skill://cua-driver/WORKFLOW.md" });
text(doc.contents[0].text.slice(0, 2000));
```

Stay on the requested window and verify the result from fresh state. If an Electron text field refuses background typing, check its value first, then try `set_value` with a fresh element token. Ask before taking foreground control or requesting new system permissions.
