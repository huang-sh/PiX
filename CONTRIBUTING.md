# Contributing

Thanks for your interest in contributing to PiX.

## Development Setup

```bash
npm install
npm run dev
```

The desktop app, standalone CLI, and SSH/WSL deployments share the runtime compiled by `npm run build:server` into `server/dist`. List independently launched processes in `tsconfig.server.json`. TypeScript follows their imports. Set dependency versions in the root `package.json` and select the server’s runtime dependencies by name in `server/package.json`. The build synchronizes the server manifest and lockfile.

Upgrade all three Pi SDK packages together with `npm run upgrade:pi -- <version>`. This also refreshes the model picker’s release dates from models.dev when the locked and installed `pi-ai` version differs from the checked-in snapshot. Commit `src/renderer/components/model-release-dates.json` with the upgrade. Plain `npm install` and `npm ci` make the same check. `npm install <package>` and `npm update` may skip the root install hook, and `--ignore-scripts` disables it. The next plain `npm install` or `npm ci` picks up any pending version change.

An offline or failed automatic refresh keeps the previous snapshot and retries on the next install. Use `npm run sync:model-release-dates` to refresh explicitly or append `-- --check` to verify without writing. Both accept `--source <api.json>` after `--` for a local models.dev snapshot.

Before opening a pull request, run:

```bash
npm run lint
npm run format:check
npm run typecheck
npm test
```

For larger changes, run `npm run verify`, which adds the real-agent, GUI smoke and
scenario suites to those. [test/README.md](test/README.md) lists what each tier runs and
the suites that need WSL, SSH, a packaged build or external model credentials.

Also:

- One PR addresses one problem.
- Before submitting, review your changes with different AI models over several rounds and refine accordingly.
- GUI changes must be personally inspected in the running app by the author; passing tests alone is not enough.

## Guidelines

- Keep pi itself responsible for agent behavior, tools, sessions, model calls, and context management; PiX embeds the Pi SDK and exposes its own WebSocket transport for SSH/WSL hosts.
- Sessions are real Pi sessions and the graph is derived from their parent links; do not invent new formats or mutate session JSONL files directly.
- The renderer has no Node access; IPC goes through the isolated preload with narrow, typed contracts defined in `src/shared`.
- User-facing strings live in `src/renderer/i18n/` (one domain file per feature area, each holding both locales) and must be updated in both Chinese and English. A new domain file also has to be registered — add it to `DomainModules` and to the seed object in `index.ts`, both enforced by the type checker — and end with `acceptDomainUpdate(en)` like its siblings so it hot-updates itself.
- Follow [AGENTS.md](AGENTS.md): fix root causes, and remove obsolete code and outdated comments.

## Layering

`src/core` is the engine — sessions, the graph, Pixie, remote workspaces — and belongs to no
process: it never imports Electron, and its hosts hand it a `Platform` for native calls.
Inside it, `agent/` wraps the Pi SDK, `graph/`, `pixie/`, `archive/` and `remote/` are features,
`routes/` holds the route tables, `session/` and `usage/` the bookkeeping; its root holds the
services and utilities they share, and `controller.ts` and `host-context.ts`, which compose
them. The other directories are the entry points that run it:

- `src/electron` is the desktop shell (windows, tray, updates, install) and the adapter that
  relays a window to the local host.
- `src/host` is the local host process, which keeps sessions alive across windows, and the
  client the shell, the CLI and the installer use to reach it.
- `src/server` is the same engine serving one project on an SSH or WSL host.
- `src/cli` is the `pix` terminal client; `src/installer` is the helper an installer runs to
  quit a running PiX before replacing its files.
- `src/shared` holds wire contracts and pure logic the renderer also runs, so it imports no
  Node built-in and no layer above it.

The renderer reaches a host only through `api.ts` and the preload bridge. `npm run lint` and
`test/architecture.test.ts` hold these boundaries; a change that needs a new exception is
usually a module in the wrong layer. What each subsystem does is described in
[docs/](docs/README.md).

## Testing Notes

`npm run build:test` incrementally emits the Node test runtime to `out-test`.
`npm run test:node` and `npm run test:renderer` can run independently.
`npm run typecheck` also checks the Node test sources. CI runs it in the quality job.

ESLint checks TypeScript, Vue and JavaScript and enforces the imports described under
[Layering](#layering). Run `npx prettier --write <files>` on the files you change, or
`npm run format` for the whole repository; both write twice because a few files only
settle on the second pass. CI checks every file with `npm run format:check`.

See [manual test scenarios](test/manual/README.md) for live-model runs, benchmarks
and desktop reproduction scripts.

### VueFlow viewport animations in jsdom

jsdom has no layout engine, so the graph pane reports a zero `clientWidth`/`clientHeight`. d3-zoom derives its extent from those values, and an animated transform (`setCenter`/`setViewport` with `duration > 0`) recovers its per-frame scale as `w / l[2]` — with a zero-sized extent this is `0 / 0`, and the viewport turns `{NaN, NaN, NaN}` mid-animation. Instant transforms (`duration: 0`) bypass the tween and are unaffected, and the real app always has a non-zero pane.

Existing graph tests avoid this by spying on the store (`vi.spyOn(flow, "setCenter").mockResolvedValue(true)`). To exercise a real animation in jsdom, stub the pane's client size instead — setting the store's `dimensions` ref does not help, because the tween reads the DOM element:

```ts
const pane = wrapper.element.querySelector(".vue-flow__viewport");
Object.defineProperty(pane!, "clientWidth", { value: 1200, configurable: true });
Object.defineProperty(pane!, "clientHeight", { value: 600, configurable: true });
```

## Test fixtures

`npm test` expects fixtures that are not part of the repository; run `npm run fixtures` once
to install them.

`scripts/install-fixtures.mjs` looks for the two uploaded session UUIDs. When an
uploaded JSONL is visible, it copies that complete session and only rebinds the
header `cwd` to the validation workspace. When attachment bytes are unavailable,
it creates a documented Pi v3 fallback session with the same ID and a branched
entry tree. `artifacts/session-manifest.json` records the actual source, SHA-256,
size, and entry count used by the verification run.

## Multiple development worktrees

Use a separate terminal in each worktree. Give each process its own PiX profile
and Electron user-data directory to keep settings, sessions and browser storage
independent. The Vite renderer selects another port if its default is occupied.

```powershell
$env:PIX_HOME = Join-Path $PWD 'artifacts/dev-profile'
$env:PI_CODING_AGENT_DIR = Join-Path $env:PIX_HOME '.pix/agent'
$env:PIX_PROJECT = $PWD.Path
npm run dev -- -- --user-data-dir="$env:PIX_HOME/electron"
```

A new profile needs its own model credentials/configuration. Install dependencies
with `npm ci` in a fresh worktree; run `npm run fixtures` before the full test suite.

## Commit Style

Use clear, conventional-style commits where possible:

```txt
fix: scope each chat column's composer expansion to its own column
docs: prune stale composer comments and codify the comment rule
```
