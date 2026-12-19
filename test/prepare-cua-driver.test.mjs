import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { cuaDriverRelease, prepareCuaDriver } from "../scripts/prepare-cua-driver.mjs";

test("Cua Driver selects a pinned archive for the build target", () => {
  for (const [platform, arch, suffix] of [
    ["darwin", "arm64", "darwin-universal-binary.tar.gz"],
    ["darwin", "x64", "darwin-universal-binary.tar.gz"],
    ["linux", "x64", "linux-x86_64-binary.tar.gz"],
    ["linux", "arm64", "linux-arm64-binary.tar.gz"],
    ["win32", "x64", "windows-x86_64-binary.zip"],
    ["win32", "arm64", "windows-arm64-binary.zip"],
  ]) {
    const { archive, sha256, binary } = cuaDriverRelease(platform, arch);
    assert.ok(archive.endsWith(suffix));
    assert.match(sha256, /^[a-f0-9]{64}$/);
    assert.equal(binary, platform === "win32" ? "cua-driver.exe" : "cua-driver");
  }
  assert.throws(() => cuaDriverRelease("darwin", "ia32"), /Unsupported/);
  assert.throws(() => cuaDriverRelease("freebsd", "x64"), /Unsupported/);
});

test("Cua Driver packages only the verified CLI and notices and can rebuild offline", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pix-cua-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resources = join(root, "resources");
  const release = cuaDriverRelease("linux", "x64");
  const options = { platform: "linux", arch: "x64", root, resources, release };
  writeFileSync(join(root, "cua-driver"), "test CLI");
  writeFileSync(join(root, "unused-sdk.so"), "test SDK");
  execFileSync("tar", ["-czf", release.archive, "cua-driver", "unused-sdk.so"], { cwd: root });
  const archive = readFileSync(join(root, release.archive));
  release.sha256 = hash("sha256", archive);
  release.notices = Object.fromEntries(
    Object.keys(release.notices).map((path) => [path, hash("sha256", basename(path))]),
  );
  const download = t.mock.method(
    globalThis,
    "fetch",
    async (url) => new Response(url.endsWith(release.archive) ? archive : basename(url)),
  );
  const executable = await prepareCuaDriver(options);
  assert.equal(executable, join(root, "linux-x64", "cua-driver"));
  const packaged = join(resources, "cua-driver");
  assert.deepEqual(readdirSync(packaged).sort(), ["LICENSE.md", "THIRD_PARTY_NOTICES.md", "cua-driver"]);
  assert.equal(readFileSync(join(packaged, "cua-driver"), "utf8"), "test CLI");
  if (process.platform !== "win32") assert.ok(statSync(join(packaged, "cua-driver")).mode & 0o111);
  assert.equal(download.mock.callCount(), 3);

  writeFileSync(executable, "modified");
  await prepareCuaDriver(options);
  assert.equal(download.mock.callCount(), 3);
  assert.equal(readFileSync(executable, "utf8"), "test CLI");

  writeFileSync(join(root, "cache", release.archive), "corrupt cache");
  download.mock.mockImplementation(async () => new Response("corrupt download"));
  const broken = join(root, "broken");
  await assert.rejects(prepareCuaDriver({ ...options, resources: broken }), /SHA-256 mismatch/);
  assert.equal(existsSync(broken), false);
});
