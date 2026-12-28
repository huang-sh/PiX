import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";

const table = "src/renderer/components/model-release-dates.json";
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const { scripts } = read("package.json");
const packages = ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"];

test("Pi SDK install lifecycle", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pix-sdk-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = (file) => join(cwd, file);
  function write(file, value) {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), typeof value === "string" ? value : JSON.stringify(value));
  }
  const versions = ["1.0.0", "2.0.0", "3.0.0"];
  const dates = { "demo/old": "2024-01-01" };
  write(table, { piAiVersion: versions[0], dates });
  const snapshot = () => ({ bytes: readFileSync(path(table), "utf8"), modified: statSync(path(table)).mtimeMs });
  const original = snapshot();
  write("package.json", {
    name: "fixture",
    version: "1.0.0",
    scripts,
    dependencies: Object.fromEntries([...packages, "electron"].map((name) => [name, versions[0]])),
  });
  cpSync("scripts", path("scripts"), { recursive: true });
  const picker = "src/renderer/components/model-release.ts";
  copyFileSync(picker, path(picker));

  let requests = 0;
  let response = "ok";
  const tarballs = new Map();
  const registry = createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    if (name === "api.json") {
      requests++;
      if (response === "timeout") return;
      if (response === "offline") return res.destroy();
      const models = { old: { release_date: "2024-01-01" }, fresh: { release_date: "2025-03-15" } };
      if (response === "partial") models.fresh.release_date = { date: "2025-03-15" };
      return res.end(JSON.stringify(response === "invalid" ? { demo: { models: null } } : { demo: { models } }));
    }
    if (tarballs.has(name)) return res.end(tarballs.get(name));
    if (!packages.includes(name) && name !== "electron") return res.writeHead(404).end();
    const releases = versions.map((version) => [
      version,
      { name, version, dist: { tarball: `${url}/${name}-${version}.tgz` } },
    ]);
    res.end(JSON.stringify({ name, "dist-tags": { latest: versions.at(-1) }, versions: Object.fromEntries(releases) }));
  });
  await new Promise((resolve) => registry.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    registry.close();
    registry.closeAllConnections();
  });
  const url = `http://127.0.0.1:${registry.address().port}`;
  write(
    "redirect.cjs",
    `const request = global.fetch;
    global.fetch = (url, options) => {
      if (url !== 'https://models.dev/api.json') throw Error('Unexpected URL: ' + url);
      return request('${url}/api.json', options);
    };`,
  );
  for (const name of [...packages, "electron"]) {
    for (const version of name === "electron" ? [versions[0]] : versions) {
      const sdk = name === packages[0];
      write("package/package.json", { name, version, exports: sdk ? { "./models": "./dist/models.js" } : undefined });
      if (sdk) {
        write("package/dist/models.js", "");
        const data = "package/dist/providers/data/";
        write(data + ".manifest.json", { files: { "demo.json": "fixture" } });
        const ids = version === versions[0] ? ["old"] : ["old", "fresh"];
        write(data + "demo.json", { chat: ids.map((id) => ({ provider: "demo", id, type: "chat" })) });
      }
      if (name === "electron") write("package/install.js", "if (process.env.FAIL_ELECTRON) process.exit(1)");
      tarballs.set(`${name}-${version}.tgz`, execFileSync("tar", ["-czf", "-", "package"], { cwd }));
      rmSync(path("package"), { recursive: true });
    }
  }
  const npm = (args, extra = {}) =>
    promisify(execFile)(
      process.env.npm_execpath ? process.execPath : "npm",
      [...(process.env.npm_execpath ? [process.env.npm_execpath] : []), ...args],
      {
        cwd,
        timeout: 25000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: cwd,
          USERPROFILE: cwd,
          NODE_OPTIONS: "--require=./redirect.cjs",
          npm_config_registry: url,
          npm_config_cache: path("cache"),
          npm_config_audit: "false",
          npm_config_fund: "false",
          npm_config_update_notifier: "false",
          npm_config_fetch_retries: "0",
          ...extra,
        },
      },
    );
  await t.test("initial and repeated npm install do not request or rewrite a current snapshot", async () => {
    await npm(["install"]);
    await npm(["install"]);
    assert.equal(requests, 0);
    assert.deepEqual(snapshot(), original);
  });
  await t.test("one Pi upgrade pins all three packages and puts the new model first", async () => {
    await npm(["run", "upgrade:pi", "--", versions[1]]);
    for (const name of packages) assert.equal(read(path("package.json")).dependencies[name], versions[1]);
    assert.equal(requests, 1);
    assert.deepEqual(read(path(table)), { piAiVersion: versions[1], dates: { ...dates, "demo/fresh": "2025-03-15" } });
    buildSync({
      entryPoints: [path(picker)],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: path("picker.mjs"),
    });
    const { byReleaseDate } = await import(pathToFileURL(path("picker.mjs")).href);
    assert.deepEqual(
      byReleaseDate(["old", "fresh"].map((id) => ({ provider: "demo", id }))).map((m) => m.id),
      ["fresh", "old"],
    );
  });
  const good = snapshot();
  await t.test("npm ci preserves the upgraded snapshot; SDK installation errors still fail", async () => {
    await npm(["ci"]);
    await assert.rejects(npm(["run", "upgrade:pi", "--", "9.0.0"]), /ETARGET|No matching version/);
    assert.equal(requests, 1);
    assert.deepEqual(snapshot(), good);
  });
  const manifest = read(path("package.json"));
  manifest.dependencies[packages[0]] = versions[2];
  write("package.json", manifest);
  for (const failure of ["offline", "timeout", "invalid"]) {
    await t.test(`npm install accepts a new SDK but preserves the old snapshot on ${failure} response`, async () => {
      response = failure;
      const before = requests;
      const { stderr } = await npm(["install"]);
      assert.match(stderr, /keeping.*release dates/i);
      t.diagnostic(stderr.trim());
      assert.equal(requests, before + 1);
      assert.equal(read(path(`node_modules/${packages[0]}/package.json`)).version, versions[2]);
      assert.deepEqual(snapshot(), good);
    });
  }
  const manual = ["run", "sync:model-release-dates"];
  await t.test("explicit refresh fails on bad input and --check fails even on version-only drift", async () => {
    await assert.rejects(npm(manual), /Invalid models.dev provider/);
    response = "ok";
    await assert.rejects(npm([...manual, "--", "--check"]), /out of date/);
    assert.deepEqual(snapshot(), good);
  });
  await t.test("one malformed release_date invalidates the refresh even with another valid date", async () => {
    response = "partial";
    const before = requests;
    const { stderr } = await npm(["install"]);
    assert.equal(requests, before + 1);
    assert.deepEqual(snapshot(), good);
    assert.match(stderr, /keeping.*release dates/i);
    await assert.rejects(npm(manual), /release_date/);
    await assert.rejects(npm([...manual, "--", "--check"]), /release_date/);
    assert.deepEqual(snapshot(), good);
    response = "ok";
  });
  await t.test("offline install and mismatched dependencies do not fetch or record success", async () => {
    const before = requests;
    const offline = await npm(["install", "--offline"]);
    assert.match(offline.stderr, /npm is offline/);
    const lock = read(path("package-lock.json"));
    lock.packages[`node_modules/${packages[0]}`].version = versions[1];
    write("package-lock.json", lock);
    const mismatch = await npm(["run", "postinstall"]);
    assert.match(mismatch.stderr, /locked pi-ai/);
    await assert.rejects(npm(manual), /locked pi-ai/);
    assert.equal(requests, before);
    assert.deepEqual(snapshot(), good);
  });
  await t.test(
    "Electron errors stop installation; a successful retry updates once and manual checks stay live",
    async () => {
      const before = requests;
      await assert.rejects(npm(["install"], { FAIL_ELECTRON: "1" }));
      assert.equal(requests, before);
      await npm(["install"]);
      assert.equal(requests, before + 1);
      assert.equal(read(path(table)).piAiVersion, versions[2]);
      await npm(["install"]);
      assert.equal(requests, before + 1);
      await npm([...manual, "--", "--check"]);
      await npm(manual);
      assert.equal(requests, before + 3);
    },
  );
});
