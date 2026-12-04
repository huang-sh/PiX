import { serveLocalHost } from "./local-host.js";

// Electron has consumed its startup flag. Shells launched by the host must
// be able to start Electron applications in GUI mode.
delete process.env.ELECTRON_RUN_AS_NODE;

serveLocalHost().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
