// npm run perf:corpus, then node test/manual/perf-sdk-append.mjs [--phases].
// Includes the actual SDK append and synchronous file write. Stop at the
// constructed wire object, before encoding or transport.
import assert from "node:assert/strict";
import fs, { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { PiRuntime } from "../../out-test/src/core/agent/pi-runtime.js";
import { GraphFiles } from "../../out-test/src/core/graph/graph-files.js";
import { sessionCorpus, TURN_SIZES } from "../../out-test/test/perf-corpus.js";

const phases = process.argv.includes("--phases");
const runs = 25;
const appendFile = fs.appendFileSync;
const temp = mkdtempSync(join(tmpdir(), "pix-append-bench-"));
function row(turns, metric, values) {
  const s = values.toSorted((a, b) => a - b);
  assert.equal(s.length, runs);
  console.log([turns, metric, runs, ...[s[12], s[23], s[0], s[24], s[24] - s[0]].map((n) => n.toFixed(6))].join("\t"));
}
try {
  console.log("SDK appendMessage + snapshot; 3 warmups, 25 samples, ms; synthetic A1 corpus");
  console.log("turns\tmetric\truns\tmedian\tp95\tmin\tmax\trange");
  for (const turns of TURN_SIZES) {
    const corpus = sessionCorpus(turns);
    const file = join(temp, `copy-${turns}.jsonl`);
    copyFileSync(corpus.path, file);
    const m = SessionManager.open(file, temp);
    const runtime = new PiRuntime(
      m.getCwd(),
      temp,
      () => {},
      async () => {},
    );
    runtime.runtime = { session: { sessionId: m.getSessionId(), sessionFile: file, sessionManager: m } };
    runtime.snapshot();
    let cloneMs, admitMs, fileMs;
    const graph = phases ? new GraphFiles(file) : undefined;
    const record = phases
      ? {
          id: "probe",
          baseline: corpus.entries,
          inherited: Object.fromEntries(corpus.entries.map((e) => [e.id, e.id])),
        }
      : undefined;
    if (phases) {
      fs.appendFileSync = (...args) => {
        assert.equal(args[0], m.getSessionFile());
        const t = performance.now();
        const result = appendFile(...args);
        fileMs = performance.now() - t;
        return result;
      };
      syncBuiltinESMExports();
      const h = runtime.projectionCache.history;
      const own = h.ownEntry.bind(h);
      h.ownEntry = (entry) => {
        const clone = globalThis.structuredClone;
        let called = 0;
        globalThis.structuredClone = (...args) => {
          const t = performance.now();
          const result = clone(...args);
          cloneMs = performance.now() - t;
          called++;
          return result;
        };
        try {
          const t = performance.now();
          const result = own(entry);
          admitMs = performance.now() - t;
          assert.equal(called, 1);
          return result;
        } finally {
          globalThis.structuredClone = clone;
        }
      };
    }
    const totals = [],
      writes = [],
      disk = [],
      clones = [],
      freezes = [],
      other = [],
      reads = [],
      checks = [];
    for (let i = -3; i < runs; i++) {
      const message = {
        role: "toolResult",
        toolCallId: `call-append-${i}`,
        toolName: "bash",
        content: [{ type: "text", text: `appended entry ${i}: 3 files changed` }],
        timestamp: 1,
        isError: false,
      };
      fileMs = cloneMs = admitMs = NaN;
      const start = performance.now();
      const id = m.appendMessage(message);
      const appended = phases ? performance.now() : 0;
      const snap = runtime.snapshot();
      const end = performance.now();
      assert.equal(snap.projection.leafId, id);
      assert.equal(snap.projection.messages.at(-1).entryId, id);
      assert.equal(snap.entries.at(-1).id, id);
      assert.equal(snap.projection.nodes.length, turns);
      if (i >= 0) totals.push(end - start);
      if (phases) {
        assert.ok([fileMs, admitMs, cloneMs].every(Number.isFinite));
        // The live integrity read and baseline comparison are NOT part of PiRuntime.snapshot().
        const t = performance.now();
        const live = runtime.fullEntries();
        const read = performance.now();
        const delta = graph.delta(record, { entries: live }, true);
        const checked = performance.now();
        assert.equal(live.at(-1), m.getEntry(id));
        assert.equal(delta.length, i + 4);
        if (i >= 0) {
          writes.push(appended - start);
          disk.push(fileMs);
          clones.push(cloneMs);
          freezes.push(admitMs - cloneMs);
          other.push(end - appended - admitMs);
          reads.push(read - t);
          checks.push(checked - read);
        }
      }
    }
    row(turns, phases ? "instrumented total" : "total", totals);
    if (phases) {
      for (const [label, values] of [
        ["SDK append/write", writes],
        ["appendFileSync (within SDK append)", disk],
        ["deep copy", clones],
        ["freeze + clone timer overhead", freezes],
        ["remaining snapshot", other],
        ["live fullEntries (outside clock)", reads],
        ["delta validation (outside clock)", checks],
      ])
        row(turns, label, values);
      console.log(`SDK append/write samples ${turns}: [${writes.map((n) => n.toFixed(6)).join(" ")}]`);
      console.log(`appendFileSync samples ${turns}: [${disk.map((n) => n.toFixed(6)).join(" ")}]`);
    }
  }
} finally {
  if (phases) {
    fs.appendFileSync = appendFile;
    syncBuiltinESMExports();
  }
  rmSync(temp, { recursive: true, force: true });
}
