import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { GIT_BRANCH_CUSTOM_TYPE, NODE_FOOTER_CUSTOM_TYPE, PROMPT_DISPLAY_CUSTOM_TYPE, PROMPT_OVERRIDE_CUSTOM_TYPE, type RawSessionEntry, type PromptImage, type PromptOverrideInput } from "../shared/types.js";
import { FILE_CHANGE_CUSTOM_TYPE } from "../shared/file-changes.js";
import { debugLog } from "./debug-log.js";
import { projectSession, promptDisplayTextMap, windowEntries } from "../shared/session.js";
import type { GraphRequestStatus } from "../shared/request-status.js";

export interface SessionData { header: Record<string, unknown>; entries: RawSessionEntry[] }
export interface GraphRequestReceipt {
  requestId: string;
  state: "queued" | "prepared" | "settled" | "interrupted" | "cancelled" | "rejected";
  nodeId?: string | null;
  text?: string;
  images?: PromptImage[];
  kind?: "steer" | "followUp";
  branchId?: string;
  runId?: string;
  result?: Pick<GraphRequestStatus, "nodeId" | "leafId" | "error">;
}
type LiveRequest = Pick<GraphRequestStatus, "nodeId" | "leafId"> & { status: "queued" | "running" | "idle" };
export interface BranchRecord {
  id: string;
  parentId: string;
  forkEntryId: string;
  requestId: string;
  request: { text: string; nodeId?: string | null; images?: PromptImage[]; provider?: string; modelId?: string; thinkingLevel?: string; timestamp?: string; promptOverride?: PromptOverrideInput };
  inherited: Record<string, string>;
  baseline: RawSessionEntry[];
  header: Record<string, unknown>;
  status: "prepared" | "running" | "idle" | "interrupted";
  runId: string;
  error?: string;
}
export const encodeSession = (data: SessionData) => [data.header, ...data.entries].map(e => JSON.stringify(e)).join("\n") + "\n";

function requestTurn(entries: RawSessionEntry[], receipt: GraphRequestReceipt) {
  const role = (entry: RawSessionEntry) => entry.type === "message"
    ? (entry.message as { role?: string } | undefined)?.role : undefined;
  const isPromptMarker = (entry: RawSessionEntry) => entry.type === "custom" && entry.customType === PROMPT_DISPLAY_CUSTOM_TYPE;
  const markerIndex = entries.findIndex(entry => isPromptMarker(entry)
    && (entry.data as { requestId?: string } | undefined)?.requestId === receipt.requestId);
  if (markerIndex < 0) return;
  const marker = entries[markerIndex]!;
  const targetId = (marker.data as { targetId?: unknown }).targetId;
  const ancestors = new Set([marker.id]);
  const userAt = entries.findIndex((entry, index) => {
    // Older records name their user directly. A preflight marker owns the
    // first descendant user reached before the next request's marker.
    if (typeof targetId === "string") return entry.id === targetId && role(entry) === "user";
    if (index <= markerIndex || !entry.parentId || !ancestors.has(entry.parentId) || isPromptMarker(entry)) return false;
    if (role(entry) === "user") return true;
    ancestors.add(entry.id);
    return false;
  });
  if (userAt < 0) return;
  const user = entries[userAt]!;
  const turn = new Set([user.id]);
  let leafId = user.id;
  let assistant: { stopReason?: string; errorMessage?: string } | undefined;
  for (let i = userAt + 1; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!entry.parentId || !turn.has(entry.parentId) || role(entry) === "user") continue;
    turn.add(entry.id);
    if (isPromptMarker(entry) || (entry.type === "custom" && entry.customType === PROMPT_OVERRIDE_CUSTOM_TYPE)) continue;
    leafId = entry.id;
    if (role(entry) === "assistant") assistant = entry.message as typeof assistant;
  }
  const prefix = !receipt.branchId || receipt.branchId === "main" ? "" : `${receipt.branchId}:`;
  return { nodeId: `turn:${prefix}${user.id}`, leafId: prefix + leafId, aborted: assistant?.stopReason === "aborted",
    ...(assistant?.stopReason === "error" || assistant?.stopReason === "aborted"
      ? { error: assistant.errorMessage ?? (assistant.stopReason === "aborted" ? "Execution stopped" : "Model request failed") } : {}) };
}

// Pi persists JSON, which omits optional undefined fields retained by providers
// in memory. Compare that representation without changing either source.
export function samePersistedValue(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(a, b) || (a !== undefined && b !== undefined
    && isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b))));
}

/**
 * Structural validation of already-parsed session data: the same checks
 * parseStrict runs on raw text, without a serialize-and-reparse round trip.
 */
export function validateSessionData(data: SessionData): void {
  const { header, entries } = data;
  if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id || header.version !== 3)
    throw new Error("Expected a Pi v3 session header");
  const byId = new Map<string, RawSessionEntry>();
  const types = new Set(["message", "model_change", "thinking_level_change", "usage", "compaction", "branch_summary", "custom", "custom_message", "context_edit", "label", "session_info"]);
  for (const entry of entries) {
    if (!entry || !types.has(entry.type) || typeof entry.id !== "string" || !entry.id || byId.has(entry.id)
      || (entry.parentId !== null && typeof entry.parentId !== "string") || typeof entry.timestamp !== "string")
      throw new Error("Invalid or duplicate session entry");
    // Pi's append-only format always writes a parent before its children. Multiple roots are valid.
    if (entry.parentId !== null && !byId.has(entry.parentId)) throw new Error(`Missing or cyclic parent of ${entry.id}`);
    if (entry.type === "message" && (!entry.message || typeof (entry.message as { role?: unknown }).role !== "string"))
      throw new Error(`Invalid message ${entry.id}`);
    byId.set(entry.id, entry);
  }
  for (const entry of entries) {
    const hasTarget = entry.type === "label" || entry.type === "context_edit";
    const ref = hasTarget ? entry.targetId : entry.type === "compaction" ? entry.firstKeptEntryId : undefined;
    if ((hasTarget || entry.type === "compaction") && (typeof ref !== "string" || !byId.has(ref))) throw new Error(`Missing reference in ${entry.id}`);
    // branch_summary.fromId may name the abandoned path outside an SDK-extracted session.
  }
}

export interface EntryPosition { byte: number; line: number; sessionId: string }

/** Validate before asking the SDK to interpret a file: its parser deliberately skips bad lines. */
export function parseStrict(raw: string, positions?: Map<string, EntryPosition>): SessionData {
  const values = [];
  let byte = 0, line = 0;
  for (const row of raw.split("\n")) {
    line++;
    if (row.trim()) {
      let entry;
      try { entry = JSON.parse(row); } catch { throw new Error(`Invalid session JSON at line ${line}`); }
      if (positions && values.length) positions.set(entry.id, { byte, line, sessionId: values[0].id });
      values.push(entry);
    }
    if (positions) byte += Buffer.byteLength(row) + 1;
  }
  const header = values.shift() as SessionData["header"];
  const entries = values as RawSessionEntry[];
  validateSessionData({ header, entries });
  return { header, entries };
}
export const readStrict = (file: string, positions?: Map<string, EntryPosition>) => parseStrict(readFileSync(file, "utf8"), positions);

/** Graph read routes accept regular files beneath the canonical session path. */
export function regularGraphFile(file: string): boolean {
  try { return lstatSync(file).isFile() && resolve(realpathSync(file)) === resolve(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Parsed sidecar values memoized by file identity (inode/mtime/size). Reopening
 * an unchanged graph skips re-reading and re-parsing its branch files; every
 * write replaces the file (temp + rename), changing the identity. Values are
 * treated as immutable: callers shallow-copy shells they mutate.
 */
const parsedFiles = new Map<string, { ino: number; mtimeMs: number; size: number; value: unknown }>();
const PARSED_FILES_LIMIT = 64;
const PARSED_FILES_BYTES = 96 << 20;
let parsedFilesBytes = 0;
function dropParsed(file: string) {
  const entry = parsedFiles.get(file);
  if (entry) { parsedFilesBytes -= entry.size; parsedFiles.delete(file); }
}
function readParsed<T>(file: string, read: () => T): T {
  let identity: { ino: number; mtimeMs: number; size: number } | undefined;
  try {
    const { ino, mtimeMs, size } = statSync(file);
    identity = { ino, mtimeMs, size };
  } catch { dropParsed(file); }
  if (identity) {
    const cached = parsedFiles.get(file);
    if (cached && cached.ino === identity.ino && cached.mtimeMs === identity.mtimeMs && cached.size === identity.size)
      return cached.value as T;
  }
  const value = read();
  if (identity) {
    dropParsed(file);
    parsedFiles.set(file, { ...identity, value });
    parsedFilesBytes += identity.size;
    // Oldest-first eviction by both file count and total bytes; the freshly
    // cached file always stays, even alone above the byte budget.
    while (parsedFiles.size > 1 && (parsedFiles.size > PARSED_FILES_LIMIT || parsedFilesBytes > PARSED_FILES_BYTES))
      dropParsed(parsedFiles.keys().next().value!);
  }
  return value;
}

/**
 * Replacing an existing file is refused while another process still holds it:
 * Windows reports EPERM/EACCES/EBUSY when antivirus, cloud sync or the indexer
 * has the destination or the fresh temp file open. Those holds last well under
 * a second, so retry instead of failing a write that will succeed next try.
 */
const renameRetryDelays = [10, 20, 50, 100, 200, 400];
const retryCell = new Int32Array(new SharedArrayBuffer(4));

/** Same-directory replacement; never truncate the sole good copy. */
export function durableWrite(file: string, text: string) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx");
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  for (let attempt = 0; ; attempt++) {
    try { renameSync(temp, file); return; }
    catch (error) {
      const locked = ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");
      if (!locked || attempt === renameRetryDelays.length) {
        // A temp nobody renames is litter; the caller's original error wins.
        try { rmSync(temp, { force: true }); } catch { /* report the rename failure */ }
        throw error;
      }
      Atomics.wait(retryCell, 0, 0, renameRetryDelays[attempt]!);
    }
  }
}

/** Branch sidecar next to the session file; removed together with it. */
export const graphDir = (main: string) => `${resolve(main)}.pix-tree`;

/**
 * A session's last activity: the newest of the main file's mtime and the
 * conversation writes in its branch sidecar. Lists and snapshots must agree on
 * this value — the panel ranks rows by it, so a branch run has to float the
 * session row even though the main file itself never changed. Only branch
 * transcripts and checkpoints count as activity: owner.json/cursor.json are
 * ownership and view bookkeeping written by merely opening or switching, and
 * must not float the session. The fallback (whatever the caller knows) stands
 * in when nothing can be stat'ed.
 */
export function sessionModifiedAt(main: string, fallback: string): string {
  let newest = "";
  const consider = (iso: string) => {
    if (iso > newest) newest = iso;
  };
  try {
    consider(statSync(main).mtime.toISOString());
  } catch { /* deleted mid-listing */ }
  try {
    const dir = graphDir(main);
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl") && !name.endsWith(".checkpoint")) continue;
      try { consider(statSync(join(dir, name)).mtime.toISOString()); } catch { /* raced delete */ }
    }
  } catch { /* no branch sidecar */ }
  return newest || fallback;
}

/**
 * `canonical()` re-prefixes a branch's own entries, so an inherited value is
 * either the entry's own id (inherited from main) or that same entry as an
 * ancestor names it. Any other value collapses two entries onto one id, which
 * duplicates or drops graph nodes instead of failing where it happened.
 */
function inheritsConsistently(record: BranchRecord) {
  const baseline = new Set(record.baseline.map(entry => entry.id));
  const seen = new Set<string>();
  for (const [id, canonical] of Object.entries(record.inherited)) {
    if (!baseline.has(id) || (canonical !== id && !canonical.endsWith(`:${id}`)) || seen.has(canonical)) return false;
    seen.add(canonical);
  }
  return true;
}

/**
 * Windows recycles pids aggressively: a lock outlives its force-killed owner
 * as soon as an unrelated process reuses the number, and the plain signal
 * probe then reports the holder alive forever. Before honoring a live
 * holder, also require its process image to look like Pi (packaged PiX, dev
 * electron, or the node-based remote host server).
 */
function holderLooksLikePi(pid: number): boolean {
  let probe: ReturnType<typeof spawnSync>;
  try {
    probe =
      process.platform === "win32"
        ? spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true })
        : spawnSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" });
  } catch {
    return true;
  }
  if (probe.error) return true;
  return probe.status === 0 && /pix|electron|node/i.test(String(probe.stdout ?? ""));
}
function localGraphOwnerIsLive(pid: number) {
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; }
  return holderLooksLikePi(pid);
}

/** Canonicalized clones keyed by source entry: branch entries are shared
 * through the parse cache, so unchanged branches reuse identical clones. */
const canonicalClones = new WeakMap<RawSessionEntry, RawSessionEntry>();

export class GraphFiles {
  readonly dir: string;
  readonly records = new Map<string, BranchRecord>();
  leafId: string | null = null;
  hasSavedLeaf = false;
  private locked = false;
  readonly recoveryMessages: string[] = [];
  readonly unavailableBranchMetadata: string[] = [];
  readonly recoveredInputs: Array<{ requestId: string; text: string; nodeId?: string | null; images?: PromptImage[] }> = [];
  constructor(readonly main: string) {
    this.dir = graphDir(main);
  }
  path(id: string) {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error("Invalid branch ID");
    return join(this.dir, `${id}.jsonl`);
  }
  private origin(id: string) { return `${this.path(id)}.origin.json`; }
  checkpointPath(id: string) { return `${this.path(id)}.checkpoint`; }
  requestFile(requestId: string) {
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) throw new Error("Invalid request ID");
    return join(this.dir, `request-${requestId}.json`);
  }
  saveRequest(receipt: GraphRequestReceipt) {
    durableWrite(this.requestFile(receipt.requestId), JSON.stringify(receipt) + "\n");
  }
  finishRequest(receipt: GraphRequestReceipt, state: "settled" | "interrupted", entries: RawSessionEntry[], error?: string) {
    const { aborted, ...result } = requestTurn(entries, receipt) ?? {};
    this.saveRequest({ ...receipt, state: aborted ? "interrupted" : state, result: { ...result, ...(error ? { error } : {}) } });
  }
  /** Consult one receipt without loading, locking or repairing the session tree. */
  requestStatus(requestId: string, live?: (branchId?: string) => LiveRequest): GraphRequestStatus | undefined {
    const file = this.requestFile(requestId);
    let receipt: GraphRequestReceipt;
    try {
      if (!regularGraphFile(file)) return existsSync(file) ? { requestId, status: "unknown" } : undefined;
      receipt = JSON.parse(readFileSync(file, "utf8"));
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      return { requestId, status: "unknown" };
    }
    if (receipt?.requestId !== requestId || existsSync(join(this.dir, "delete-pending.json"))
      || (receipt.branchId !== undefined && (typeof receipt.branchId !== "string" || !/^[a-zA-Z0-9-]+$/.test(receipt.branchId)))
      || (receipt.runId !== undefined && typeof receipt.runId !== "string"))
      return { requestId, status: "unknown" };
    const { state, branchId, runId, result } = receipt;
    const identity = { requestId, ...(branchId ? { branchId } : {}), ...(runId ? { runId } : {}) };
    if (state === "cancelled") return { ...identity, status: state };
    let status: GraphRequestStatus["status"];
    if (state === "settled" || state === "interrupted" || state === "rejected") status = state;
    else if (state === "queued" || state === "prepared") {
      const activity = live?.(branchId);
      if (activity && activity.status !== "idle") return { ...identity, ...activity, status: activity.status };
      status = activity?.status === "idle" || !this.mayHaveWriter() ? "interrupted" : "unknown";
    } else status = "unknown";
    if (status === "unknown") return { ...identity, status };
    // Older receipts can recover the exact result from a tagged transcript.
    // A previously settled receipt with an error may represent a stopped turn.
    let output = result;
    if ((!output && (state === "prepared" || typeof receipt.text === "string"))
      || (state === "settled" && typeof output?.error === "string")) {
      try {
        const source = branchId && branchId !== "main" ? this.path(branchId) : this.main;
        if (regularGraphFile(source)) {
          const turn = requestTurn(readParsed(source, () => readStrict(source)).entries, receipt);
          if (turn?.aborted && status === "settled") status = "interrupted";
          output ??= turn;
        }
      } catch { /* Unavailable source is not evidence of a different turn. */ }
    }
    const error = typeof output?.error === "string" ? output.error
      : status === "interrupted" ? "Execution interrupted; saved input retained." : undefined;
    return { ...identity, status, ...(output ? { resultKnown: true } : {}),
      ...(typeof output?.nodeId === "string" ? { nodeId: output.nodeId } : {}),
      ...(typeof output?.leafId === "string" ? { leafId: output.leafId } : {}), ...(error ? { error } : {}) };
  }
  private mayHaveWriter() {
    let owner: { pid?: unknown; host?: unknown };
    try {
      const file = join(this.dir, "owner.json");
      if (!regularGraphFile(file)) return existsSync(file);
      owner = JSON.parse(readFileSync(file, "utf8"));
    }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
    if (owner?.host !== hostname() || typeof owner.pid !== "number" || !Number.isSafeInteger(owner.pid)
      || owner.pid <= 0 || owner.pid > 0x7fffffff) return true;
    return localGraphOwnerIsLive(owner.pid);
  }
  private saveJson(file: string, value: unknown) {
    if (existsSync(file)) {
      const previous = readFileSync(file, "utf8");
      try { JSON.parse(previous); durableWrite(`${file}.bak`, previous); } catch (e) { debugLog("graph-files: backup skipped, previous file corrupt", e); }
    }
    durableWrite(file, JSON.stringify(value) + "\n");
  }
  private readJson(file: string, readOnly = false) {
    try { return JSON.parse(readFileSync(file, "utf8")); }
    catch (error) {
      if (!existsSync(`${file}.bak`)) throw error;
      const backup = readFileSync(`${file}.bak`, "utf8");
      const value = JSON.parse(backup);
      if (!readOnly) {
        if (existsSync(file)) copyFileSync(file, `${file}.damaged-${randomUUID()}`);
        durableWrite(file, backup);
      }
      this.recoveryMessages.push(`${readOnly ? "Read backup metadata" : "Recovered metadata"}: ${basename(file)}`);
      return value;
    }
  }
  private readOrigin(name: string, readOnly: boolean): BranchRecord {
    const file = join(this.dir, name);
    // The baseline can be shared, while a writer updates status on its own copy.
    const record = { ...readParsed(file, () => this.readJson(file, readOnly)) } as BranchRecord;
    if (basename(this.origin(record.id)) !== name || !record.inherited || typeof record.request?.text !== "string"
      || !inheritsConsistently(record) || !["prepared", "running", "idle", "interrupted"].includes(record.status))
      throw new Error("Invalid branch origin");
    validateSessionData({ header: record.header, entries: record.baseline });
    return record;
  }

  /** Read the one transcript containing the saved leaf, including its inherited prefix. */
  readRequestWindow(leafId: string, limit: number, bytes: number) {
    const separator = leafId.indexOf(":");
    if (separator < 0) {
      if (!regularGraphFile(this.main)) throw new Error("Task transcript is unavailable");
      const text = readFileSync(this.main, "utf8");
      // Pi can append the next turn in another process while this history is read.
      const { entries } = parseStrict(text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1));
      if (!entries.some(entry => entry.id === leafId)) throw new Error("Task result leaf is unavailable");
      return windowEntries(entries, leafId, limit, bytes);
    }
    const branchId = leafId.slice(0, separator), origin = this.origin(branchId);
    for (const file of [origin, `${origin}.bak`, this.path(branchId), this.checkpointPath(branchId)]) {
      if (existsSync(file) && !regularGraphFile(file)) throw new Error("Expected a regular graph file");
    }
    const record = this.readOrigin(basename(origin), true);
    const { entries } = this.readBranch(record, { readOnly: true });
    const leaf = entries.find(entry => this.canonical(record, entry.id) === leafId);
    if (!leaf) throw new Error("Task result leaf is unavailable");
    const page = windowEntries(entries, leaf.id, limit, bytes);
    return { ...page, entries: page.entries.map(entry => this.canonicalEntry(record, entry)) };
  }
  acquire() {
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, "owner.json");
    if (existsSync(file)) {
      // A corrupt or shapeless lock guards nothing: replace it.
      let owner: { pid?: unknown; host?: unknown } | undefined;
      try { owner = JSON.parse(readFileSync(file, "utf8")); } catch { owner = undefined; }
      if (!owner || typeof owner.pid !== "number" || !Number.isInteger(owner.pid)) {
        rmSync(file, { force: true });
      } else if (owner.host !== hostname()) {
        throw new Error(`Session graph is owned by another host (${String(owner.host)}); this computer is ${hostname()}. `
          + "If this session is shared, close it in PiX on the owning computer, then reopen it here. "
          + `If this is an independent copy, remove only the copied lock file "${file}", then reopen the session. `
          + "Keep the session file and all other branch files.");
      } else {
        if (localGraphOwnerIsLive(owner.pid))
          throw new Error("Session graph is already open in another PiX process");
        rmSync(file, { force: true });
      }
    }
    const fd = openSync(file, "wx");
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid, host: hostname() })); fsyncSync(fd); }
    finally { closeSync(fd); }
    this.locked = true;
  }
  release() {
    if (this.locked) rmSync(join(this.dir, "owner.json"), { force: true });
    this.locked = false;
  }
  load({ readOnly = false }: { readOnly?: boolean } = {}) {
    if (readOnly && !existsSync(this.dir)) return;
    if (!readOnly) this.finishDeletion();
    const cursor = join(this.dir, "cursor.json");
    if (existsSync(cursor)) {
      try {
        const leaf = this.readJson(cursor, readOnly).leafId;
        if (leaf !== null && typeof leaf !== "string") throw new Error("Invalid saved leaf");
        this.leafId = leaf; this.hasSavedLeaf = true;
      }
      catch { this.recoveryMessages.push("Saved selection unavailable; using the session's last persisted entry"); }
    }
    this.unavailableBranchMetadata.length = 0;
    const origins = new Set<string>();
    for (const name of readdirSync(this.dir)) {
      if (/\.jsonl\.origin\.json(?:\.bak)?$/.test(name)) origins.add(name.replace(/\.bak$/, ""));
      // A source/checkpoint without its origin still represents a branch. It
      // must not disappear from exports just because load cannot identify it.
      if (/^[a-zA-Z0-9-]+\.jsonl(?:\.checkpoint)?$/.test(name) && !/^main-(?:damaged|legacy)-/.test(name))
        origins.add(`${name.replace(/\.checkpoint$/, "")}.origin.json`);
    }
    for (const name of origins) {
      let record: BranchRecord;
      try {
        record = this.readOrigin(name, readOnly);
      }
      catch {
        this.unavailableBranchMetadata.push(name);
        this.recoveryMessages.push(`Branch metadata unavailable; original session retained: ${name}`);
        continue;
      }
      if (!readOnly && record.status === "prepared" && !existsSync(this.path(record.id))) {
        const initial = encodeSession({ header: record.header, entries: record.baseline });
        durableWrite(this.path(record.id), initial);
        durableWrite(this.checkpointPath(record.id), initial);
      }
      const interrupted = !readOnly && (record.status === "prepared" || record.status === "running");
      if (interrupted) {
        record.status = "interrupted";
        record.error = "Execution interrupted; saved input retained. No tools were automatically replayed.";
      }
      this.records.set(record.id, record);
      if (interrupted) this.save(record);
    }
    // Durable intent is written before calling Pi. Keep interrupted input visible
    // after restart, including failures before Pi appended its first user message.
    for (const name of readdirSync(this.dir).filter(n => /^request-[a-zA-Z0-9-]+\.json$/.test(n))) {
      try {
        const input = this.readJson(join(this.dir, name), readOnly);
        const uncommitted = input.state === "prepared" || input.state === "queued"
          || (input.state === "interrupted" && typeof input.result?.nodeId !== "string");
        if (uncommitted && typeof input.text === "string")
          this.recoveredInputs.push({ requestId: input.requestId, text: input.text, nodeId: input.nodeId, images: input.images });
      } catch { this.recoveryMessages.push(`Saved input unavailable; original retained: ${name}`); }
    }
  }
  save(record: BranchRecord) {
    this.saveJson(this.origin(record.id), record);
    this.records.set(record.id, record);
  }
  saveLeaf(leafId: string | null) {
    this.saveJson(join(this.dir, "cursor.json"), { leafId });
    this.leafId = leafId;
    this.hasSavedLeaf = true;
  }
  /** Finish an interrupted deletion forwards; the journal contains only retained data. */
  finishDeletion() {
    const journal = join(this.dir, "delete-pending.json");
    if (!existsSync(journal)) return;
    const plan = JSON.parse(readFileSync(journal, "utf8")) as { writes: Record<string, string>; removes: string[] };
    const allowed = (name: string) => name === "cursor.json" || name === "cursor.json.bak"
      || /^[a-zA-Z0-9-]+\.jsonl(?:\.[a-zA-Z0-9.-]+)?$/.test(name)
      || /^(?:request-|main-damaged-|main-legacy-)[a-zA-Z0-9.-]+$/.test(name);
    // Validate every target before touching any file, including recovery after restart.
    if (!plan.writes || !Array.isArray(plan.removes)
      || Object.entries(plan.writes).some(([name, value]) => (name !== "main" && name !== "cursor.json"
        && !/^[a-zA-Z0-9-]+\.jsonl(?:\.origin\.json|\.checkpoint)?$/.test(name)
        && !/^request-[a-zA-Z0-9-]+\.json$/.test(name)) || typeof value !== "string")
      || plan.removes.some(name => typeof name !== "string" || !allowed(name)))
      throw new Error("Invalid node deletion journal");
    for (const [name, value] of Object.entries(plan.writes)) {
      if (plan.removes.includes(name)) throw new Error("Conflicting node deletion journal");
      if (name === "main" || name.endsWith(".jsonl") || name.endsWith(".checkpoint")) parseStrict(value);
      else {
        const data = JSON.parse(value);
        if (name === "cursor.json") {
          if (data.leafId !== null && typeof data.leafId !== "string") throw new Error("Invalid deletion cursor");
        } else if (/^request-[a-zA-Z0-9-]+\.json$/.test(name)) {
          if (`request-${data.requestId}.json` !== name || !["settled", "cancelled"].includes(data.state))
            throw new Error("Invalid deletion request receipt");
        } else {
          if (`${data.id}.jsonl.origin.json` !== name || !data.inherited || typeof data.request?.text !== "string"
            || !inheritsConsistently(data))
            throw new Error("Invalid deletion branch metadata");
          parseStrict(encodeSession({ header: data.header, entries: data.baseline }));
        }
      }
    }
    for (const [name, value] of Object.entries(plan.writes))
      durableWrite(name === "main" ? this.main : join(this.dir, name), value);
    for (const name of plan.removes) rmSync(join(this.dir, name), { force: true });
    rmSync(journal);
  }
  /** Permanently prune a user turn, its owned display marker, and descendants from every source and saved copy. */
  deleteNode(userEntryId: string, leafId: string | null) {
    const main = readStrict(this.main);
    const sources = [...this.records.values()].map(record => ({ record, data: readStrict(this.path(record.id)) }));
    const entries = new Map(main.entries.map(entry => [entry.id, entry]));
    for (const { record, data } of sources)
      for (const entry of this.delta(record, data)) entries.set(entry.id, entry);
    const root = entries.get(userEntryId);
    if (root?.type !== "message" || (root.message as { role?: string })?.role !== "user")
      throw new Error("Node no longer exists");
    const children = new Map<string, string[]>();
    for (const entry of entries.values()) {
      if (!entry.parentId) continue;
      const siblings = children.get(entry.parentId) ?? [];
      siblings.push(entry.id); children.set(entry.parentId, siblings);
    }
    const removed = new Set<string>();
    // New prompt-display records are persisted immediately before their user
    // message, so they are ancestors rather than descendants of the turn.
    // Delete only that direct owned marker; never sweep its other children.
    const displayParent = root.parentId ? entries.get(root.parentId) : undefined;
    const displayData = displayParent?.type === "custom" && displayParent.customType === PROMPT_DISPLAY_CUSTOM_TYPE
      ? displayParent.data as { targetId?: unknown; text?: unknown; requestId?: unknown } | undefined : undefined;
    if (displayParent && (typeof displayData?.text === "string" || typeof displayData?.requestId === "string")
      && (displayData.targetId === undefined || displayData.targetId === userEntryId)) removed.add(displayParent.id);
    const pending = [userEntryId];
    while (pending.length) {
      const id = pending.pop()!;
      if (removed.has(id)) continue;
      removed.add(id);
      for (const child of children.get(id) ?? []) pending.push(child);
    }
    // Labels are session-wide bookmarks, even when appended on a later path.
    // Retain labels targeting surviving entries; prune() reparents their records.
    for (const entry of entries.values())
      if (entry.type === "label" && typeof entry.targetId === "string" && !removed.has(entry.targetId)) removed.delete(entry.id);
    // Metadata elsewhere can refer to an abandoned branch. Remove that metadata,
    // retaining its children and their original message ancestry.
    for (const entry of entries.values()) {
      const ref = entry.type === "label" || entry.type === "context_edit" ? entry.targetId
        : entry.type === "branch_summary" ? entry.fromId
        : entry.type === "custom" && entry.customType === PROMPT_DISPLAY_CUSTOM_TYPE
          ? (entry.data as { targetId?: unknown } | undefined)?.targetId : undefined;
      if (typeof ref === "string" && removed.has(ref)) removed.add(entry.id);
      if (entry.type === "compaction" && !removed.has(entry.id) && removed.has(String(entry.firstKeptEntryId)))
        throw new Error("A retained compaction depends on this node");
    }
    const deletedRequestIds = new Set<string>();
    for (const id of removed) {
      const entry = entries.get(id);
      if (entry?.type !== "custom" || entry.customType !== PROMPT_DISPLAY_CUSTOM_TYPE) continue;
      const requestId = (entry.data as { requestId?: unknown } | undefined)?.requestId;
      if (typeof requestId === "string") deletedRequestIds.add(requestId);
    }
    const ancestor = (id: string | null) => {
      while (id && removed.has(id)) id = entries.get(id)?.parentId ?? null;
      return id;
    };
    const prune = (list: RawSessionEntry[], canonical = (id: string) => id) => {
      const local = new Map(list.map(entry => [entry.id, entry]));
      return list.filter(entry => !removed.has(canonical(entry.id))).map(entry => {
        let parentId = entry.parentId;
        while (parentId && removed.has(canonical(parentId))) parentId = local.get(parentId)?.parentId ?? null;
        return parentId === entry.parentId ? entry : { ...entry, parentId };
      });
    };
    const writes: Record<string, string> = {};
    const removes = new Set<string>();
    const names = readdirSync(this.dir);
    const mainChanged = main.entries.some(entry => removed.has(entry.id));
    if (mainChanged) {
      const next = encodeSession({ ...main, entries: prune(main.entries) });
      parseStrict(next); writes.main = next;
      for (const name of names)
        if (/^main-(?:damaged|legacy)-/.test(name)) removes.add(name);
    }
    const affected = new Set<string>();
    for (const { record, data } of sources) {
      const canonical = (id: string) => this.canonical(record, id);
      if (!removed.has(record.forkEntryId) && !data.entries.some(entry => removed.has(canonical(entry.id)))) continue;
      affected.add(record.id);
      const retained = prune(data.entries, canonical);
      const hasTurns = retained.some(entry => !Object.hasOwn(record.inherited, entry.id)
        && entry.type === "message" && (entry.message as { role?: string })?.role === "user");
      for (const name of names) if (name.startsWith(`${record.id}.jsonl`)) removes.add(name);
      if (!hasTurns) continue;
      const next = encodeSession({ ...data, entries: retained });
      parseStrict(next);
      const keptIds = new Set(retained.map(entry => entry.id));
      const updated: BranchRecord = { ...record, baseline: prune(record.baseline, canonical),
        inherited: Object.fromEntries(Object.entries(record.inherited).filter(([id]) => keptIds.has(id))),
        forkEntryId: ancestor(record.forkEntryId) ?? "", request: { text: "" }, requestId: "",
        runId: randomUUID(), status: "idle", error: undefined };
      for (const [name, value] of [
        [basename(this.path(record.id)), next], [basename(this.checkpointPath(record.id)), next],
        [basename(this.origin(record.id)), JSON.stringify(updated) + "\n"],
      ]) { writes[name!] = value!; removes.delete(name!); }
    }
    const deletedInputs = new Set<string>();
    const promptTexts = promptDisplayTextMap([...entries.values()]);
    for (const id of removed) {
      const entry = entries.get(id)!;
      if (entry.type !== "message" || (entry.message as { role?: string })?.role !== "user") continue;
      const message = projectSession([entry], entry.id).messages[0]!;
      let parent = entry.parentId ? entries.get(entry.parentId) : undefined;
      while (parent && !(parent.type === "message" && (parent.message as { role?: string })?.role === "user"))
        parent = parent.parentId ? entries.get(parent.parentId) : undefined;
      deletedInputs.add(JSON.stringify([parent ? `turn:${parent.id}` : null,
        promptTexts.get(entry.id) ?? message.text, message.images ?? []]));
    }
    for (const name of names.filter(name => /^request-[a-zA-Z0-9-]+\.json$/.test(name))) {
      const request = JSON.parse(readFileSync(join(this.dir, name), "utf8"));
      if (request.state === "rejected") continue;
      const targetRemoved = removed.has(String(request.nodeId ?? "").replace(/^turn:/, ""));
      const resultRemoved = removed.has(String(request.result?.nodeId ?? "").replace(/^turn:/, ""));
      const unfinished = ["queued", "prepared", "interrupted"].includes(request.state);
      const deletedInput = (request.state === "prepared" || request.state === "interrupted")
        && deletedInputs.has(JSON.stringify([request.nodeId ?? null, request.text, request.images ?? []]));
      // Keep independent unfinished inputs, even when their source file was pruned.
      if (targetRemoved || resultRemoved || deletedRequestIds.has(String(request.requestId ?? ""))
        || ((request.branchId && request.branchId !== "main" ? affected.has(request.branchId) : mainChanged)
          && ((!request.result?.nodeId && !unfinished) || deletedInput))) {
        // Retain only the deduplication receipt, never deleted prompt text or images.
        // Otherwise retrying an acknowledged request can execute its tools again.
        writes[name] = JSON.stringify({ requestId: name.slice(8, -5), state: unfinished || resultRemoved ? "cancelled" : "settled" }) + "\n";
        for (const copy of names) if (copy.startsWith(`${name}.`)) removes.add(copy);
      }
    }
    writes["cursor.json"] = JSON.stringify({ leafId: ancestor(leafId) }) + "\n";
    removes.add("cursor.json.bak");
    durableWrite(join(this.dir, "delete-pending.json"), JSON.stringify({ writes, removes: [...removes] }) + "\n");
    this.finishDeletion();
    return ancestor(leafId);
  }
  /**
   * Non-empty line count of the main file, scanned as raw bytes without
   * decoding. The SDK's parser silently skips malformed lines, so a manager
   * opened through the SDK must account for every record on disk; null means
   * the file is empty and the SDK will initialize it.
   */
  countMainLines(): number | null {
    if (statSync(this.main).size === 0) return null;
    const fd = openSync(this.main, "r");
    try {
      const buffer = Buffer.allocUnsafe(1 << 16);
      let count = 0, content = false, read: number;
      while ((read = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        for (let i = 0; i < read; i++) {
          const byte = buffer[i]!;
          if (byte === 10) { if (content) { count++; content = false; } }
          else if (byte !== 32 && byte !== 9 && byte !== 11 && byte !== 12 && byte !== 13) content = true;
        }
      }
      if (content) count++;
      return count;
    } finally { closeSync(fd); }
  }
  readMain(migrate: (entries: unknown[]) => SessionData) {
    const original = readFileSync(this.main, "utf8");
    try { return parseStrict(original); } catch (e) { debugLog("graph-files: strict main parse failed, recovering", e); }
    const lines = original.trimEnd().split("\n");
    let incomplete = false;
    // Only a syntactically incomplete final record is eligible for automatic
    // recovery. Broken parents, duplicate IDs and corruption in the middle fail closed.
    try { JSON.parse(lines.at(-1)!); } catch { lines.pop(); incomplete = true; }
    const values = lines.filter(line => line.trim()).map(line => JSON.parse(line));
    const version = values[0]?.version ?? 1;
    let data: SessionData;
    if (values[0]?.type === "session" && (version === 1 || version === 2))
      data = migrate(structuredClone(values));
    else data = { header: values[0], entries: values.slice(1) };
    const recovered = encodeSession(data);
    parseStrict(recovered);
    durableWrite(join(this.dir, `main-${incomplete ? "damaged" : "legacy"}-${randomUUID()}.jsonl`), original);
    if (readFileSync(this.main, "utf8") !== original) throw new Error("Main session changed during recovery");
    durableWrite(this.main, recovered);
    this.recoveryMessages.push(incomplete ? "Recovered complete main-session records; incomplete original retained" : "Upgraded session with Pi SDK; original retained");
    return data;
  }
  sealMain(memory: SessionData) {
    if (!samePersistedValue(readStrict(this.main), memory)) throw new Error("Main session persistence differs from memory");
    const fd = openSync(this.main, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  readBranch(record: BranchRecord, { readOnly = false }: { readOnly?: boolean } = {}): SessionData {
    const file = this.path(record.id);
    if (readOnly && record.status === "prepared" && !existsSync(file))
      return { header: record.header, entries: record.baseline };
    // Parse and recover the same captured bytes while another process can append.
    let original: string | undefined;
    try {
      return readParsed(file, () => parseStrict(readFileSync(file, "utf8")));
    }
    catch (error) {
      try { original = readFileSync(file, "utf8"); } catch { /* source missing; checkpoint below */ }
      if (!readOnly) {
        record.error = `Source needs recovery; original retained: ${String(error)}`;
        record.status = "interrupted";
        this.recoveryMessages.push(record.error);
      }
      if (original !== undefined) {
        const raw = original.trimEnd();
        const prefix = raw.slice(0, raw.lastIndexOf("\n") + 1);
        try {
          const data = parseStrict(prefix);
          this.delta(record, data);
          if (!readOnly) {
            durableWrite(`${file}.recovered`, encodeSession(data));
            this.save(record);
          } else {
            let completeTail = false;
            try { JSON.parse(raw.slice(raw.lastIndexOf("\n") + 1)); completeTail = true; } catch {}
            if (completeTail) this.recoveryMessages.push(`Read branch prefix; invalid final record retained: ${record.id}: ${String(error)}`);
          }
          return data;
        } catch (e) { debugLog(`graph-files: branch ${record.id} prefix recovery failed`, e); }
      }
      const checkpoint = readStrict(this.checkpointPath(record.id));
      if (readOnly) this.recoveryMessages.push(`Read branch checkpoint; source unavailable: ${record.id}`);
      else this.save(record);
      return checkpoint;
    }
  }
  /**
   * The checkpoint only mirrors the source written or verified immediately
   * before it, so a refused replacement costs recovery redundancy, not the
   * session: fail the source write instead of the caller that already holds it.
   */
  private saveCheckpoint(record: BranchRecord, encoded: string) {
    try { durableWrite(this.checkpointPath(record.id), encoded); }
    catch (error) { debugLog(`graph-files: checkpoint for ${record.id} not refreshed`, error); }
  }
  create(record: BranchRecord, data: SessionData) {
    const encoded = encodeSession(data);
    parseStrict(encoded);
    // Origin includes the initial snapshot, so a crash before file creation is recoverable.
    this.save(record);
    durableWrite(this.path(record.id), encoded);
    this.saveCheckpoint(record, encoded);
  }
  seal(record: BranchRecord, memory: SessionData) {
    const disk = readStrict(this.path(record.id));
    if (!samePersistedValue(disk, memory)) throw new Error("Session persistence differs from memory; original retained");
    const fd = openSync(this.path(record.id), "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    this.saveCheckpoint(record, encodeSession(disk));
    return disk;
  }
  canonical(record: BranchRecord, id: string) { return Object.hasOwn(record.inherited, id) ? record.inherited[id]! : `${record.id}:${id}`; }
  private canonicalEntry(record: BranchRecord, entry: RawSessionEntry) {
    const copy = structuredClone(entry);
    copy.id = this.canonical(record, entry.id);
    copy.parentId = entry.parentId !== null ? this.canonical(record, entry.parentId)
      : Object.hasOwn(record.inherited, entry.id) ? null : record.forkEntryId || null;
    for (const key of ["targetId", "firstKeptEntryId", "fromId"])
      if (typeof copy[key] === "string" && copy[key] !== "root") copy[key] = this.canonical(record, copy[key] as string);
    if (copy.type === "custom" && copy.customType === PROMPT_DISPLAY_CUSTOM_TYPE) {
      const data = copy.data as { targetId?: unknown; text?: unknown } | undefined;
      if (typeof data?.targetId === "string") copy.data = { ...data, targetId: this.canonical(record, data.targetId) };
    }
    return copy;
  }
  delta(record: BranchRecord, data: SessionData, reuse = false) {
    const byId = new Map(data.entries.map(e => [e.id, e]));
    for (const entry of record.baseline)
      if (!samePersistedValue(entry, byId.get(entry.id))) throw new Error(`Branch baseline changed: ${record.id}`);
    const base = new Set(record.baseline.map(e => e.id));
    const cached = reuse ? canonicalClones : undefined;
    return data.entries.filter(e => !base.has(e.id)).map(entry => {
      const previous = cached?.get(entry);
      if (previous) return previous;
      const copy = this.canonicalEntry(record, entry);
      // Session names and labels on copied history are session-wide SDK state.
      // Keep their provenance without overwriting the main session's metadata.
      if (copy.type === "session_info" || (copy.type === "label" && typeof entry.targetId === "string" && entry.targetId in record.inherited)) {
        const metadata = { type: "custom", id: copy.id, parentId: copy.parentId, timestamp: copy.timestamp,
          customType: "pix.branch-metadata", data: copy } as RawSessionEntry;
        cached?.set(entry, metadata);
        return metadata;
      }
      cached?.set(entry, copy);
      return copy;
    });
  }
  /** Construct a standalone export. Missing or incompatible data fails the entire export. */
  candidate(main: SessionData, checkpoints?: ReadonlyMap<string, SessionData | Error>) {
    const entries = [...main.entries];
    const known = new Map(entries.map(e => [e.id, e]));
    const pending = new Map(this.records);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [id, record] of pending) {
        if (checkpoints ? !checkpoints.has(id) : !existsSync(this.checkpointPath(id))) continue;
        let delta: RawSessionEntry[];
        try {
          const source = checkpoints ? checkpoints.get(id)! : readStrict(this.checkpointPath(id));
          if (source instanceof Error) throw source;
          delta = this.delta(record, source);
          if (delta.some(e => (e.type === "custom" && ![NODE_FOOTER_CUSTOM_TYPE, PROMPT_DISPLAY_CUSTOM_TYPE, PROMPT_OVERRIDE_CUSTOM_TYPE, GIT_BRANCH_CUSTOM_TYPE, FILE_CHANGE_CUSTOM_TYPE, "pix.branch-metadata"].includes(String(e.customType)))
            || e.type === "custom_message")) throw new Error("Extension state needs a compatible export adapter; source retained");
        } catch (error) {
          throw new Error(`Cannot export branch ${id}: ${String(error)}`);
        }
        if (record.forkEntryId && !known.has(record.forkEntryId)) continue;
        for (const entry of delta) {
          const previous = known.get(entry.id);
          if (previous) {
            if (!samePersistedValue(previous, entry)) throw new Error(`Conflicting exported entry: ${entry.id}`);
          } else {
            if (entry.parentId && !known.has(entry.parentId)) throw new Error(`Missing export parent: ${entry.id}`);
            entries.push(entry); known.set(entry.id, entry);
          }
        }
        pending.delete(id); changed = true;
      }
    }
    if (pending.size) throw new Error(`Missing export sources or parents: ${[...pending.keys()].join(", ")}`);
    const result = { header: main.header, entries };
    parseStrict(encodeSession(result));
    return result;
  }
}
