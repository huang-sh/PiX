// Run after npm run build:test. Only the oracle's expected-side imports are
// redirected; PiRuntime, its cursor, and both session managers stay at HEAD.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
mkdirSync("output", { recursive: true });
const dir = mkdtempSync(resolve("output/ref-append-"));
const ref = "b1acfaa";
try {
  execFileSync("tar", ["-x", "-C", dir], {
    input: execFileSync("git", ["archive", ref, "src/shared"], { maxBuffer: 8 << 20 }),
  });
  execFileSync(
    process.execPath,
    [
      "node_modules/typescript/bin/tsc",
      "--noCheck",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--rootDir",
      join(dir, "src"),
      "--outDir",
      join(dir, "cold"),
      join(dir, "src/shared/session.ts"),
    ],
    { stdio: "inherit" },
  );
  console.log(
    `Cold reference ${ref}; candidate ${execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()} (current build)`,
  );
  for (const [file, args] of [
    ["out-test/test/append-projection.test.js", ["--test"]],
    ["test/manual/probe-branch-history-ownership.mjs", []],
  ]) {
    let substitutions = 0;
    const code = readFileSync(file, "utf8").replace(/from "(\.[^"]+)"/g, (_, spec) => {
      const path = spec.endsWith("/src/shared/session.js")
        ? (substitutions++, join(dir, "cold/shared/session.js"))
        : resolve(dirname(file), spec);
      return `from ${JSON.stringify(pathToFileURL(path).href)}`;
    });
    assert.equal(substitutions, 1, `expected exactly one cold-oracle import in ${file}`);
    const driver = join(dir, "check.mjs");
    writeFileSync(driver, code);
    execFileSync(process.execPath, [...args, driver], { stdio: "inherit" });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
