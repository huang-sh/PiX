import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("the server build removes obsolete output after a successful compile", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pix-server-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const build = join(root, "scripts", "build-server-runtime.mjs");
  const entry = join(root, "src", "entry.ts");
  const dist = join(root, "server", "dist");
  for (const directory of ["scripts", "src", "node_modules", "server/dist/main"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFileSync(resolve("scripts", "build-server-runtime.mjs"), build);
  symlinkSync(resolve("node_modules", "typescript"), join(root, "node_modules", "typescript"), "junction");
  writeFileSync(
    join(root, "tsconfig.server.json"),
    JSON.stringify({
      compilerOptions: { rootDir: "src", outDir: "server/dist", noEmitOnError: true, types: [] },
      files: ["src/entry.ts"],
    }),
  );
  const compile = (...args: string[]) => spawnSync(process.execPath, [build, ...args], { encoding: "utf8" });
  writeFileSync(join(dist, "main", "old.js"), "legacy output\n");
  writeFileSync(join(root, "src", "helper.ts"), "export const value = 1;\n");
  writeFileSync(entry, 'export { value } from "./helper.js";\n');

  const first = compile();
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.equal(existsSync(join(dist, "main")), false);
  assert.equal(existsSync(join(dist, "helper.js")), true);

  writeFileSync(entry, 'export const value: number = "invalid";\n');
  const failed = compile();
  assert.equal(failed.status, 1, failed.stderr || failed.stdout);
  assert.match(failed.stdout, /TS2322/);
  assert.equal(existsSync(join(dist, "helper.js")), true);
  assert.match(readFileSync(join(dist, "entry.js"), "utf8"), /helper\.js/);

  writeFileSync(entry, "export const value = 2;\n");
  const watch = compile("--listFiles");
  assert.equal(watch.status, 0, watch.stderr || watch.stdout);
  assert.match(watch.stdout, /[/\\]entry\.ts(?:\r?\n|$)/);
  assert.doesNotMatch(watch.stdout, /TSFILE:/);
  assert.equal(existsSync(join(dist, "helper.js")), false);
});
