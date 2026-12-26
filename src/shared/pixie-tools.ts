import { validateNodeLabel } from "./node-label.js";
import { MANAGE_SKILLS_TOOL } from "./skills.js";
import type { NodePromptOverride, PromptImage, SessionSnapshot } from "./types.js";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { validatePromptImages } from "./images.js";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

export const JSONL_READ_PARAMETERS = Type.Object(
  {
    path: Type.String({ minLength: 1, description: "Absolute physical Pi/PiX session JSONL path from the archive." }),
    entryId: Type.Optional(
      Type.String({ minLength: 1, description: "Exact entry_id to retrieve, including an inherited entry." }),
    ),
    query: Type.Optional(
      Type.String({ minLength: 1, description: "Case-insensitive literal search in message text." }),
    ),
    cursor: Type.Optional(
      Type.String({
        pattern: "^[a-f0-9]{64}:[1-9][0-9]*:[0-9]+$",
        maxLength: 110,
        description:
          "Opaque snapshot-bound nextCursor. Copy it with the same source and filters. If the file changed, restart without cursor.",
      }),
    ),
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 100, description: "Maximum message records, default 20." }),
    ),
    includeTools: Type.Optional(Type.Boolean({ description: "Include tool calls and tool results; off by default." })),
    includeInherited: Type.Optional(
      Type.Boolean({
        description: "Include a branch's inherited messages; off by default when origin metadata is available.",
      }),
    ),
  },
  { additionalProperties: false },
);
export type JsonlReadInput = Static<typeof JSONL_READ_PARAMETERS>;
const projectReadParameters = Type.Union([
  Type.Object(
    {
      path: Type.String({ minLength: 1 }),
      offset: Type.Optional(Type.Integer({ minimum: 1 })),
      limit: Type.Optional(Type.Integer({ minimum: 1 })),
      format: Type.Optional(Type.Never()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...JSONL_READ_PARAMETERS.properties,
      format: Type.Literal("jsonl"),
      offset: Type.Optional(Type.Never()),
    },
    { additionalProperties: false },
  ),
]);
export type PixieReadInput = Static<typeof projectReadParameters>;
export function pixieReadInput(value: unknown): PixieReadInput {
  if (!Check(projectReadParameters, value))
    throw new Error("Invalid project file read parameters (path, format, offset, limit or JSONL filters)");
  return value;
}
export type PixieReadResult = AgentToolResult<unknown>;

export const CANVAS_ACTIONS = {
  openSession: "Explicitly switch to a canvas in this project by canvasId. Not needed for background delegation.",
  delegate:
    "Assign project work asynchronously, including read-only investigation. Always copy canvasId and exactly one of taskId (continue tracked work in this conversation) or nodeId (settled node, or JSON null only for an empty canvas). Use branch=true to fork a settled target for a separate agent. Use worktree=true for isolated files; worktrees start from HEAD and do not copy uncommitted changes. For a separate root call canvas_new_session first. Set label to the workflow or principles actually used, or a custom task label. Delegation never switches the visible canvas.",
  tasks: "List this conversation's tracked delegations, or supply canvasId and taskId for one task.",
  updateTask:
    "Change the requirements or completion mode of the same tracked task the user is updating. Cancel automatic follow-up with taskState=cancelled.",
  inspect:
    "Discover the visible project's current canvasId, nodes and runs. Pass its canvasId when paging. Does not switch canvases or search project_memory.",
  read: "Read a tracked task's requirements and recent exchanges on its branch. limit counts user prompts and final agent replies (default 10).",
  newSession:
    "Open a new empty root after assessing whether existing session context is useful. Returns its persistent canvasId; it does not search project_memory or select a historical session.",
  select: "Select a node and show its conversation (nodeId).",
  highlight: "Highlight a node without changing the conversation (nodeId).",
  openPanel: "Open a node's branch in a side-by-side chat column (nodeId).",
  closePanel: "Close a side-by-side chat column (nodeId).",
  compose:
    "Create/open an unsent draft after nodeId; use nodeId:null for the first root in an empty session. direction up/down chooses the branch lane. Optional text, images, provider/modelId, thinkingLevel and promptOverride fill the draft. Does not execute it.",
  draft: "Edit the open draft: text, images, provider/modelId, thinkingLevel or promptOverride. Does not submit.",
  cancelDraft: "Close the unsent canvas draft.",
  submit:
    "Submit the open canvas draft, optionally replacing its text/images/model/thinking/persona. Creates a real task node and starts its agent.",
  send: "Send text/images after nodeId (nodeId:null only for the first root in an empty session), creating and submitting a draft. Sending again from a node that already has children creates another branch. Optional direction, provider/modelId, thinkingLevel, promptOverride.",
  retry: "Reopen a failed node's original message as a draft; canvas_submit separately (nodeId).",
  stop: "Stop a running delegation with canvasId and taskId, or a running node with canvasId and nodeId. Does not cancel the delegation's automatic follow-up; canvas_update_task does that.",
  followUp:
    "Queue additional details for the same running task after the agent's current turn. Address with canvasId and either taskId or nodeId. For an already settled task, use canvas_delegate. Start an independent task in its own Canvas session.",
  steer:
    "Redirect the same running task immediately only when the user explicitly asks to change its direction. Address with canvasId and either taskId or nodeId. Queue ordinary additions with canvas_follow_up. Start an independent task in its own Canvas session.",
  editQueued: "Edit queued message queueId on nodeId's running branch (text).",
  removeQueued: "Remove queued message queueId on nodeId's running branch.",
  steerQueued: "Promote queued message queueId to steering on nodeId's running branch.",
  clearQueue: "Clear queued messages on nodeId's running branch.",
  label: "Set/clear a node's label (nodeId, text).",
  delete: "Permanently delete a node using the same running-task protections as the canvas (nodeId).",
  export: "Export the branch through nodeId into a separate session.",
  recover: "Reopen the current session after a storage error.",
  search: "Search node contents and show matching IDs (text; empty text closes search).",
  filter: "Set the canvas filter (filter).",
  move: "Move a node to canvas x/y; branch=true moves its descendants too (nodeId).",
  viewport: "Pan/zoom the canvas using x/y/zoom (zoom 0.25–1.6).",
  center: "Center a node at a readable zoom (nodeId optional).",
  tidy: "Restore automatic branch layout and center the selected node.",
  minimap: "Show/hide the graph minimap (enabled).",
} as const;

export type CanvasAction = keyof typeof CANVAS_ACTIONS;
export interface CanvasScope {
  projectId: string;
  path?: string;
}
type TaskTarget = { canvasId: string; taskId: string; nodeId?: never };
type NodeTarget = { canvasId: string; nodeId: string | null; taskId?: never };
export type CanvasTarget = TaskTarget | NodeTarget;
type CanvasOnly = { canvasId: string; taskId?: never; nodeId?: never };
type Discovery = { canvasId?: never; taskId?: never; nodeId?: never };
type NodeAction =
  | "select"
  | "highlight"
  | "openPanel"
  | "closePanel"
  | "retry"
  | "editQueued"
  | "removeQueued"
  | "steerQueued"
  | "clearQueue"
  | "label"
  | "delete"
  | "export"
  | "move";
type CanvasAddress =
  | ({ action: "delegate" } & CanvasTarget)
  | ({ action: "steer" | "stop" | "followUp" } & (TaskTarget | (NodeTarget & { nodeId: string })))
  | ({ action: "read" | "updateTask" } & TaskTarget)
  | ({ action: "tasks" } & (Discovery | TaskTarget))
  | ({ action: "inspect" } & (Discovery | CanvasOnly))
  | ({ action: "newSession" } & Discovery)
  | ({ action: "compose" | "send" } & NodeTarget)
  | ({ action: NodeAction } & NodeTarget & { nodeId: string })
  | { action: "center"; canvasId: string; nodeId?: string; taskId?: never }
  | ({
      action:
        | "openSession"
        | "draft"
        | "submit"
        | "cancelDraft"
        | "recover"
        | "search"
        | "filter"
        | "viewport"
        | "tidy"
        | "minimap";
    } & CanvasOnly);

export type CanvasCommand = CanvasAddress & {
  sessionName?: string;
  completion?: "followUp" | "notify";
  purpose?: string;
  acceptance?: string;
  label?: string;
  taskState?: "cancelled";
  text?: string;
  images?: PromptImage[];
  direction?: "up" | "down";
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  promptOverride?: NodePromptOverride | null;
  queueId?: string;
  filter?: string;
  x?: number;
  y?: number;
  zoom?: number;
  branch?: boolean;
  worktree?: boolean;
  worktreeBranch?: string;
  enabled?: boolean;
  include?: Array<"models" | "personas" | "draft" | "layout" | "queue">;
  offset?: number;
  limit?: number;
};

export function canvasRun(snapshot: SessionSnapshot, nodeId: string, queueId?: string) {
  if (!snapshot.runtime.available) throw new Error("Canvas is read-only or unavailable");
  const run = snapshot.graph?.runs.find(
    (run) => run.nodeId === nodeId || (!run.nodeId && run.runId && nodeId === `pending:${run.runId}`),
  );
  if (!run || run.status !== "running" || !run.runId) throw new Error("That node is not running on this canvas");
  if (queueId && !run.runtime?.queuedMessages?.some((message) => message.id === queueId))
    throw new Error("Queued message not found on that run");
  return { graphId: snapshot.graph!.id, branchId: run.branchId, runId: run.runId };
}

/** Validate at both ends: a tool schema is not an IPC trust boundary. */
export function canvasCommand(value: unknown): CanvasCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a canvas command");
  const v = value as Record<string, unknown>;
  if (typeof v.action !== "string" || !Object.hasOwn(CANVAS_ACTIONS, v.action))
    throw new Error("Unknown canvas action");
  const action = v.action as CanvasAction;
  const input: CanvasToolInput = CANVAS_TOOL_INPUTS[action];
  for (const key of Object.keys(v))
    if (key !== "action" && !input.fields.includes(key as CanvasField))
      throw new Error(`Unexpected argument for ${canvasToolName(action)}: ${key}`);
  for (const key of input.required ?? []) if (v[key] === undefined) throw new Error(`${key} is required`);
  if (input.target && Object.hasOwn(v, "taskId") === Object.hasOwn(v, "nodeId"))
    throw new Error("Provide canvasId and exactly one of taskId or nodeId");
  if (action === "tasks" && Object.hasOwn(v, "canvasId") !== Object.hasOwn(v, "taskId"))
    throw new Error("Supply both canvasId and taskId for a single task");
  if (action === "inspect" && v.offset && !v.canvasId) throw new Error("Provide canvasId when paging");
  for (const key of ["canvasId", "nodeId", "taskId"]) {
    if (!Object.hasOwn(v, key)) continue;
    if (key === "nodeId" && v[key] === null && rootActions.has(action)) continue;
    if (typeof v[key] !== "string" || !v[key].trim() || v[key] === "null")
      throw new Error(`Invalid ${key}; use JSON null only for an empty root`);
  }
  let sessionName: string | undefined;
  if (v.sessionName !== undefined) {
    if (typeof v.sessionName !== "string" || !v.sessionName.trim())
      throw new Error("sessionName must be a non-empty string");
    sessionName = v.sessionName.replace(/[\r\n]+/g, " ").trim();
  }
  for (const key of [
    "text",
    "provider",
    "modelId",
    "thinkingLevel",
    "queueId",
    "filter",
    "purpose",
    "acceptance",
    "worktreeBranch",
  ])
    if (v[key] !== undefined && typeof v[key] !== "string") throw new Error(`${key} must be a string`);
  for (const key of ["purpose", "acceptance", "worktreeBranch", "queueId"])
    if (typeof v[key] === "string" && !v[key].trim()) throw new Error(`${key} must not be empty`);
  if (
    (action === "steer" || action === "followUp" || action === "send") &&
    !(v.text as string | undefined)?.trim() &&
    (!Array.isArray(v.images) || !v.images.length)
  )
    throw new Error("Provide text or images");
  if (action === "delegate" && v.nodeId === null && v.branch === true)
    throw new Error("A branch requires a settled node");
  if (v.action === "tasks" && v.taskId !== undefined && (v.offset !== undefined || v.limit !== undefined))
    throw new Error("offset/limit apply only to task listings, not a single taskId");
  if (
    v.include !== undefined &&
    (v.action !== "inspect" ||
      !Array.isArray(v.include) ||
      v.include.some(
        (item) => typeof item !== "string" || !["models", "personas", "draft", "layout", "queue"].includes(item),
      ) ||
      new Set(v.include).size !== v.include.length)
  )
    throw new Error("Invalid inspect include sections");
  if (v.completion !== undefined && v.completion !== "notify" && v.completion !== "followUp")
    throw new Error("Invalid delegation completion mode");
  if (v.taskState !== undefined && v.taskState !== "cancelled") throw new Error("Invalid taskState");
  for (const key of ["x", "y", "zoom", "offset", "limit"])
    if (v[key] !== undefined && (typeof v[key] !== "number" || !Number.isFinite(v[key])))
      throw new Error(`${key} must be finite`);
  for (const key of ["branch", "enabled", "worktree"])
    if (v[key] !== undefined && typeof v[key] !== "boolean") throw new Error(`${key} must be boolean`);
  if (v.worktreeBranch !== undefined && v.worktree !== true) throw new Error("worktreeBranch requires worktree=true");
  if (v.direction !== undefined && v.direction !== "up" && v.direction !== "down")
    throw new Error("Invalid branch direction");
  if (v.offset !== undefined && (!Number.isSafeInteger(v.offset) || (v.offset as number) < 0))
    throw new Error("Invalid offset");
  if (v.limit !== undefined && (!Number.isSafeInteger(v.limit) || (v.limit as number) < 1 || (v.limit as number) > 200))
    throw new Error("limit must be 1–200");
  if (v.promptOverride !== undefined && v.promptOverride !== null) {
    const p = v.promptOverride as NodePromptOverride;
    if (typeof p.name !== "string" || !["append", "replace", "strict"].includes(p.mode))
      throw new Error("Invalid persona override");
  }
  return {
    ...v,
    ...(sessionName !== undefined ? { sessionName } : {}),
    ...(v.label !== undefined ? { label: validateNodeLabel(v.label) } : {}),
    ...(v.images !== undefined ? { images: validatePromptImages(v.images) } : {}),
  } as unknown as CanvasCommand;
}

const CANVAS_FIELDS = {
  label: {
    type: "string",
    maxLength: 200,
    description:
      "Node tag label: name the workflow or principles actually used, or a custom task label. Use exact rule names, for example architect or Prove It Works. Separate multiple names with ·. Do not list unused rules. Single line, at most 200 characters.",
  },
  sessionName: {
    type: "string",
    minLength: 1,
    description: "Use the user's requested name or generate a short, task-specific title in their language.",
  },
  canvasId: {
    type: "string",
    pattern: "^(?!null$).*\\S",
    description:
      "Exact persistent canvasId returned by Canvas tools, a completion or project memory. Scoped to this project and host.",
  },
  taskId: {
    type: "string",
    pattern: "^(?!null$).*\\S",
    description: "Tracked task ID paired with its canvasId. Do not also pass nodeId.",
  },
  purpose: { type: "string", description: "Optional additional rationale or constraints for the task." },
  completion: {
    type: "string",
    enum: ["followUp", "notify"],
    description:
      "Both modes run in the background. Keep the default followUp when Pixie needs to review results, decide whether further verification is needed, or continue after completion. Use notify only if the user asks for the worker report with no further action.",
  },
  acceptance: {
    type: "string",
    description: "Required deliverables and evidence, such as file and line references for code findings.",
  },
  taskState: { const: "cancelled", description: "Cancel automatic follow-up; does not stop the executing agent." },
  nodeId: {
    type: ["string", "null"],
    pattern: "^(?!null$).*\\S",
    description: "Exact node ID, not an assistant entry ID. JSON null only for an empty root.",
  },
  text: {
    type: "string",
    description:
      "For canvas_delegate: required, self-contained execution instructions. Also used for draft content, steering, queued messages, labels and search.",
  },
  images: {
    type: "array",
    items: {
      type: "object",
      properties: { type: { const: "image" }, mimeType: { type: "string" }, data: { type: "string" } },
      required: ["type", "mimeType", "data"],
    },
  },
  direction: { type: "string", enum: ["up", "down"] },
  provider: {
    type: "string",
    description:
      "Exact provider from canvas_inspect with include:[models]. Omit with modelId to inherit the selected model.",
  },
  modelId: {
    type: "string",
    description:
      "Exact available model ID paired with its provider, from canvas_inspect with include:[models]. Skill role names and model-family slugs are not model IDs. Omit with provider to inherit the selected model.",
  },
  thinkingLevel: {
    type: "string",
    description:
      "A reasoning level supported by the selected model, as returned by canvas_inspect with include:[models].",
  },
  promptOverride: {
    anyOf: [
      { type: "null" },
      {
        type: "object",
        properties: { name: { type: "string" }, mode: { type: "string", enum: ["append", "replace", "strict"] } },
        required: ["name", "mode"],
      },
    ],
  },
  queueId: { type: "string" },
  filter: { type: "string" },
  x: { type: "number" },
  y: { type: "number" },
  zoom: { type: "number", minimum: 0.25, maximum: 1.6 },
  branch: {
    type: "boolean",
    description:
      "For delegate: start a new sub-agent by forking the target node's conversation. Omit when continuing the same agent. This does not isolate files; use worktree for that. For move: also move descendants.",
  },
  worktree: {
    type: "boolean",
    description:
      "Create a new Git branch in an isolated worktree for this task. Starts from the target branch HEAD; uncommitted changes are not copied. Continuations reuse their existing worktree when omitted.",
  },
  worktreeBranch: {
    type: "string",
    minLength: 1,
    description:
      "Optional new Git branch name with worktree=true, such as feature/search. Omit for an automatic pix/<UUID> name.",
  },
  enabled: { type: "boolean" },
  include: {
    type: "array",
    items: { type: "string", enum: ["models", "personas", "draft", "layout", "queue"] },
    uniqueItems: true,
    description: "Optional details; omitted returns only compact nodes and runs.",
  },
  offset: { type: "integer", minimum: 0 },
  limit: { type: "integer", minimum: 1, maximum: 200 },
} as const;

type CanvasField = keyof typeof CANVAS_FIELDS;
interface CanvasToolInput {
  fields: readonly CanvasField[];
  required?: readonly CanvasField[];
  target?: boolean;
}
const promptFields = [
  "text",
  "images",
  "provider",
  "modelId",
  "thinkingLevel",
  "promptOverride",
  "worktree",
  "worktreeBranch",
] as const;
const rootActions = new Set<CanvasAction>(["delegate", "compose", "send"]);
const canvas = ["canvasId"] as const;
const node = ["canvasId", "nodeId"] as const;
const task = ["canvasId", "taskId"] as const;
const run = [...node, "taskId"] as const;
const nodeInput = { fields: node, required: node };
const canvasInput = { fields: canvas, required: canvas };
const messageInput = { fields: [...run, "text", "images"], required: canvas, target: true } as const;
const composeInput = { fields: [...node, "direction", ...promptFields], required: node } as const;
const queuedInput = { fields: [...node, "queueId"], required: [...node, "queueId"] } as const;

const CANVAS_TOOL_INPUTS = {
  openSession: canvasInput,
  inspect: { fields: [...canvas, "offset", "limit", "include"] },
  newSession: { fields: ["sessionName"] },
  delegate: {
    fields: [
      ...run,
      "text",
      "images",
      "provider",
      "modelId",
      "thinkingLevel",
      "purpose",
      "acceptance",
      "label",
      "completion",
      "branch",
      "worktree",
      "worktreeBranch",
    ],
    required: [...canvas, "text", "acceptance"],
    target: true,
  },
  tasks: { fields: [...task, "offset", "limit"] },
  updateTask: { fields: [...task, "purpose", "acceptance", "taskState", "completion"], required: task },
  read: { fields: [...task, "limit"], required: task },
  select: nodeInput,
  highlight: nodeInput,
  openPanel: nodeInput,
  closePanel: nodeInput,
  compose: composeInput,
  draft: { fields: [...canvas, ...promptFields], required: canvas },
  cancelDraft: canvasInput,
  submit: { fields: [...canvas, ...promptFields], required: canvas },
  send: composeInput,
  retry: nodeInput,
  stop: { fields: run, required: canvas, target: true },
  followUp: messageInput,
  steer: messageInput,
  editQueued: { fields: [...node, "queueId", "text"], required: [...node, "queueId", "text"] },
  removeQueued: queuedInput,
  steerQueued: queuedInput,
  clearQueue: nodeInput,
  label: { fields: [...node, "text"], required: [...node, "text"] },
  delete: nodeInput,
  export: nodeInput,
  recover: canvasInput,
  search: { fields: [...canvas, "text"], required: [...canvas, "text"] },
  filter: { fields: [...canvas, "filter"], required: [...canvas, "filter"] },
  move: { fields: [...node, "x", "y", "branch"], required: [...node, "x", "y"] },
  viewport: { fields: [...canvas, "x", "y", "zoom"], required: canvas },
  center: { fields: node, required: canvas },
  tidy: canvasInput,
  minimap: { fields: [...canvas, "enabled"], required: [...canvas, "enabled"] },
} as const satisfies Record<CanvasAction, CanvasToolInput>;

export const canvasToolName = (action: CanvasAction) =>
  `canvas_${action.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}`;

export const CANVAS_TOOLS = (Object.entries(CANVAS_TOOL_INPUTS) as Array<[CanvasAction, CanvasToolInput]>).map(
  ([action, input]) => ({
    action,
    name: canvasToolName(action),
    description: CANVAS_ACTIONS[action],
    parameters: {
      type: "object",
      $defs: { id: { type: "string", pattern: CANVAS_FIELDS.canvasId.pattern } },
      properties: Object.fromEntries(
        input.fields.map((field) => [
          field,
          field === "nodeId" && !rootActions.has(action)
            ? { $ref: "#/$defs/id", description: "Exact node ID returned by canvas_inspect." }
            : field === "canvasId" || field === "taskId"
              ? { $ref: "#/$defs/id", description: CANVAS_FIELDS[field].description }
              : CANVAS_FIELDS[field],
        ]),
      ),
      required: input.required ?? [],
      ...(input.target ? { oneOf: [{ required: ["taskId"] }, { required: ["nodeId"] }] } : {}),
      ...(action === "tasks"
        ? {
            oneOf: [
              { required: task, not: { anyOf: [{ required: ["offset"] }, { required: ["limit"] }] } },
              { not: { anyOf: [{ required: canvas }, { required: ["taskId"] }] } },
            ],
          }
        : {}),
      ...(action === "inspect" ? { anyOf: [{ required: canvas }, { properties: { offset: { const: 0 } } }] } : {}),
      ...(action === "delegate"
        ? { not: { required: ["branch", "nodeId"], properties: { branch: { const: true }, nodeId: { type: "null" } } } }
        : {}),
      additionalProperties: false,
    },
  }),
);

/** Auxiliary tools are declared only after Pixie reads the corresponding skill. */
export const CANVAS_SKILLS = [
  {
    name: "canvas-view",
    description: "Selection, panels, labels, search, filters and canvas layout.",
    actions: [
      "select",
      "highlight",
      "openPanel",
      "closePanel",
      "label",
      "search",
      "filter",
      "move",
      "viewport",
      "center",
      "tidy",
      "minimap",
    ],
  },
  {
    name: "canvas-queue",
    description: "Edit, remove, promote or clear messages already queued on a running branch.",
    actions: ["editQueued", "removeQueued", "steerQueued", "clearQueue"],
  },
  {
    name: "canvas-editing",
    description: "Edit drafts, submit untracked work or recover a session.",
    actions: ["compose", "draft", "cancelDraft", "submit", "send", "retry", "recover"],
  },
] as const satisfies ReadonlyArray<{ name: string; description: string; actions: readonly CanvasAction[] }>;

export const CANVAS_CORE_TOOLS = CANVAS_TOOLS.filter(
  (tool) => !CANVAS_SKILLS.some((skill) => (skill.actions as readonly CanvasAction[]).includes(tool.action)),
);

export const CANVAS_SKILL_TOOL = {
  name: "canvas_skill",
  description: `Enable a skill's tools for this turn. ${CANVAS_SKILLS.map((skill) => `${skill.name}: ${skill.description}`).join(" ")}`,
  parameters: {
    type: "object",
    properties: { name: { type: "string", enum: CANVAS_SKILLS.map((skill) => skill.name) } },
    required: ["name"],
    additionalProperties: false,
  },
};

export const PIXIE_READ_TOOL = {
  name: "read",
  description:
    "Read skill instructions and companion files from the available skill locations on Pixie's host. Other files, including archive pages, are read on the conversation's project host. Use read_jsonl for original session messages and exact entry_id lookups. Use absolute paths and offset/limit for long files. Delegate project investigation.",
};

export const JSONL_READ_TOOL = {
  name: "read_jsonl",
  description:
    "Read original Pi/PiX session messages on the conversation's project host. Omits thinking, usage and runtime metadata. Preserves verbatim text, entry_id and source ownership. Branch reads omit inherited history when origin metadata is available; use entryId for an exact archive citation. Exact lookups return lookup.status: found, not_found, no_text, filtered or unsupported_format; entryFound indicates existence, not displayable text. includeTools adds tool evidence. Copy nextCursor with the same source and filters until complete; a partial text chunk is marked textComplete=false. File or origin changes invalidate cursors: restart without cursor. Unsupported message records produce warnings. Reads files only; never executes their contents.",
  parameters: JSONL_READ_PARAMETERS,
};

export const PIXIE_DEFAULT_TOOLS = [
  ...CANVAS_CORE_TOOLS,
  CANVAS_SKILL_TOOL,
  PIXIE_READ_TOOL,
  JSONL_READ_TOOL,
  MANAGE_SKILLS_TOOL,
];

/** Bind the operation in code; model arguments cannot change which tool runs. */
export function canvasToolCommand(action: CanvasAction, value: unknown): CanvasCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected tool arguments");
  if (Object.hasOwn(value, "action")) throw new Error("Unexpected argument: action");
  return canvasCommand({ ...value, action });
}
