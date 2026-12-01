import type { ExtensionAPI, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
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
      error ? reject(error) : resolve(result);
    };
    const reply = (value: unknown) => {
      const message = value as { type?: string; id?: string; error?: string; result?: unknown } | null;
      if (message?.type === "pixie.canvas.reply" && message.id === id)
        finish(message.error ? new Error(message.error) : undefined, message.result);
    };
    const disconnected = () => finish(new Error("Pixie's desktop connection closed"));
    const aborted = () =>
      finish(new Error("Canvas request cancelled; check the target canvas or task before retrying"));
    const timer = setTimeout(
      () => finish(new Error("Canvas request timed out; check the target canvas or task before retrying")),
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
        if (part.type !== "toolCall" || part.name !== "read") continue;
        const path = part.arguments.path;
        if (typeof path === "string" && path.replaceAll("\\", "/").startsWith(prefix) && path.endsWith(".jsonl"))
          requested.set(part.id, path);
      }
    } else if (message.role === "toolResult" && message.toolName === "read" && !message.isError) {
      const path = requested.get(message.toolCallId);
      if (path) sources.add(path);
    }
  }
  return [...sources];
}

const completionHeading = "Delegated task results for this conversation.";
const completionInstructions =
  completionHeading +
  " Apply the system policy to review the returned evidence against the user's actual goal and latest constraints, and decide whether independent verification is needed. " +
  "For runnable behavior require real execution evidence from the requested build or environment; evidence from the original worker may satisfy this. " +
  "If verification is needed, delegate with the completed work's taskId and branch=true in the same Canvas session, omitting nodeId. Give the verifier the acceptance checks and the specific uncertainty to resolve. " +
  "If a check exposes a defect within authorized work, use the verifier's parentTaskId to delegate the fix on the work being verified, then fork from the corrected result and rerun the checks. " +
  "When the evidence is sufficient, conclude without another verification branch. Use taskId to address work during this completion turn.\n";

export default function pixieCanvasExtension(pi: ExtensionAPI) {
  // One completion turn may cover several returns to the same original request.
  let activeEvents: string[] | undefined;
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
          content: followUp ? completionInstructions + event.content : event.content,
          details: { events: event.events },
          display: !followUp,
        },
        { triggerTurn: followUp },
      );
      process.send?.({ type: "pixie.task.reply", id: event.id, success: true });
    } catch (error) {
      activeEvents = undefined;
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
      ]);
  });
  pi.on("agent_before_settle", (event, ctx) => {
    if (!activeEvents || event.continue) return;
    const branch = ctx.sessionManager.getBranch();
    const input = [...branch]
      .reverse()
      .find((e) => e.type === "custom_message" && e.customType === "pixie.task-result");
    if (!input) return;
    const replies = branch
      .slice(branch.indexOf(input) + 1)
      .flatMap((e) => (e.type === "message" && e.message.role === "assistant" ? [e.message] : []));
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
  // Pixie coordinates through these tools; execution tools belong to graph agents.
  const defaultTools = PIXIE_DEFAULT_TOOLS.map((tool) => tool.name);
  pi.on("session_start", () => pi.setActiveTools(defaultTools));
  pi.on("agent_end", () => {
    const active = pi.getActiveTools();
    if (active.length !== defaultTools.length || active.some((name) => !defaultTools.includes(name)))
      pi.setActiveTools(defaultTools);
  });
}
