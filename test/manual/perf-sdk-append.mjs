// npm run perf:corpus, then node test/manual/perf-sdk-append.mjs [--phases].
// Unlike the A1 comparison timer, this includes the SDK write and getEntries()
// copy. Stop at the constructed wire object, before encoding or transport.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { PiRuntime } from "../../out-test/src/core/agent/pi-runtime.js";
import { sessionCorpus, TURN_SIZES } from "../../out-test/test/perf-corpus.js";

const phases = process.argv.includes("--phases");
const runs = 25;
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const temp = mkdtempSync(join(tmpdir(), "pix-append-bench-"));
try {
  console.log("SDK appendMessage + snapshot; 3 warmups, 25 samples, ms; synthetic A1 corpus");
  console.log(
    [
      "turns",
      "median",
      "p95",
      "min",
      "max",
      "range",
      ...(phases ? ["prefix median", "SDK write median", "other median"] : []),
    ].join("\t"),
  );
  for (const turns of TURN_SIZES) {
    const corpus = sessionCorpus(turns);
    const file = join(temp, `copy-${turns}.jsonl`);
    copyFileSync(corpus.path, file);
    const manager = SessionManager.open(file, temp);
    const runtime = new PiRuntime(
      manager.getCwd(),
      temp,
      () => {},
      async () => {},
    );
    runtime.runtime = { session: { sessionId: manager.getSessionId(), sessionFile: file, sessionManager: manager } };
    runtime.snapshot();
    let guardMs = 0;
    if (phases) {
      // Diagnostic only; wrap the existing validator, never bypass its answer.
      const prefix = runtime.projectionCache.history.prefix;
      const validate = prefix.matches.bind(prefix);
      prefix.matches = (entries) => {
        const t = performance.now();
        const result = validate(entries);
        guardMs = performance.now() - t;
        return result;
      };
    }
    const totals = [],
      checks = [],
      writes = [],
      other = [];
    for (let i = -3; i < runs; i++) {
      const message = {
        role: "toolResult",
        toolCallId: `call-append-${i}`,
        toolName: "bash",
        content: [{ type: "text", text: `appended entry ${i}: 3 files changed` }],
        timestamp: 1,
        isError: false,
      };
      guardMs = NaN;
      const start = performance.now();
      const id = manager.appendMessage(message);
      const appended = phases ? performance.now() : 0;
      const snap = runtime.snapshot();
      const ms = performance.now() - start;
      assert.equal(snap.projection.leafId, id);
      assert.equal(snap.projection.messages.at(-1).entryId, id);
      assert.equal(snap.entries.at(-1).id, id);
      assert.equal(snap.projection.nodes.length, turns);
      if (i >= 0) {
        totals.push(ms);
        if (phases) {
          assert.ok(Number.isFinite(guardMs), "must measure the validating path");
          checks.push(guardMs);
          writes.push(appended - start);
          other.push(ms - guardMs - (appended - start));
        }
      }
    }
    const sorted = totals.toSorted((a, b) => a - b);
    const row = [
      median(totals),
      sorted[Math.ceil(runs * 0.95) - 1],
      sorted[0],
      sorted.at(-1),
      sorted.at(-1) - sorted[0],
    ];
    if (phases) row.push(median(checks), median(writes), median(other));
    console.log([turns, ...row.map((n) => n.toFixed(6))].join("\t"));
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
