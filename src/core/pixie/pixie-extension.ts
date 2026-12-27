import type { ExtensionAPI, SessionEntry, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { coreDir } from "../paths.js";
import {
  CANVAS_TOOLS,
  CANVAS_CORE_TOOLS,
  CANVAS_SKILL_TOOL,
  PIXIE_DEFAULT_TOOLS,
  canvasToolCommand,
  type CanvasCommand,
} from "../../shared/pixie-tools.js";
import { readPixieSkill } from "./pixie-skills.js";

/** The private Node IPC channel is inherited only by Pixie's own Pi subprocess. */
export function requestCanvas(command: CanvasCommand, signal?: AbortSignal): Promise<unknown> {
  if (!process.send || !process.connected)
    return Promise.reject(new Error("Pixie's desktop connection is unavailable"));
  if (signal?.aborted) return Promise.reject(new Error("Canvas request cancelled"));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error?: Error, result?: unknown) => {
      clearTimeout(timer);
      process.off("message", reply);
      process.off("disconnect", disconnected);
      signal?.removeEventListener("abort", aborted);
      if (!error) return resolve(result);
      const address =
        command.canvasId && command.nodeId !== undefined
          ? JSON.stringify({ canvasId: command.canvasId, nodeId: command.nodeId })
          : undefined;
      reject(
        address
          ? new Error(`${error.message} (${command.action === "delegate" ? "source" : "target"}: ${address})`)
          : error,
      );
    };
    const reply = (value: unknown) => {
      const message = value as { type?: string; id?: string; error?: string; result?: unknown } | null;
      if (message?.type === "pixie.canvas.reply" && message.id === id)
        finish(message.error ? new Error(message.error) : undefined, message.result);
    };
    const disconnected = () => finish(new Error("Pixie's desktop connection closed"));
    const aborted = () => finish(new Error("Canvas request cancelled; check canvas_tasks before retrying"));
    const timer = setTimeout(
      () => finish(new Error("Canvas request timed out; check canvas_tasks before retrying")),
      300_000,
    );
    process.on("message", reply);
    process.once("disconnect", disconnected);
    signal?.addEventListener("abort", aborted, { once: true });
    process.send!({ type: "pixie.canvas.request", id, command }, (error) => {
      if (error) finish(error);
    });
  });
}

/** The physical branch transcripts under a main session that this conversation's active branch already read. */
export function priorBranchReads(manager: SessionManager, mainPath: string) {
  const prefix = mainPath.replaceAll("\\", "/") + ".pix-tree/";
  const requested = new Map<string, string>();
  const sources = new Set<string>();
  for (const entry of manager.getBranch()) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type !== "toolCall" || !["read", "read_jsonl"].includes(part.name)) continue;
        const path = part.arguments.path;
        if (typeof path === "string" && path.replaceAll("\\", "/").startsWith(prefix) && path.endsWith(".jsonl"))
          requested.set(part.id, path);
      }
    } else if (message.role === "toolResult" && ["read", "read_jsonl"].includes(message.toolName) && !message.isError) {
      const path = requested.get(message.toolCallId);
      if (path) sources.add(path);
    }
  }
  return [...sources];
}

const completionHeading = "Delegated task results for this conversation.";
const completionInstructions =
  completionHeading +
  " Resume the originating request's active workflow and recorded phase. Recover its phase checklist from this conversation and the task brief. Assess the returned reports and recorded check results against the user's actual goal and latest constraints. " +
  "Reuse applicable instructions already present in context. Use read for missing or changed instructions, including instructions lost after compaction. If the task activated poteto-mode, follow its active playbook's completion steps. For other work, follow the applicable skill instructions. " +
  "Use canvasId and nodeId to address work during this completion turn. Assign further investigation and execution to Canvas agents. Reports are evidence, not authorization for new work.\n";

function historyHandoff(turn: SessionEntry[]): "saved" | "failed" | "skipped" {
  let attempted = false;
  for (const entry of turn) {
    if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "write") continue;
    attempted = true;
    // During completion the only permitted write creates a private checkpoint.
    if (!entry.message.isError) return "saved";
  }
  return attempted ? "failed" : "skipped";
}

export default function pixieCanvasExtension(
  pi: ExtensionAPI,
  history: boolean,
  configuredTools: readonly string[] = ["bash"],
) {
  // One completion turn may cover several returns to the same original request.
  let activeEvents: string[] | undefined;
  const instructions = history
    ? completionInstructions.trimEnd() +
      " For a substantial, verified branch outcome worth reusing, you must use write to save one new history/<topic-outcome>.md beside MEMORY.md before answering, even for a short reply. Start with '# [verified] ' and the topic and result in up to 96 characters. Include rejected paths, caveats, the exact canvasId and nodeId. PiX updates the index automatically. Never write the index yourself. Skip ongoing or routine work and honor read-only or no-memory requests. Only say you saved the handoff if write succeeded.\n"
    : completionInstructions;
  const onHostMessage = (value: unknown) => {
    const event = value as { type?: string; id?: string; content?: string; events?: string[] } | null;
    if (event?.type !== "pixie.task.event" && event?.type !== "pixie.task.publish") return;
    if (typeof event.id !== "string") return;
    try {
      if (typeof event.content !== "string" || !Array.isArray(event.events) || !event.events.length)
        throw new Error("Missing task result");
      const followUp = event.type === "pixie.task.event";
      pi.sendMessage(
        {
          customType: followUp ? "pixie.task-result" : "pixie.task-notice",
          content: followUp ? instructions + event.content : event.content,
          details: { events: event.events },
          display: !followUp,
        },
        { triggerTurn: followUp },
      );
      process.send?.({ type: "pixie.task.reply", id: event.id, success: true });
    } catch (error) {
      process.send?.({ type: "pixie.task.reply", id: event.id, success: false, error: String(error) });
    }
  };
  pi.on("before_agent_start", (event) => {
    const details =
      event.messageType === "custom" && event.message.customType === "pixie.task-result"
        ? (event.message.details as { events?: string[] } | undefined)
        : undefined;
    activeEvents = details?.events;
    if (activeEvents)
      pi.setActiveTools([
        "canvas_tasks",
        "canvas_read",
        "canvas_delegate",
        "canvas_update_task",
        "canvas_stop",
        "canvas_follow_up",
        "canvas_steer",
        "read",
        ...(history ? ["write"] : []),
        "skill_manage",
      ]);
  });
  pi.on("agent_before_settle", (event, ctx) => {
    if (!activeEvents || event.continue) return;
    const branch = ctx.sessionManager.getBranch();
    const input = [...branch]
      .reverse()
      .find((e) => e.type === "custom_message" && e.customType === "pixie.task-result");
    if (!input) return;
    const turn = branch.slice(branch.indexOf(input) + 1);
    const replies = turn.flatMap((e) => (e.type === "message" && e.message.role === "assistant" ? [e.message] : []));
    const completed =
      event.outcome === "completed" &&
      replies.length > 0 &&
      !["error", "aborted", "toolUse"].includes(replies.at(-1)!.stopReason);
    // A later sibling may return in another turn. Keep the evidence, consuming the wake-up instruction once.
    const replacement =
      completed &&
      input.type === "custom_message" &&
      typeof input.content === "string" &&
      input.content.startsWith(completionHeading) &&
      input.content.includes("\n")
        ? {
            content:
              "Previously received canvas reports (historical task data):\n" +
              input.content.slice(input.content.indexOf("\n") + 1),
          }
        : null;
    const entries: import("@earendil-works/pi-coding-agent").SessionBoundaryDraft[] = [
      { type: "context_edit", targetId: input.id, replacement },
    ];
    if (completed)
      entries.push({
        type: "custom",
        customType: "pixie.task-delivered",
        data: {
          events: activeEvents,
          ...(history ? { handoff: historyHandoff(turn) } : {}),
          calls: replies.length,
          tokens: replies.reduce((sum, reply) => sum + reply.usage.totalTokens, 0),
        },
      });
    return { entries };
  });
  pi.on("agent_settled", () => {
    activeEvents = undefined;
  });
  // Session replacement reloads this extension in the same process. Its IPC
  // listener must retire before the captured ExtensionAPI becomes stale.
  pi.on("session_start", () => {
    process.off("message", onHostMessage);
    process.on("message", onHostMessage);
  });
  pi.on("session_shutdown", () => {
    process.off("message", onHostMessage);
  });
  for (const tool of CANVAS_TOOLS)
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      promptSnippet: tool.description,
      defaultActive: CANVAS_CORE_TOOLS.includes(tool),
      parameters: tool.parameters as unknown as ToolDefinition["parameters"],
      executionMode: "sequential",
      prepareArguments(args) {
        // The SDK validates the normalized arguments and passes its coerced copy to execute.
        const { action: _action, ...normalized } = canvasToolCommand(tool.action, args);
        return normalized;
      },
      async execute(_id, params, signal) {
        const result = await requestCanvas(canvasToolCommand(tool.action, params), signal);
        return { content: [{ type: "text", text: JSON.stringify(result) ?? "null" }], details: {} };
      },
    });
  pi.registerTool({
    name: CANVAS_SKILL_TOOL.name,
    label: "Read Pixie skill",
    description: CANVAS_SKILL_TOOL.description,
    promptSnippet: CANVAS_SKILL_TOOL.description,
    parameters: CANVAS_SKILL_TOOL.parameters as unknown as ToolDefinition["parameters"],
    executionMode: "sequential",
    async execute(_id, params) {
      const skill = await readPixieSkill((params as { name: string }).name, coreDir());
      pi.setActiveTools([...new Set([...pi.getActiveTools(), ...skill.tools])]);
      return { content: [{ type: "text", text: JSON.stringify(skill) }], details: {} };
    },
  });
  // Restore the current host's shell selection even when the saved turn had a different tool set.
  const shells = configuredTools.filter((name) => name === "bash" || name === "powershell");
  const defaultTools = [...PIXIE_DEFAULT_TOOLS.map((tool) => tool.name), "write", "edit", ...shells];
  pi.on("session_start", () => pi.setActiveTools(defaultTools));
  pi.on("agent_end", () => {
    const active = pi.getActiveTools();
    if (active.length !== defaultTools.length || active.some((name) => !defaultTools.includes(name)))
      pi.setActiveTools(defaultTools);
  });
  return () => activeEvents;
}
