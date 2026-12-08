// Baseline A: the cost of one appended entry against total history length.
//
// The clock starts just after insertion and stops at the projected wire object.
// This measures the real snapshot path (projection + window + wire) and,
// as a second row, `projectSession` alone so a later unit can tell which half
// it improved.
//
// Run after `npm run build:test`: node test/manual/perf-append-baseline.mjs
// (or `npm run perf:append`). The corpus is written by `npm run perf:corpus`.
import assert from "node:assert/strict";
import { cpus, platform, release } from "node:os";
import { performance } from "node:perf_hooks";
import { projectSession } from "../../out-test/src/shared/session.js";
import { sessionCorpus, TURN_SIZES } from "../../out-test/test/perf-corpus.js";
import { stubSessionRuntime } from "../../out-test/test/perf-runtime.js";

const RUNS = Number(process.env.PIX_PERF_RUNS ?? 25);
const WARMUP = 3;

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const p95 = (values) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1)];
const round = (value, digits = 3) => Number(value.toFixed(digits));

function stats(values) {
  return {
    median: median(values),
    p95: p95(values),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

let appended = 0;
/** One tool result appended at the current leaf: what ends a turn. */
const appendedEntry = (leaf, run) => ({
  type: "message",
  id: `perf-append-${appended++}`,
  parentId: leaf,
  timestamp: "2026-01-02T00:00:00.000Z",
  message: {
    role: "toolResult",
    toolCallId: `call-append-${run}`,
    toolName: "bash",
    content: [{ type: "text", text: `appended entry ${run}: 3 files changed` }],
    isError: false,
  },
});

console.log(
  `append baseline: runs=${RUNS} warmup=${WARMUP} node=${process.version} platform=${platform()} ${release()}`,
);
console.log(`cpu: ${cpus()[0]?.model ?? "unknown"}`);
console.log("corpus: synthetic, fixed seed, 3 entries per turn, ~2 KB tool results per turn (npm run perf:corpus)\n");

const rows = [];
for (const turns of TURN_SIZES) {
  const corpus = sessionCorpus(turns);
  const stub = stubSessionRuntime(corpus.entries, corpus.header, String(corpus.header.cwd));
  stub.snapshot();
  for (let run = 0; run < WARMUP; run++) {
    stub.append(appendedEntry(stub.leaf, -1 - run));
    stub.snapshot();
  }
  const snapshots = [];
  const projections = [];
  for (let run = 0; run < RUNS; run++) {
    stub.append(appendedEntry(stub.leaf, run));
    const ref = stub.entries;
    let startedAt = performance.now();
    const snapshot = stub.snapshot();
    snapshots.push(performance.now() - startedAt);
    assert.equal(snapshot.projection.messages.at(-1).entryId, stub.leaf);
    assert.equal(snapshot.projection.nodes.length, turns);
    startedAt = performance.now();
    projectSession(ref, stub.leaf);
    projections.push(performance.now() - startedAt);
  }
  rows.push({ turns, entries: stub.entries.length, snapshots, projections });
}

console.log("per-run samples (ms)");
for (const row of rows)
  console.log(`  ${row.turns} turns: snapshot [${row.snapshots.map((value) => value.toFixed(6)).join(" ")}]`);
console.log("");

const header = ["turns", "entries", "snapshot med", "p95", "min", "max", "spread", "us/turn", "projectSession med"]
  .map((label, index) => (index === 0 || index === 1 ? label.padEnd(8) : label.padStart(18)))
  .join(" ");
console.log(header);
console.log("-".repeat(header.length));
for (const row of rows) {
  const snapshot = stats(row.snapshots);
  const projection = stats(row.projections);
  console.log(
    [
      String(row.turns).padEnd(8),
      String(row.entries).padEnd(8),
      `${snapshot.median.toFixed(6)} ms`.padStart(18),
      `${snapshot.p95.toFixed(6)} ms`.padStart(18),
      `${snapshot.min.toFixed(6)} ms`.padStart(18),
      `${snapshot.max.toFixed(6)} ms`.padStart(18),
      `${(((snapshot.max - snapshot.min) / snapshot.median) * 100).toFixed(0)}%`.padStart(18),
      round((snapshot.median * 1000) / row.turns, 1)
        .toString()
        .padStart(18),
      `${projection.median.toFixed(2)} ms`.padStart(18),
    ].join(" "),
  );
}
console.log("\nspread = (max - min) / median over the recorded runs; us/turn = snapshot median / turns.");
