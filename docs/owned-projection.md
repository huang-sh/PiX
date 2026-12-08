# Owned projection, live branch integrity

**Contract.** PiX admits a detached, recursively frozen copy of each Pi JSON entry: the whole transcript on load and only the new suffix on append. The copy is taken when the projection reader first observes the entry. It includes message parts, tool arguments/results, nested details and usage. The SDK and extensions keep their writable objects. A write through a manager alias is neither an edit to an already published snapshot nor permission to import the old prefix on the next append.

- **Append:** compare the SDK count to the owned length. For one new selected tip, use `getLeafEntry()`, not `getEntries()`. For a batch or a new entry that is no longer selected, fetch the list and admit only the missing suffix.
- **Navigate / context edit / unsupported delta:** use the current leaf and rebuild the projection if necessary, from the owned entries. An SDK context edit is an appended record; it is not an in-place mutation. Previously published snapshots keep their original contents.
- **Replace manager / reload file / shrink:** start a new owned history. The SDK replaces the parsed header on `setSessionFile`, including when every id, count and leaf is unchanged. The projection reader keeps weak identity tokens, not an alias into an SDK entry tree. SDK-less list adapters use the first entry as the generation token.

**Reader rule.** Every read that serves the published projection or a derived lookup reads owned entries, including the snapshot, the message window, `searchEntries()` and `promptRecall()`. Only branch integrity checks and the child fork source read live manager values. `PiRuntime.fullEntries()` and `entryById()` remain live accessors; `GraphRuntime.fullEntriesOf()` supplies current history to `GraphFiles.delta()` and to child forks. Comparing a branch baseline to its owned copy instead would hide changes to inherited entries.

**Invalidation.** The invalidation hook is an extension-facing seam with no in-tree caller today. An SDK alias edit to an admitted entry stays invisible in PiX’s published projection and derived lookups until a writer opts in by calling `PiRuntime.invalidateProjection()` or emitting `pix:invalidate-projection` with `ctx.sessionManager` on `pi.events`. The next projection read imports the manager’s current values. Invalidation does not write or reload the session file.

**Caller audit.** Runtime and Pixie controls append context edits, labels, prompt-display, footer and quarantine records. Compaction appends a new compaction record. File-change and Git extensions append metadata rather than patching the earlier message. Graph canonicalization changes a `structuredClone`, not the manager entry. `edit.prepareArguments` is a real SDK alias writer, but its normalization is for tool execution, not an instruction to rewrite the displayed transcript. No automatic invalidation was added for tool calls, edits to queued input, or every append.

## Regression evidence

The two controls first failed on the starting product:

```text
not ok - SDK edit.prepareArguments mutates its appended call, not the admitted wire
  SDK normalization changed a previously published wire entry
not ok - an old wire title changes only on explicit import, not on append or leaf switch
  ordinary append reimported an old SDK alias
```

After `npm run build:test`, run `node test/manual/perf-append-reference.mjs`. It compiles a separate copy of the projector, windower and summary functions from `b1acfaa` under ignored `output/`; only expected-side imports are redirected. At each of 100, 1,000 and 4,000 turns the test compares the full projection and entire wire snapshot across ordinary appends, the 40-turn cut, explicit historical imports (including same-count/leaf), navigation, branch change and same-manager disk reload. The SDK tool and old-title controls check the unchanged owned view **before** invalidation as well as cold equality **after** invalidation. The stock graph reader is checked against the counterfactual detached reader:

```text
current PiX / live manager: status=interrupted, error="Error: Branch baseline changed: fork"
owned prefix + actual append: status=idle, error=null
```
