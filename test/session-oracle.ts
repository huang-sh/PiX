/**
 * Differential oracle for session projections.
 *
 * Later units replace the projection path (or the snapshot that carries it):
 * `assertSameProjection(baseline, candidate)` settles whether the two agree on
 * nodes, edges, messages and the serialized payload the desktop receives, and
 * names the first difference when they do not.
 *
 * The payload built here is the same construction `PiRuntime.snapshot()` caches
 * (`session-oracle.test.ts` pins it against the live runtime, so it cannot drift
 * into a paraphrase of the real wire shape).
 */
import assert from "node:assert/strict";
import { projectSession, SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES, windowEntries } from "../src/shared/session.js";
import type { BranchMessage, GraphEdge, GraphNode, RawSessionEntry, SessionProjection } from "../src/shared/types.js";

export type Projector = (entries: RawSessionEntry[], leaf: string | null) => SessionProjection;

/** One side of a comparison: what the code under test projects, from what. */
export interface ProjectionCase {
  label: string;
  entries: RawSessionEntry[];
  leaf: string | null;
  /** Defaults to the production `projectSession`. */
  project?: Projector;
}

export const projectionCase = (
  label: string,
  entries: RawSessionEntry[],
  leaf: string | null,
  project?: Projector,
): ProjectionCase => ({ label, entries, leaf, ...(project ? { project } : {}) });

export interface OracleBundle {
  nodes: GraphNode[];
  edges: GraphEdge[];
  messages: BranchMessage[];
  /** The parsed wire form: what `JSON.stringify` puts on the desktop channel. */
  payload: Record<string, unknown>;
}

/** The wire projection `snapshot()` builds for one (entries, leaf). */
export function wireProjection(entries: RawSessionEntry[], leaf: string | null, project: Projector = projectSession) {
  const projection = project(entries, leaf);
  const window = windowEntries(entries, leaf, SNAPSHOT_TURN_LIMIT, SNAPSHOT_WINDOW_BYTES);
  // Messages ride the same turn boundary as the entry window; the ids the
  // window kept decide which of the projection's messages cross the wire.
  const windowIds = new Set(window.entries.map((entry) => entry.id));
  const messages = projection.messages.filter((message) => windowIds.has(message.entryId));
  return { ...projection, messages, ...(window.hasEarlier ? { messagesHasEarlier: true } : {}) };
}

export function oracleBundle(input: ProjectionCase): OracleBundle {
  const projection = (input.project ?? projectSession)(input.entries, input.leaf);
  const wire = wireProjection(input.entries, input.leaf, input.project ?? projectSession);
  return {
    nodes: projection.nodes,
    edges: projection.edges,
    messages: projection.messages,
    payload: JSON.parse(JSON.stringify(wire)) as Record<string, unknown>,
  };
}

export const bundleSize = (bundle: OracleBundle) => ({
  nodes: bundle.nodes.length,
  edges: bundle.edges.length,
  messages: bundle.messages.length,
  payloadBytes: Buffer.byteLength(JSON.stringify(bundle.payload)),
});

export interface Difference {
  path: string;
  left: string;
  right: string;
}

const MISSING = "<missing>";
/** Long values keep both ends: the diff is read to find what changed, and a
 * mutation can sit anywhere in a value. */
const shown = (value: unknown): string => {
  if (value === undefined) return "undefined";
  const json = JSON.stringify(value) ?? String(value);
  return json.length > 160 ? `${json.slice(0, 80)}…${json.slice(-76)}` : json;
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The first path at which two values disagree, or undefined when they agree. */
export function firstDifference(left: unknown, right: unknown, path = "$"): Difference | undefined {
  if (Object.is(left, right)) return undefined;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return { path, left: shown(left), right: shown(right) };
    if (left.length !== right.length)
      return { path: `${path}.length`, left: String(left.length), right: String(right.length) };
    for (let i = 0; i < left.length; i++) {
      const difference = firstDifference(left[i], right[i], `${path}[${i}]`);
      if (difference) return difference;
    }
    return undefined;
  }
  if (isObject(left) && isObject(right)) {
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
      const next = `${path}.${key}`;
      if (!(key in left) || !(key in right))
        return {
          path: next,
          left: key in left ? shown(left[key]) : MISSING,
          right: key in right ? shown(right[key]) : MISSING,
        };
      const difference = firstDifference(left[key], right[key], next);
      if (difference) return difference;
    }
    return undefined;
  }
  return { path, left: shown(left), right: shown(right) };
}

export const formatDifference = (difference: Difference) =>
  `${difference.path}: ${difference.left} !== ${difference.right}`;

/** Throws with the first differing path unless both sides project identically. */
export function assertSameProjection(baseline: ProjectionCase, candidate: ProjectionCase): void {
  const left = oracleBundle(baseline);
  const right = oracleBundle(candidate);
  assert.ok(left.nodes.length > 0, `${baseline.label}: the baseline projected no nodes`);
  for (const section of ["nodes", "edges", "messages", "payload"] as const) {
    const difference = firstDifference(left[section], right[section], `$.${section}`);
    if (difference)
      throw new Error(
        `${baseline.label} (${baseline.entries.length} entries) and ${candidate.label} ` +
          `(${candidate.entries.length} entries) differ at ${formatDifference(difference)}`,
      );
  }
}
