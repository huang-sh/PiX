import { validateNodeLabel } from "./node-label.js";
import { MANAGE_SKILLS_TOOL } from "./skills.js";
import type { NodePromptOverride, PromptImage } from "./types.js";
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
const memorySearchParameters = Type.Object(
  {
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
const projectReadParameters = Type.Union([
  Type.Object(
    { ...memorySearchParameters.properties, format: Type.Literal("memory") },
    { additionalProperties: false },
  ),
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
  openSession: "Switch to a project session and return its new canvas context.",
  delegate:
    "Assign project work asynchronously, including read-only investigation, to an existing target. Set label to the workflow or principles actually used, or a custom task label. Use taskId to continue tracked work. Across Pixie conversations, project_memory can supply an earlier sessionId and nodeId; a known sessionPath can substitute for sessionId. For a nonempty visible canvas, provide both context and the relevant settled nodeId: context alone does not choose a parent. Omit nodeId only for an empty root or a taskId continuation. Use branch=true from a relevant settled node for related work needing a separate agent. Use worktree=true for isolated files in either an existing tree or a new root; isolation and changed task details do not require a new session. When the active skill's context assessment calls for a separate root, call canvas_new_session first, then delegate with its returned context. Worktrees start from HEAD and do not copy uncommitted changes.",
  tasks: "List tracked delegations, or look up the requirements and status of one taskId.",
  updateTask:
    "Change the requirements or completion mode of the same tracked task the user is updating. Cancel automatic follow-up with taskState=cancelled.",
  inspect:
    "Read the visible project, session, nodes and runs. This does not search historical sessions or project_memory. Omit context to inspect the current canvas. Only pass context with a nonzero offset to continue paging the same session.",
  read: "Read a tracked task's requirements and recent exchanges on its branch. limit counts user prompts and final agent replies (default 10).",
  newSession:
    "Open a new empty root after assessing whether existing session context is useful. Returns its canvas context; it does not search project_memory or select a historical session.",
  select: "Select a node and show its conversation (nodeId).",
  highlight: "Highlight a node without changing the conversation (nodeId).",
  openPanel: "Open a node's branch in a side-by-side chat column (nodeId).",
  closePanel: "Close a side-by-side chat column (nodeId).",
  compose:
    "Create/open an unsent draft after nodeId; omit nodeId for the first root in an empty session. direction up/down chooses the branch lane. Optional text, images, provider/modelId, thinkingLevel and promptOverride fill the draft. Does not execute it.",
  draft: "Edit the open draft: text, images, provider/modelId, thinkingLevel or promptOverride. Does not submit.",
  cancelDraft: "Close the unsent canvas draft.",
  submit:
    "Submit the open canvas draft, optionally replacing its text/images/model/thinking/persona. Creates a real task node and starts its agent.",
  send: "Send text/images after nodeId (omit only for the first root in an empty session), creating and submitting a draft. Sending again from a node that already has children creates another branch. Optional direction, provider/modelId, thinkingLevel, promptOverride.",
  retry: "Reopen a failed node's original message as a draft; canvas_submit separately (nodeId).",
  stop: "Stop a running delegation with taskId, or a visible run with context and nodeId. Does not cancel the delegation's automatic follow-up; canvas_update_task does that.",
  followUp:
    "Queue additional details for the same running task after the agent's current turn. Address with taskId, or context and nodeId. For an already settled task, use canvas_delegate. Start an independent task in its own Canvas session.",
  steer:
    "Redirect the same running task immediately only when the user explicitly asks to change its direction. Address with taskId, or context and nodeId. Queue ordinary additions with canvas_follow_up. Start an independent task in its own Canvas session.",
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
export interface CanvasCommand {
  action: CanvasAction;
  sessionName?: string;
  taskId?: string;
  sessionId?: string;
  sessionPath?: string;
  completion?: "followUp" | "notify";
  purpose?: string;
  acceptance?: string;
  label?: string;
  taskState?: "cancelled";
  context?: string;
  nodeId?: string | null;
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
}

/** Validate at both ends: a tool schema is not an IPC trust boundary. */
export function canvasCommand(value: unknown): CanvasCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a canvas command");
  const v = value as Record<string, unknown>;
  if (typeof v.action !== "string" || !Object.hasOwn(CANVAS_ACTIONS, v.action))
    throw new Error("Unknown canvas action");
  const taskAction = ["tasks", "updateTask"].includes(String(v.action)) || v.taskId !== undefined;
  const archived = v.action === "delegate" && (v.sessionId !== undefined || v.sessionPath !== undefined);
  if (v.newSession !== undefined)
    throw new Error("newSession is not supported; call canvas_new_session first, then delegate with its context");
  if (v.label !== undefined && v.action !== "delegate") throw new Error("label is only supported by delegate");
  let sessionName: string | undefined;
  if (v.sessionName !== undefined) {
    if (v.action !== "newSession") throw new Error("sessionName is only supported by canvas_new_session");
    if (typeof v.sessionName !== "string" || !v.sessionName.trim())
      throw new Error("sessionName must be a non-empty string");
    sessionName = v.sessionName.replace(/[\r\n]+/g, " ").trim();
  }
  if (
    archived &&
    (!v.nodeId ||
      v.context !== undefined ||
      v.taskId !== undefined ||
      (v.sessionId !== undefined && v.sessionPath !== undefined))
  )
    throw new Error("An archived delegation requires either sessionId or sessionPath with nodeId as its only target");
  if (v.action === "delegate" && !archived && !v.taskId && !v.context)
    throw new Error(
      "Choose an existing delegation target: taskId for tracked work, sessionId or sessionPath with nodeId for an archived node, or context from canvas_inspect or canvas_new_session.",
    );
  if (v.action !== "inspect" && !archived && !taskAction && (typeof v.context !== "string" || !v.context))
    throw new Error("Inspect the canvas first and provide its context");
  for (const key of [
    "sessionId",
    "sessionPath",
    "context",
    "text",
    "provider",
    "modelId",
    "thinkingLevel",
    "queueId",
    "filter",
    "taskId",
    "purpose",
    "acceptance",
    "worktreeBranch",
  ])
    if (v[key] !== undefined && typeof v[key] !== "string") throw new Error(`${key} must be a string`);
  for (const key of ["sessionId", "sessionPath", "taskId", "purpose", "acceptance", "worktreeBranch"])
    if (typeof v[key] === "string" && !v[key].trim()) throw new Error(`${key} must not be empty`);
  if (
    v.taskId !== undefined &&
    !["delegate", "tasks", "updateTask", "read", "steer", "followUp", "stop"].includes(String(v.action))
  )
    throw new Error("This action does not support taskId");
  if (v.taskId !== undefined && (v.context !== undefined || (v.nodeId !== undefined && v.action !== "delegate")))
    throw new Error("Use taskId or context/nodeId, not both (delegate may select a continuation nodeId)");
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
  if (v.action === "openSession" && !v.sessionPath) throw new Error("sessionPath is required");
  if (v.sessionId !== undefined && !archived) throw new Error("sessionId is only supported by delegate");
  if (v.sessionPath !== undefined && v.action !== "openSession" && !archived)
    throw new Error("sessionPath is only supported by openSession or delegate");
  if ((v.action === "updateTask" || v.action === "read") && !v.taskId) throw new Error("taskId is required");
  if (
    v.completion !== undefined &&
    (!["delegate", "updateTask"].includes(v.action) || !["notify", "followUp"].includes(String(v.completion)))
  )
    throw new Error("Invalid delegation completion mode");
  if (v.taskState !== undefined && v.taskState !== "cancelled") throw new Error("Invalid taskState");
  if (v.nodeId !== undefined && v.nodeId !== null && (typeof v.nodeId !== "string" || !v.nodeId))
    throw new Error("Invalid nodeId");
  if (v.nodeId === "null")
    throw new Error('For a root, omit nodeId or pass JSON null without quotes, not the string "null"');
  for (const key of ["x", "y", "zoom", "offset", "limit"])
    if (v[key] !== undefined && (typeof v[key] !== "number" || !Number.isFinite(v[key])))
      throw new Error(`${key} must be finite`);
  for (const key of ["branch", "enabled", "worktree"])
    if (v[key] !== undefined && typeof v[key] !== "boolean") throw new Error(`${key} must be boolean`);
  if (v.worktree !== undefined && !["delegate", "compose", "draft", "submit", "send"].includes(v.action))
    throw new Error("worktree is only supported for new prompts and delegations");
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
    ...(["delegate", "compose", "send"].includes(v.action) && v.nodeId === undefined && !v.taskId
      ? { nodeId: null }
      : {}),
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
  sessionId: { type: "string", description: "Exact Canvas session ID in the current project. Provide nodeId with it." },
  sessionPath: { type: "string", description: "Known main session JSONL path, such as the path from project memory." },
  taskId: {
    type: "string",
    description:
      "Stable ID returned by canvas_delegate. Use it for a follow-up to that delegation, ahead of its original archive or visible canvas target.",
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
  context: {
    type: "string",
    description:
      "Copy the latest canvas context from canvas_inspect, canvas_open_session or canvas_new_session. Use only for operations targeting the visible canvas.",
  },
  nodeId: {
    type: ["string", "null"],
    description:
      'Exact graph node ID from the visible canvas or archive node_id. A raw assistant entry_id is not a node ID. Omit for the result of a tracked task or the root of an empty session. JSON null also means root; never use the string "null".',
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
  target?: "node";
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
const runFields = ["context", "nodeId", "taskId"] as const;

/** One operation, one model-facing tool, with only that operation's arguments. */
const CANVAS_TOOL_INPUTS = {
  openSession: { fields: ["context", "sessionPath"], required: ["context", "sessionPath"] },
  inspect: { fields: ["context", "offset", "limit", "include"] },
  newSession: { fields: ["context", "sessionName"], required: ["context"] },
  delegate: {
    fields: [
      "sessionId",
      "sessionPath",
      "context",
      "nodeId",
      "taskId",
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
    required: ["text", "acceptance"],
  },
  tasks: { fields: ["taskId", "offset", "limit"] },
  updateTask: { fields: ["taskId", "purpose", "acceptance", "taskState", "completion"], required: ["taskId"] },
  read: { fields: ["taskId", "limit"], required: ["taskId"] },
  select: { fields: ["context", "nodeId"], required: ["context", "nodeId"] },
  highlight: { fields: ["context", "nodeId"], required: ["context", "nodeId"] },
  openPanel: { fields: ["context", "nodeId"], required: ["context", "nodeId"] },
  closePanel: { fields: ["context", "nodeId"], required: ["context", "nodeId"] },
  compose: { fields: ["context", "nodeId", "direction", ...promptFields], required: ["context"] },
  draft: { fields: ["context", ...promptFields], required: ["context"] },
  cancelDraft: { fields: ["context"], required: ["context"] },
  submit: { fields: ["context", ...promptFields], required: ["context"] },
  send: { fields: ["context", "nodeId", "direction", ...promptFields], required: ["context"] },
  retry: { fields: ["context", "nodeId"], required: ["context", "nodeId"] },
  stop: { fields: runFields, target: "node" },
  followUp: { fields: [...runFields, "text", "images"], target: "node" },
  steer: { fields: [...runFields, "text", "images"], target: "node" },
  editQueued: { fields: ["context", "nodeId", "queueId", "text"], required: ["context", "nodeId", "queueId", "text"] },
  removeQueued: { fields: ["context", "nodeId", "queueId"], required: ["context", "nodeId", "queueId"] },
  steerQueued: { fields: ["context", "nodeId", "queueId"], required: ["context", "nodeId", "queueId"] },
  clearQueue: { fields: ["context", "nodeId"], required: ["context", "nodeId"] },
  label: { fields: ["context", "nodeId", "text"], required: ["context", "nodeId", "text"] },
  delete: { fields: ["context", "nodeId"], required: ["context", "nodeId"] },
  export: { fields: ["context", "nodeId"], required: ["context", "nodeId"] },
  recover: { fields: ["context"], required: ["context"] },
  search: { fields: ["context", "text"], required: ["context", "text"] },
  filter: { fields: ["context", "filter"], required: ["context", "filter"] },
  move: { fields: ["context", "nodeId", "x", "y", "branch"], required: ["context", "nodeId", "x", "y"] },
  viewport: { fields: ["context", "x", "y", "zoom"], required: ["context"] },
  center: { fields: ["context", "nodeId"], required: ["context"] },
  tidy: { fields: ["context"], required: ["context"] },
  minimap: { fields: ["context", "enabled"], required: ["context", "enabled"] },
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
      properties: Object.fromEntries(
        input.fields.map((field) => [
          field,
          field === "nodeId" && !["delegate", "compose", "send"].includes(action)
            ? { type: "string", description: "Exact node ID returned by canvas_inspect." }
            : CANVAS_FIELDS[field],
        ]),
      ),
      required: input.required ?? [],
      ...(action === "delegate"
        ? {
            oneOf: [
              { required: ["taskId"] },
              { required: ["sessionId", "nodeId"] },
              { required: ["sessionPath", "nodeId"] },
              { required: ["context"] },
            ],
          }
        : input.target
          ? { oneOf: [{ required: ["taskId"] }, { required: ["context", "nodeId"] }] }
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

export const MEMORY_SEARCH_TOOL = {
  name: "memory_search",
  description:
    "Discover past project work by keywords in session titles and outcomes. Omit query for recent work. Best matches first. Pass nextOffset as offset for more. Reuse known paths for rechecks.",
  parameters: memorySearchParameters,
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
  MEMORY_SEARCH_TOOL,
  JSONL_READ_TOOL,
  MANAGE_SKILLS_TOOL,
];

/** Bind the operation in code; model arguments cannot change which tool runs. */
export function canvasToolCommand(action: CanvasAction, value: unknown): CanvasCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected tool arguments");
  const input: CanvasToolInput = CANVAS_TOOL_INPUTS[action];
  const args = value as Record<string, unknown>;
  for (const key of Object.keys(args))
    if (!input.fields.includes(key as CanvasField))
      throw new Error(`Unexpected argument for ${canvasToolName(action)}: ${key}`);
  for (const key of input.required ?? []) if (args[key] === undefined) throw new Error(`${key} is required`);
  if (input.target && !args.taskId && (!args.context || !args.nodeId))
    throw new Error("Provide taskId, or context and nodeId");
  const command = canvasCommand({ ...args, action });
  // The first page refreshes a stale target. A later page still belongs to the original session.
  if (action === "inspect" && !command.offset) delete command.context;
  return command;
}
