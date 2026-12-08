import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { PiRuntime } from "../src/core/agent/pi-runtime.js";
import { sessionModifiedAt } from "../src/core/graph/graph-files.js";
import {
  projectSession,
  SNAPSHOT_TURN_LIMIT,
  SNAPSHOT_WINDOW_BYTES,
  summarizeSession,
  windowEntries,
} from "../src/shared/session.js";
import type { RawSessionEntry } from "../src/shared/types.js";
import { buildSession, writeSession } from "./perf-corpus.js";

for (const turns of [100, 1000, 4000])
  test(`SDK append and invalidation match a cold projection at ${turns} turns`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pix-append-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "session.jsonl");
    writeSession(file, buildSession(turns, dir, "judge"));
    const manager = SessionManager.open(file, dir);
    const session = { sessionManager: manager, sessionId: "judge", sessionFile: file };
    const runtime = new PiRuntime(
      dir,
      dir,
      () => {},
      async () => {},
    );
    runtime.runtime = { session };
    function check(step: string) {
      const snap = runtime.snapshot();
      // No object or weak-map caches shared between the reference and the subject.
      const entries = structuredClone(manager.getEntries()) as unknown as RawSessionEntry[];
      const leaf = manager.getLeafId();
      const full = projectSession(entries, leaf);
      const page = windowEntries(entries, leaf, SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES);
      const ids = new Set(page.entries.map((e) => e.id));
      assert.deepStrictEqual(runtime["projectionCache"]!.history.projection, full, step + ": full");
      assert.deepStrictEqual(
        snap,
        {
          session: {
            ...summarizeSession(
              file,
              manager.getHeader() as unknown as Record<string, unknown>,
              entries,
              sessionModifiedAt(file, entries.at(-1)!.timestamp),
            ),
            id: session.sessionId,
            name: manager.getSessionName(),
            cwd: manager.getCwd(),
          },
          entries: [...page.entries, ...entries.filter((e) => e.type === "compaction" && !ids.has(e.id))],
          projection: {
            ...full,
            messages: full.messages.filter((m) => ids.has(m.entryId)),
            ...(page.hasEarlier ? { messagesHasEarlier: true } : {}),
          },
          runtime: runtime.state(),
        },
        step + ": snapshot",
      );
    }
    check("open");
    const prior = runtime.snapshot().projection;
    const priorLeaf = prior.leafId;
    const send = (text: string) => manager.appendMessage({ role: "user", content: text, timestamp: 1 });
    const prompt = send("append");
    check("user shifts the 40-turn window");
    assert.equal(prior.leafId, priorLeaf);
    assert.equal(prior.nodes.length, turns);
    manager.appendMessage({
      role: "toolResult",
      toolName: "bash",
      toolCallId: "call-00000",
      content: [{ type: "text", text: "result" }],
      timestamp: 2,
      isError: false,
    });
    check("tool result matches an old call");
    const mid = manager.getEntries()[Math.floor(turns / 2) * 3]!;
    assert.ok(mid.type === "message" && mid.message.role === "user" && Array.isArray(mid.message.content));
    const text = mid.message.content[0]!;
    assert.ok(text.type === "text");
    text.text = "edited in place; same id, entry and message objects";
    send("append after nested edit");
    check("old edit and append in the same snapshot");
    text.text = "another edit, same count and leaf";
    check("same shape edit");
    manager.branch(mid.id);
    check("select an older leaf");
    send("sibling branch");
    check("fork");
    manager.branch(prompt);
    check("switch back to original branch");
    manager.appendContextEdit(prompt, null);
    check("SDK context edit");
    manager.setSessionFile(file);
    check("reload changed objects from disk in the same manager");
  });
