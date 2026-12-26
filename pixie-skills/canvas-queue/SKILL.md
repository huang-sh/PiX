---
name: canvas-queue
description: Edit, remove, promote or clear messages already queued on a running branch.
---

# Existing queued messages

Use `canvas_inspect` with `include:["queue"]` on the visible canvas. Use its `canvasId` and the run's `nodeId`; for a single message also pass its `id` as `queueId`.

Only the originating conversation can inspect or change a delegated queue. Use the original delegation node, not a later branch tip. Ordinary runs may have a pending node ID. If the queue changes before the edit, refresh and report the actual state.
