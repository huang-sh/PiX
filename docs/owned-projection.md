# Projection entry ownership

Proposed contract: a PiX projection owns a recursively frozen copy of every Pi JSON entry it admits. On load it copies the whole transcript; on append it copies only the new entries, including message parts, tool arguments/results and usage. SDK objects remain writable. A snapshot already published must not change when the SDK subsequently normalizes tool arguments.

A manager replacement or disk reload starts a new owned history. Appends advance the owned count; leaf and branch switches select a new projection of that history. An SDK alias edit is **not** an implicit update to a published projection. A writer that wants an intentional edit reflected calls an explicit invalidation hook: the next snapshot imports the current manager entries and projects again, even with the same count, ids and leaf. Ordinary appends must not scan for or accidentally adopt unrelated historical edits.

## Stop condition reproduced on `3b1b5f0`

The contract above is **proposed, not implemented**. A graph integrity reader needs the manager's **current values**, not the values admitted into the projection. `GraphRuntime.snapshot()` passes `fullEntriesOf()` to `GraphSnapshotCache.update()`. For a live child this calls `worker.pi.fullEntries()`. `GraphFiles.delta()` compares those entries against `record.baseline`; a mismatch excludes the branch from the merged projection and marks its run interrupted. `test/graph-files.test.ts` explicitly requires changed or missing inherited data to fail this check.

Run `npm run build:test && node test/manual/probe-branch-history-ownership.mjs`. The probe constructs a graph with an inherited edit call using real SDK session managers. After the first snapshot it invokes the SDK's `prepareArguments` on the manager alias, verifies that `edits` changed from a string into an array, and appends a message so the graph refreshes. The comparison changes **only** what the child history reader returns; it does not disable validation or fake an error.

```text
current PiX / live manager: status=interrupted, error="Error: Branch baseline changed: fork"
owned prefix + actual append: status=idle, error=null
```

Returning only admitted copies from this reader would hide the integrity failure. The reader needs live **values**, not mutable references: a separate, defensive read from the current manager for integrity checks is a possible boundary. The same `fullEntriesOf()` also supplies source entries when forking a child. Those uses should be kept distinct from immutable projection reads rather than changing their semantics incidentally. No runtime changes or post-fix speedup are claimed here.
