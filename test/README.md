# Tests

Every suite has one npm entry, and the entries nest:

| Command                  | Runs                                                                             | Where                              |
| ------------------------ | -------------------------------------------------------------------------------- | ---------------------------------- |
| `npm test`               | `test:node`, `test:renderer`, `test:terminal`, `test:installation`               | CI, with `test:fff` and `test:web` |
| `npm run verify`         | lint, formatting, typecheck, `npm test`, `test:pi`, `test:gui`, `test:scenarios` | by hand, before a larger change    |
| `npm run test:scenarios` | the deterministic GUI and CLI regressions, one `npm run test:…` each             | by hand                            |

Nine entries need an environment the repository does not provide and stay outside both:
`test:gui:wsl`, `test:gui:ssh`, `test:wsl` and `test:wsl:upgrade` (a WSL distribution or an SSH
host), `test:cli:real`, `test:cli:tui:real` and `test:pixie:memory:real` (external model
credentials), `test:cli:package` (the npm registry) and `test:packaged` (a packaged build).
`node --test test/remote-runtime.test.mjs` belongs to the same group: its installer case needs
Linux tools and runs on Linux or through WSL.

## Layout

| Path                      | What                                                                                     | Runner                                               |
| ------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `test/*.test.ts`          | unit suites                                                                              | `node:test`, compiled to `out-test/` by `build:test` |
| `test/renderer/*.test.ts` | component and store suites                                                               | Vitest with jsdom                                    |
| `test/*-test.mjs`         | end-to-end scenarios over real processes (Electron, CLI, host)                           | plain `node`; the npm entry builds first             |
| `test/*.test.mjs`         | packaging and installation checks that run without `build:test`                          | `node --test`                                        |
| `test/lib/`               | harnesses the scenarios share (Electron and CDP launchers)                               |                                                      |
| `test/fixtures/`          | installer and runtime fixtures                                                           |                                                      |
| `test/workspace/`         | a scratch Git repository and project that `npm run fixtures` prepares                    |                                                      |
| `test/manual/`            | live-model runs, benchmarks and reproduction scripts; see its [README](manual/README.md) | by hand                                              |

A new scenario gets its own `npm run test:…` entry in `package.json` and, when it runs
everywhere, a place in `test:scenarios`.
