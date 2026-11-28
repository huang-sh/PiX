import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const config = fileURLToPath(new URL("../tsconfig.server.json", import.meta.url));
const { compilerOptions } = JSON.parse(readFileSync(config, "utf8"));
const dist = resolve(dirname(config), compilerOptions.outDir);
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const args = [tsc, "-p", config, "--pretty", "false", "--listEmittedFiles"];
if (process.argv.includes("--listFiles")) args.push("--listFiles");

const result = spawnSync(process.execPath, args, { encoding: "utf8" });
if (result.error) throw result.error;

const expected = new Set();
const prefix = "TSFILE: ";
const output = result.stdout
  .split(/\r?\n/)
  .filter((line) => {
    if (!line.startsWith(prefix)) return true;
    const file = relative(dist, line.slice(prefix.length));
    if (file && file !== ".." && !file.startsWith(`..${sep}`) && !isAbsolute(file)) {
      for (let path = file; path !== "."; path = dirname(path)) expected.add(path);
    }
    return false;
  })
  .join("\n");
process.stdout.write(output);
process.stderr.write(result.stderr);

function prune(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (!expected.has(relative(dist, path))) rmSync(path, { recursive: true, force: true });
    else if (entry.isDirectory()) prune(path);
  }
}

if (result.status === 0) {
  if (expected.size === 0) throw new Error(`TypeScript emitted no server runtime files in ${dist}`);
  // Deployments copy all of dist. Clean only after a successful emit so a
  // compilation error leaves the last working runtime available.
  prune(dist);
} else {
  process.exitCode = result.status ?? 1;
}
