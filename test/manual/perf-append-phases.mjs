// Diagnostic run of the unchanged A1 workload. Time the prefix validation
// inside each actual cache update; preserve its result and the normal clock.
import { SnapshotHistory } from "../../out-test/src/core/agent/snapshot-history.js";
const groups = new Map();
const update = SnapshotHistory.prototype.update;
SnapshotHistory.prototype.update = function (entries, leaf) {
  const turns = this.projection.nodes.length;
  const prefix = this.prefix;
  const check = prefix.matches;
  prefix.matches = function (entries) {
    const start = performance.now();
    const result = check.call(this, entries);
    const ms = performance.now() - start;
    if (!result) throw Error("unexpected invalidation");
    if (!groups.has(turns)) groups.set(turns, []);
    groups.get(turns).push(ms);
    return result;
  };
  try {
    return update.call(this, entries, leaf);
  } finally {
    prefix.matches = check;
  }
};
await import("./perf-append-baseline.mjs");
for (const [turns, checks] of groups) {
  const median = checks.toSorted((a, b) => a - b)[Math.floor(checks.length / 2)];
  console.log(`prefix check ms: turns=${turns} n=${checks.length} median=${median.toFixed(6)}`);
}
