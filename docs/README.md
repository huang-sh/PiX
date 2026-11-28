# PiX documentation

[README](../README.md) introduces PiX; [CONTRIBUTING.md](../CONTRIBUTING.md) covers setup,
layering and testing. These pages hold the notes behind the code. Pages marked 中文 are written
in Chinese.

## Architecture

| Page                                                                                                           | Covers                                                                                             |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [architecture.md](architecture.md)                                                                            | Session model, the Pi SDK boundary, which process owns what, session lifecycle and the remote pool, settings precedence |
| [pixie.md](pixie.md)                                                                                          | How Pixie's canvas tool reaches the window, its conversations, project memory and delegation recovery |
| [conversation-archive.md](conversation-archive.md)                                                            | The summary archive: its process, layout, scheduling and usage ledger                              |
| [builtin-skills.md](builtin-skills.md)                                                                        | How bundled skills ship, resolve and stay read-only                                                 |
| [provider-balances.md](provider-balances.md)                                                                  | Provider balance queries, caching and the Usage tab                                                 |
| [cli.md](cli.md) 中文                                                                                         | The `pix` CLI, the shared host and command registration                                             |
| [parallel-sessions.md](parallel-sessions.md) 中文                                                             | Branches that keep running in parallel, their queues and export                                     |
| [file-changes.md](file-changes.md)                                                                            | Per-turn file change cards                                                                         |

## Conventions and designs

| Page                                                                                                           | Covers                                                                                             |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [experimental-modules.md](experimental-modules.md) 中文                                                       | Convention for in-app experimental modules                                                         |
| [log.md](log.md) 中文                                                                                         | Logging: the as-built `debug-log.ts` at the top, the target design below                           |

## History

| Page                                                                                                           | Covers                                                                                             |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [parallel-agent-performance-plan.md](parallel-agent-performance-plan.md) 中文                                 | Graph panel branch-switch optimizations, as implemented                                            |
| [window-show-regression.md](window-show-regression.md) 中文                                                   | Postmortem of the v0.0.20 Windows window regression                                                |

Outside this directory: [experimental/pi-durable](../experimental/pi-durable/README.md), a
recovery probe PiX does not load, and [the tests](../test/README.md).
