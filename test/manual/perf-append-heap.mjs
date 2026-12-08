// Retained V8 heap, not RSS or peak allocation. Pass an independently compiled
// out-test directory to run this same probe against an earlier revision.
import assert from "node:assert/strict";
import { dirname, resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setImmediate } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionCorpus } from "../../out-test/test/perf-corpus.js";
const build = resolve(process.argv[2] ?? "out-test");
const { PiRuntime } = await import(pathToFileURL(join(build, "src/core/agent/pi-runtime.js")).href);
assert.ok(global.gc, "run with node --expose-gc");
const file = sessionCorpus(4000).path;
const heap = () => {
  global.gc();
  global.gc();
  return process.memoryUsage().heapUsed;
};
const samples = { empty: [], loaded: [], projected: [], projectionDelta: [], totalDelta: [] };
function sample(i) {
  const empty = heap();
  const m = SessionManager.open(file, dirname(file));
  const runtime = new PiRuntime(
    m.getCwd(),
    null,
    () => {},
    async () => {},
  );
  runtime.runtime = { session: { sessionId: m.getSessionId(), sessionFile: file, sessionManager: m } };
  const loaded = heap();
  const snapshot = runtime.snapshot();
  const projected = heap();
  assert.equal(snapshot.projection.nodes.length, 4000);
  assert.equal(runtime.fullEntries().length, 12000);
  if (i >= 0)
    for (const [metric, value] of Object.entries({
      empty,
      loaded,
      projected,
      projectionDelta: projected - loaded,
      totalDelta: projected - empty,
    }))
      samples[metric].push(value);
}
for (let i = -3; i < 25; i++) {
  await setImmediate();
  sample(i);
}
console.log(`build=${build} 4000 synthetic turns; retained MiB after full GC; 3 warmups, 25 samples`);
console.log("metric\tmedian\tp95\tmin\tmax\trange");
for (const [metric, values] of Object.entries(samples)) {
  const s = values.sort((a, b) => a - b);
  console.log([metric, ...[s[12], s[23], s[0], s[24], s[24] - s[0]].map((n) => (n / 2 ** 20).toFixed(3))].join("\t"));
}
