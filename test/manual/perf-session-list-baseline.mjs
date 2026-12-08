// Baseline B: `SessionFiles.list()` wall time against session-file count.
//
// Every call reads and fully parses every session file in the directory, so the
// listing cost is what a history panel, a usage scan or a session search pays
// per project. Measured through the production class, not a copy of its loop.
//
// Run after `npm run build:test`: node test/manual/perf-session-list-baseline.mjs
// (or `npm run perf:list`). The corpus is written by `npm run perf:corpus`.
import assert from "node:assert/strict";
import { cpus, platform, release } from "node:os";
import { performance } from "node:perf_hooks";
import { SessionFiles } from "../../out-test/src/core/session/session-files.js";
import { LIST_SIZES, listCorpus } from "../../out-test/test/perf-corpus.js";

const RUNS = Number(process.env.PIX_PERF_RUNS ?? 0);
const DEFAULT_RUNS = { 10: 21, 100: 15, 500: 9 };
const WARMUP = 1;

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const p95 = (values) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1)];

console.log(`session listing baseline: node=${process.version} platform=${platform()} ${release()}`);
console.log(`cpu: ${cpus()[0]?.model ?? "unknown"}`);
console.log("corpus: synthetic, fixed seed, 8 turns / 25 entries per file (npm run perf:corpus)\n");

const rows = [];
for (const count of LIST_SIZES) {
  const corpus = listCorpus(count);
  const files = new SessionFiles(corpus.project, corpus.sessionsDir, [corpus.sessionsDir]);
  const runs = RUNS || DEFAULT_RUNS[count];
  for (let i = 0; i < WARMUP; i++) files.list();
  const listed = files.list();
  // A row per readable file: a slow listing that silently dropped files would
  // not be a baseline anyone can compare against.
  assert.equal(listed.length, count, `list() must return every session: ${listed.length} of ${count}`);
  const samples = [];
  for (let run = 0; run < runs; run++) {
    const startedAt = performance.now();
    files.list();
    samples.push(performance.now() - startedAt);
  }
  rows.push({ count, runs, bytes: corpus.bytes, samples, listed: listed.length });
}

console.log("per-run samples (ms)");
for (const row of rows)
  console.log(`  ${String(row.count).padStart(3)} files: [${row.samples.map((value) => value.toFixed(3)).join(" ")}]`);
console.log("");

const header = ["files", "bytes", "rows", "runs", "median", "p95", "min", "max", "spread", "ms/file", "files/s"]
  .map((label, index) => (index < 4 ? label.padEnd(10) : label.padStart(12)))
  .join(" ");
console.log(header);
console.log("-".repeat(header.length));
for (const row of rows) {
  const sorted = [...row.samples].sort((a, b) => a - b);
  const med = median(row.samples);
  console.log(
    [
      String(row.count).padEnd(10),
      `${(row.bytes / 1024).toFixed(0)} KB`.padEnd(10),
      String(row.listed).padEnd(10),
      String(row.runs).padEnd(10),
      `${med.toFixed(2)} ms`.padStart(12),
      `${p95(row.samples).toFixed(2)} ms`.padStart(12),
      `${sorted[0].toFixed(2)} ms`.padStart(12),
      `${sorted.at(-1).toFixed(2)} ms`.padStart(12),
      `${(((sorted.at(-1) - sorted[0]) / med) * 100).toFixed(0)}%`.padStart(12),
      (med / row.count).toFixed(3).padStart(12),
      (row.count / (med / 1000)).toFixed(0).padStart(12),
    ].join(" "),
  );
}
console.log("\nspread = (max - min) / median; ms/file and files/s use the median run.");
