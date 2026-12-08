// Diagnostic A1 run. Instrument only post-load admissions, not the reported clock run.
import { SnapshotHistory } from "../../out-test/src/core/agent/snapshot-history.js";
const groups = new Map();
const update = SnapshotHistory.prototype.update;
SnapshotHistory.prototype.update = function (additions, leaf) {
  const turns = this.projection.nodes.length;
  const own = this.ownEntry;
  this.ownEntry = function (entry) {
    const start = performance.now();
    const copy = own.call(this, entry);
    if (!groups.has(turns)) groups.set(turns, []);
    groups.get(turns).push(performance.now() - start);
    return copy;
  };
  try {
    return update.call(this, additions, leaf);
  } finally {
    this.ownEntry = own;
  }
};
await import("./perf-append-baseline.mjs");
for (const [turns, values] of groups) {
  const samples = values.slice(3).sort((a, b) => a - b);
  console.log(
    `copy + freeze ms: turns=${turns} runs=${samples.length} median=${samples[Math.floor(samples.length / 2)].toFixed(6)}`,
  );
}
