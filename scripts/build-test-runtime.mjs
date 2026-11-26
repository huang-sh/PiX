import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const outDir = join(root, "out-test");
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const result = spawnSync(
  process.execPath,
  [
    tsc,
    "-p",
    "tsconfig.test.json",
    "--noCheck",
    "--incremental",
    "--tsBuildInfoFile",
    join(outDir, ".tsbuildinfo"),
    "--listFiles",
    "--pretty",
    "false",
  ],
  { cwd: root, encoding: "utf8" },
);
if (result.error) throw result.error;
process.stderr.write(result.stderr);
if (result.status !== 0) {
  process.stdout.write(result.stdout);
  process.exit(result.status ?? 1);
}

// TypeScript retains the JS of removed inputs, including test entry points.
const expected = new Set();
for (const file of result.stdout.split(/\r?\n/)) {
  if (!isAbsolute(file)) continue;
  const source = relative(root, file);
  if (!["src", "test"].includes(source.split(sep)[0]) || source.endsWith(".d.ts")) continue;
  const output = source.replace(/\.ts$/, ".js");
  expected.add(output);
  expected.add(output + ".map");
}

for (const directory of ["src", "test"]) {
  for (const entry of readdirSync(join(outDir, directory), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.js(?:\.map)?$/.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    if (!expected.has(relative(outDir, file))) rmSync(file, { force: true });
  }
}
