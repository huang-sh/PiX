# B2 append measurements

At 4,000 synthetic turns the projected-wire snapshot took **0.401553 ms median**, down from the supplied 75.44 ms (187.87×) and B1's 7.007 ms (17.45×). The file-backed SDK append **including** snapshot took **0.364852 ms median**, below 1.0 ms. This is a claim about one appended tool result on an open session, not session load, graph merge, serialization, transport or paint. See the [ownership and invalidation contract](owned-projection.md).

## Clocks

```sh
npm run perf:corpus
node test/manual/perf-append-baseline.mjs
node test/manual/perf-sdk-append.mjs
```

Intel i9-9880H, 16 logical CPUs, Darwin 25.6.0, Node v22.23.5. Fixed-seed Pi JSONL, 3 entries/turn, ~2 KiB per historical tool result. The corpus was round-tripped through both PiX parsers. The timed append is the same **small** tool result used by A1, not a multi-megabyte result. A1 times `PiRuntime.snapshot()` immediately after insertion and measures a separate cold `projectSession()` after each sample. SDK times `SessionManager.appendMessage()` through return of the wire object on a private file copy; it does not run the separate cold projector. Do not subtract these two clocks to estimate write time.

Three complete warmup append/snapshot pairs per size, then 25 samples. (Historical A1 warmed with three inserts and one snapshot.) Times in ms, p95 = 24th sorted value, range = max − min. First of three fresh-process pairs on the final harness, not the best of three:

| Clock      | Turns | Runs |   Median |      p95 |      Min |      Max |    Range |
| ---------- | ----: | ---: | -------: | -------: | -------: | -------: | -------: |
| A1         |   100 |   25 | 0.241223 | 0.491000 | 0.164114 | 0.639147 | 0.475033 |
| A1         |  1000 |   25 | 0.291809 | 0.328871 | 0.175993 | 0.329591 | 0.153598 |
| A1         |  4000 |   25 | 0.401553 | 0.455772 | 0.225583 | 0.470973 | 0.245390 |
| SDK + file |   100 |   25 | 0.345854 | 0.577972 | 0.310986 | 3.549682 | 3.238696 |
| SDK + file |  1000 |   25 | 0.319297 | 0.360741 | 0.300333 | 0.402689 | 0.102356 |
| SDK + file |  4000 |   25 | 0.364852 | 0.394944 | 0.356521 | 0.443566 | 0.087045 |

The independent verification and local test processes were active earlier (1-minute load reached 97.23); those were not measurement windows. Checked `uptime` and `ps -Aww -o pid=,pcpu=,args=` before recording. No other Node/Electron benchmark or test runner was visible, only ordinary desktop/host processes. Load averages at the start of the three final pairs: `3.33 8.06 12.91`, `3.38 7.99 12.86`, `3.27 7.89 12.79`. The two repeats at 4,000 turns measured A1 median/p95 **0.416819/0.483902** and **0.460209/0.504538**; SDK **0.349852/0.452397** and **0.362113/0.447859**. An earlier quiet batch (1-minute load 6.34–7.21) measured A1 medians 0.408074–0.417082 and SDK medians 0.346307–0.364237 ms.

**Tails:** The 100× comparison on the A1 clock held at p95 in these samples too: the reference p95 of 89.119 ms divided by 0.455772 ms is 195.53×. Even against the stricter fixed 0.7544 ms threshold all three 4,000-turn p95s passed. It did **not** hold for every append: the third A1 process had a 1.675943 ms maximum, and the SDK's 100-turn maxima were 3.36–3.84 ms. There is no original 75.44 ms measurement _including_ SDK persistence, so no 187× file-backed or disk-tail guarantee.

## What the clock contains

`node test/manual/perf-sdk-append.mjs --phases`, separate instrumented process, 3 warmups + 25 samples, load `3.28 8.47 13.19`. The copy timer wraps the actual `structuredClone` inside one real admission, not a representative object cloned later. Freeze includes the inner timer overhead. Remaining snapshot = per-sample snapshot wall time less copy + freeze. Medians do not add. `fullEntries()` reads and `GraphFiles.delta()` are run **after** the stopwatch on a branch with the fixture as its inherited baseline; those operations have not been optimized away or included in the claimed speedup.

| Phase, median ms                                | 100 turns | 1000 turns | 4000 turns |  4000 p95 |
| ----------------------------------------------- | --------: | ---------: | ---------: | --------: |
| SDK append, including file write                |  0.106379 |   0.140621 |   0.209016 |  0.224118 |
| `fs.appendFileSync` alone (within SDK append)   |  0.087571 |   0.122825 |   0.180594 |  0.193904 |
| Deep copy alone                                 |  0.014315 |   0.015022 |   0.017483 |  0.019928 |
| Freeze + inner timer overhead                   |  0.003106 |   0.004279 |   0.005931 |  0.006412 |
| Remaining snapshot                              |  0.203994 |   0.238553 |   0.409276 |  0.476927 |
| Live integrity read alone (outside)             |  0.007087 |   0.055600 |   0.321364 |  0.376389 |
| Inherited-prefix comparison and delta (outside) |  0.692732 |   6.909452 |  35.096853 | 36.231973 |

Five slowest actual JSONL `appendFileSync` calls at 4,000 turns, in ms: **0.191517, 0.191518, 0.191606, 0.193904, 0.194690**. Whole SDK append/write: **0.220852, 0.221147, 0.221659, 0.224118, 0.224994**. These are synchronous API times, not fsync durability times. The previously reported 8.34 ms write and 1.18–2.65 ms bypass p95s were other process runs, not B2 observations; ownership cannot eliminate a slow filesystem write.

## Retained heap

25 samples after 3 warmups per build in separate Node processes (`--expose-gc`); each sample opens the same 4,000-turn file in a fresh SDK manager, forces GC before open, after open, and after its first snapshot. The manager and populated projection are live at the last reading. MiB of V8 `heapUsed`, **not RSS or peak allocations**.

| Median MiB                                                  | B1 (`3b1b5f0`) |     B2 | Difference |
| ----------------------------------------------------------- | -------------: | -----: | ---------: |
| Whole process after snapshot                                |         80.735 | 82.954 |     +2.219 |
| Added by projection over loaded SDK (paired delta)          |         24.946 | 27.324 |     +2.378 |
| Added by SDK + projection over empty process (paired delta) |         39.684 | 42.039 |     +2.355 |

Projection-only delta p95: 25.026 → 27.405 MiB. The owned entries are additional copies; the B1 per-object/per-field validation cache is gone. The before run used the compiled B1 retained before changes. To reproduce without writing to another worktree:

```sh
mkdir -p output/b2/b1
# In an empty build directory, compile the old revision against the same local dependencies.
git archive 3b1b5f0 src test scripts package.json tsconfig.json tsconfig.server.json tsconfig.test.json | tar -x -C output/b2/b1
(cd output/b2/b1 && node scripts/build-test-runtime.mjs)
node --expose-gc test/manual/perf-append-heap.mjs output/b2/b1/out-test
node --expose-gc test/manual/perf-append-heap.mjs out-test
```

## Gates

`npm run typecheck`, `npm run lint`, `npm run format:check`: exit 0. Controlled `PATH="$PWD/output/b2/node2:$PATH" npm test` before and after: **0 → 0** (the B1 launcher adds `--test-concurrency=2` only for `node --test`). Existing TAP status/name multiset unchanged; exactly three new passes. Node: 1313 → 1316 passed, 4 skipped both. Renderer: 974/974, 103 files both. Electron PTY passed both. Installation: 9 passed, 5 skipped both. No assertion was removed from the append oracle; the two intentional historical mutations now call the explicit import hook. No changes to `test/graph-files.test.ts` or graph integrity/fork production code.
