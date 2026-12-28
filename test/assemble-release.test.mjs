import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const script = fileURLToPath(new URL("../scripts/assemble-release.mjs", import.meta.url));
const mac = "latest-mac.yml";
const zip = (arch) => `PiX-${version}-${arch}.zip`;
const dmg = (arch) => `PiX-${version}-${arch}.dmg`;
const setup = `PiX-Setup-${version}-x64.exe`;
const linux = [`PiX-${version}-x86_64.AppImage`, `PiX-${version}-amd64.deb`, `PiX-${version}-x86_64.rpm`];
const tag = `refs/tags/v${version}`;
const digest = (data, algorithm, encoding) => createHash(algorithm).update(data).digest(encoding);

function fixture(t, ref) {
  const cwd = mkdtempSync(join(tmpdir(), "pix-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const output = join(cwd, "release");
  const bytes = new Map();
  function platform(os, manifest, packages, extras) {
    const dir = join(cwd, "installers", `PiX-${os}-${ref.split("/").at(-1)}`);
    mkdirSync(dir, { recursive: true });
    for (const name of [...packages, ...extras]) {
      const data = Buffer.from(`synthetic:${name}\0`);
      bytes.set(name, data);
      writeFileSync(join(dir, name), data);
    }
    const files = packages.map((url) => ({
      url,
      size: bytes.get(url).length,
      sha512: digest(bytes.get(url), "sha512", "base64"),
    }));
    const info = {
      version,
      files,
      path: files[0].url,
      sha512: files[0].sha512,
      releaseDate: "2026-01-01T00:00:00.000Z",
      releaseNotes: "PiX",
    };
    const path = join(dir, manifest);
    const save = () => writeFileSync(path, stringify(info));
    save();
    if (manifest !== mac) bytes.set(manifest, readFileSync(path));
    return { dir, info, save };
  }
  const apple = (os, arch) =>
    platform(os, mac, [zip(arch), dmg(arch)], [`${zip(arch)}.blockmap`, `${dmg(arch)}.blockmap`]);
  const arm = apple("macos-15", "arm64");
  const intel = apple("macos-15-intel", "x64");
  const win = platform(
    "windows-latest",
    "latest.yml",
    [setup],
    [`PiX-Portable-${version}-x64.exe`, `${setup}.blockmap`],
  );
  const ubuntu = platform("ubuntu-latest", "latest-linux.yml", linux, [`PiX-${version}-x64.tar.gz`]);
  const run = () =>
    spawnSync(process.execPath, [script], { cwd, env: { ...process.env, GITHUB_REF: ref }, encoding: "utf8" });
  return { arm, intel, win, ubuntu, bytes, output, run };
}

test("the workflow preserves all four macOS records when downloading the platform artifacts", (t) => {
  const { arm, intel } = fixture(t, "refs/heads/main");
  const { jobs } = parse(readFileSync(new URL("../.github/workflows/build.yml", import.meta.url), "utf8"));
  const download = Object.values(jobs)
    .flatMap((job) => job.steps)
    .find((step) => step.uses?.startsWith("actions/download-artifact@") && !step.with.name);
  const downloaded = new Map();
  for (const { dir } of [arm, intel]) {
    const path = join(download.with.path, download.with["merge-multiple"] ? "" : basename(dir), mac);
    downloaded.set(path, parse(readFileSync(join(dir, mac), "utf8")));
  }
  assert.deepEqual(
    [...downloaded.values()].flatMap((info) => info.files),
    [...arm.info.files, ...intel.info.files],
  );
});

for (const ref of ["refs/heads/main", tag]) {
  test(`${ref} assembles 18 verified assets with both architectures and a ZIP fallback`, (t) => {
    const { run, output, bytes, arm, intel } = fixture(t, ref);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const files = readdirSync(output).sort();
    assert.equal(files.length, 18);
    assert.deepEqual(files, [...bytes.keys(), mac].sort());
    const manifest = parse(readFileSync(join(output, mac), "utf8"));
    const [xZip, xDmg] = intel.info.files;
    const [aZip, aDmg] = arm.info.files;
    assert.deepEqual(manifest, { ...intel.info, files: [xZip, aZip, xDmg, aDmg] });
    for (const name of files) {
      const data = readFileSync(join(output, name));
      if (name !== mac) assert.deepEqual(data, bytes.get(name));
      assert.ok(result.stdout.includes(`${name}\t${data.length}\t${digest(data, "sha256", "hex")}`), name);
    }
  });
}

for (const [problem, corrupt] of Object.entries({
  "wrong manifest version": ({ arm }) => {
    arm.info.version = "0.0.0";
    arm.save();
  },
  "missing architecture": ({ arm }) => rmSync(arm.dir, { recursive: true }),
  "duplicate architecture": ({ arm, intel }) => {
    arm.info.files = intel.info.files;
    arm.save();
  },
  "duplicate record": ({ intel }) => {
    intel.info.files[1] = intel.info.files[0];
    intel.save();
  },
  "unsafe URL": ({ arm }) => {
    arm.info.files[1].url = "../" + dmg("arm64");
    arm.save();
  },
  "wrong fallback": ({ intel }) => {
    intel.info.sha512 = intel.info.files[1].sha512;
    intel.save();
  },
  "missing blockmap": ({ win }) => rmSync(join(win.dir, `${setup}.blockmap`)),
  "unexpected collision": ({ win }) => writeFileSync(join(win.dir, linux[0]), "collision"),
  "wrong file size": ({ arm }) => {
    arm.info.files[1].size++;
    arm.save();
  },
  "corrupted Mac ZIP": ({ arm }) => writeFileSync(join(arm.dir, zip("arm64")), Buffer.alloc(arm.info.files[0].size)),
  "corrupted Windows installer": ({ win }) => writeFileSync(join(win.dir, setup), Buffer.alloc(win.info.files[0].size)),
  "corrupted Linux package": ({ ubuntu }) =>
    writeFileSync(join(ubuntu.dir, linux[1]), Buffer.alloc(ubuntu.info.files[1].size)),
})) {
  test(`rejects ${problem} without exposing a release directory`, (t) => {
    const f = fixture(t, tag);
    corrupt(f);
    const result = f.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid release/);
    assert.equal(existsSync(f.output), false);
  });
}

test("rejects a tag that matches the artifact names but not the project version", (t) => {
  const { run, output } = fixture(t, `refs/tags/v${version}-unexpected`);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid release/);
  assert.equal(existsSync(output), false);
});
