---
name: canvas-queue
description: Edit, remove, promote or clear messages already queued on a running branch.
---

# Existing queued messages

Use `canvas_inspect` with `include:["queue"]` for the visible canvasId, run's nodeId and queued message's queueId. The nodeId can be a pending run ID. If the queue changes before the edit, refresh and report the actual state.
