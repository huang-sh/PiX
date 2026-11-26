# Manual test scenarios

Run scripts from the repository root. Check the script header for arguments and environment variables.

| Scenarios                                              | Preparation                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Electron regressions and local GUI benchmarks          | `npm run build`, then `node test/manual/<script>.mjs`                                                         |
| Branch switching, tree virtualization, and live panels | Start `node test/manual/gui-parallel-fixture.mjs` after building, then attach the corresponding `*-check.mjs` |
| Archive and graph runtime benchmarks                   | `npm run build:test`, then run the desired script                                                             |
| WSL host reattachment                                  | `npm run build:test`, then follow `remote-linger-live.mjs`                                                    |
| Real-model Pixie and archive runs                      | Prepare the selected provider and model as specified by the script                                            |
| Installed macOS and Windows regressions                | Follow the packaging and platform requirements in each script                                                 |

`npm test` runs the automated Node, renderer, terminal, and installer suites. CI also runs the Electron smoke test with `--hmr`.
