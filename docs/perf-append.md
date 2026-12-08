# One entry appended to an open session

**Result: faster, but not 100×.** At 4,000 turns the A1 median fell from 75.44 to 7.007 ms (10.76×). At 1,000 turns it fell from 16.79 to 1.926 ms (8.71×). Neither meets its target. The 100-turn case improved. These are measurements on **synthetic** sessions, not user transcripts.

## Comparable measurements

Intel i9-9880H, Darwin 25.6.0, Node v22.23.5. Both sides use the A1 scripts, the fixed seed, three entries per turn and ~2 KiB tool results. `npm run perf:corpus` builds and round-trips the JSONL. The reference is the requested **existing** `b1acfaa` run, not a new run or a fitted line. `perf/a1-judge` still pointed to `b1acfaa`; the harness lived in that worktree's uncommitted files. Commit `52e55fe` copied it without changing the timer.

Command, both sides: `node test/manual/perf-append-baseline.mjs` after `npm run perf:corpus`. All times in ms. Range = max − min; p95 = nearest rank. Reference medians are the supplied values; other statistics use the printed samples (0.001 ms resolution).

| Build | Turns | Runs | Median |    p95 |    Min |     Max |  Range |
| ----- | ----: | ---: | -----: | -----: | -----: | ------: | -----: |
| A1    |   100 |   25 |   2.57 |  5.048 |  2.035 |   5.282 |  3.247 |
| B1    |   100 |   25 |  0.441 |  1.133 |  0.340 |   1.496 |  1.156 |
| A1    |  1000 |   25 |  16.79 | 27.101 | 15.543 |  27.568 | 12.025 |
| B1    |  1000 |   25 |  1.926 |  3.552 |  1.783 |   4.872 |  3.089 |
| A1    |  4000 |   25 |  75.44 | 89.119 | 74.096 | 100.820 | 26.724 |
| B1    |  4000 |   25 |  7.007 |  8.560 |  6.803 |  11.464 |  4.661 |

A1 appends three warmup entries and takes **one** untimed snapshot. Then it appends one tool result per sample and times the synchronous `PiRuntime.snapshot()` that constructs the wire object. The manager is in memory; insertion is **before** the clock. The reference `projectSession` medians (2.37 / 16.01 / 69.08 ms) are separately timed calls **after** the snapshot, not an instrumented subtraction. Neither IPC serialization nor paint is timed.

## Check with the actual file-backed writer

`node test/manual/perf-sdk-append.mjs` after corpus generation. Each row opens a private copy using the real `SessionManager`. Here the clock starts **before** `appendMessage`, includes its file write, `getEntries()` and the snapshot, and stops at the wire object. Leaf, last wire message and entry IDs, and node count are checked outside the clock. Three full warmup operations, 25 measured operations per row. No pre-change number for this different boundary is claimed.

```text
SDK appendMessage + snapshot; 3 warmups, 25 samples, ms; synthetic A1 corpus
turns   median     p95        min       max        range
100     0.480329   0.841577   0.371999  0.935609   0.563610
1000    1.866882   2.624152   1.704708  4.901971   3.197263
4000    9.781104  11.925200   8.574148 12.050106   3.475958
```

## What now limits an append

1. **Skip unused work.** Build the entry-derived summary on rebuild; a message append changes its count, not the first prompt. Only the message suffix that can ride in the window is filtered. File and sidecar modification times still come from the live filesystem.
2. **Reuse the projection.** Retain the id/ownership indexes. For a local message appended to the active tip, use the same node and message builders as the full projector. Publish new arrays; never edit a previously returned projection array.
3. **Recompute only where safe.** Leaf changes, reloads, changed prefixes, retroactive records and unsupported deltas take the full path. For example, a new tool call can change the input displayed for an **old** result. This is not an incremental-speed claim for arbitrary metadata records or for opening a file.

`node test/manual/perf-append-phases.mjs` instruments the unchanged A1 workload. In two separate 25-sample diagnostic runs the 4,000-turn prefix-check medians were 6.603532 and 7.743238 ms (snapshot medians 7.05 and 8.13 ms). Holding the check at those costs caps the speedup at **9.74–11.42×** against 75.44 ms even if the rest of the snapshot becomes free. The uninstrumented comparison above is the acceptance number.

`node test/manual/perf-sdk-append.mjs --phases` wraps (does not bypass) the validator in a separate run. At 4,000 turns its median was **8.405601 ms** of **9.660519 ms** total; the SDK write median was 0.180544 ms and the median remaining time was 0.843160 ms. Phase medians do not add. This implementation's validation alone exceeds the entire 0.75 ms budget. Relative to the supplied 75.44 ms reference, that phase cost alone permits at most ~9× on this file-backed run even with all other work free. This is a measured implementation limit, not a theoretical limit on a different storage design.

The SDK returns shallow references. The synthetic 4,000-turn prefix has 60,000 nested JSON objects/arrays and 204,000 enumerable fields. Neither a stable id nor a stable object identity certifies that a past text field is unchanged. A diagnostic on one throwaway runtime bypassed **only** this check; editing an old text and then appending returned this stale projection:

```text
$.projection.messages[150].text: "Turn 50: walk the runtime path and report what changed." !== "edited in the middle"
```

No bypass is in the product. Prefix validation still takes linear time and extra memory (field references); idle snapshots validate too. The next design to test is a writer-owned immutable prefix or a revision that observes **all** edits, not just SDK append events. Freezing callers' objects, checking just the endpoints, or moving verification outside the stopwatch would change the contract.

## Behavior and suite gates

`node --test out-test/test/{session-oracle,append-projection}.test.js`: 8 passed, 0 failed. Positive control: identical inputs pass. Negative control (a one-field parent change):

```text
negative control (structure): baseline (120 entries) and parent mutated (120 entries) differ at $.nodes[9].leafEntryId: "r00009" !== "r00010"
```

The text controls also failed at `$.nodes[90].preview` and `$.messages[271].text`. At **each** corpus size the SDK test compares the complete maintained projection and the entire runtime snapshot to cold recomputation on independently cloned entries. Cases include a new turn crossing the 40-turn boundary, a tool result, a nested edit piggybacked on an append, an edit with identical count and leaf, leaf navigation, a sibling branch and switch back, an SDK context edit, and reload from disk into the same manager. The same three tests separately passed with their reference functions compiled from `git archive b1acfaa src` rather than the candidate projector.

Prepared private dependencies and ran `npm run fixtures` in the isolated worktree. The historical seven failures were **not** the failure set on this prepared checkout. Two initial unrestricted `npm test` runs on the unmodified base exited 1 with timeouts: first “a fresh request immediately after cancellation waits for the old session job to release its files”; the second also timed out “cancelling cached writes preserves the last published tree without stopping the host loop” and “named worktrees hand duplicate or invalid names to the model without changing existing files”. Other worktrees were running suites concurrently.

The unrestricted post-change `npm test` also exited **1**: the 30 s “cancelling cached writes” timeout, already observed on the base. Thus the **unrestricted failure sets were not identical**, including across the two base runs. No timeout was increased and no previous test was edited.

Controlled before/after command: `PATH="$PWD/output/b1/node2:$PATH" npm test`. The local `node` launcher forwards to the same binary and adds `--test-concurrency=2` only for `node --test`; no test, timeout, assertion or npm script changes. Both exited **0**. Compared TAP result/name multisets (including skips): no existing result removed or changed; eight new passes. Node: 1305 → 1313 passed, four platform skips both times. Renderer: 974/974, 103 files both times. Electron PTY passed both times. Installation: nine passed, five platform skips both times. `npm run typecheck` and `npm run lint` exited 0.

To reproduce the controlled invocation on this host after `npm run fixtures`:

```sh
mkdir -p output/b1/node2
NODE=$(command -v node)
printf '#!/bin/sh\nif [ "$1" = "--test" ]; then exec "%s" --test-concurrency=2 "$@"; fi\nexec "%s" "$@"\n' "$NODE" "$NODE" > output/b1/node2/node
chmod +x output/b1/node2/node
PATH="$PWD/output/b1/node2:$PATH" npm test
```
