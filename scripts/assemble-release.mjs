import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  createReadStream,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const mac = "latest-mac.yml";
const macPackages = (arch) => [`PiX-${version}-${arch}.zip`, `PiX-${version}-${arch}.dmg`];
const setup = `PiX-Setup-${version}-x64.exe`;
const platforms = [
  { os: "macos-15", manifest: mac, packages: macPackages("arm64") },
  { os: "macos-15-intel", manifest: mac, packages: macPackages("x64") },
  { os: "windows-latest", manifest: "latest.yml", packages: [setup], extras: [`PiX-Portable-${version}-x64.exe`] },
  {
    os: "ubuntu-latest",
    manifest: "latest-linux.yml",
    packages: [`PiX-${version}-x86_64.AppImage`, `PiX-${version}-amd64.deb`, `PiX-${version}-x86_64.rpm`],
    extras: [`PiX-${version}-x64.tar.gz`],
  },
];

function check(condition, message) {
  if (!condition) throw new Error(`Invalid release: ${message}`);
}

function checkNames(actual, expected, context) {
  check(isDeepStrictEqual(actual.sort(), [...expected].sort()), `unexpected or missing entries in ${context}`);
}

function readManifest(path) {
  try {
    return parse(readFileSync(path, "utf8"), { maxAliasCount: 0 });
  } catch (cause) {
    throw new Error(`Invalid release: cannot parse ${path}`, { cause });
  }
}

function checkManifest(info, packages, context) {
  check(info?.version === version && Array.isArray(info.files), `wrong version or files in ${context}`);
  checkNames(
    info.files.map((file) => file?.url),
    packages,
    context,
  );
  check(info.path === info.files[0].url && info.sha512 === info.files[0].sha512, `wrong fallback in ${context}`);
}

export function mergeMacUpdates(manifests) {
  check(manifests.length === 2, "expected two macOS manifests");
  const [intel, arm] = ["x64", "arm64"].map((arch) => {
    const packages = macPackages(arch);
    const info = manifests.find((item) => item.path === packages[0]);
    checkManifest(info, packages, arch);
    return info;
  });
  const metadata = ({ files, path, sha512, releaseDate, ...rest }) => rest;
  check(isDeepStrictEqual(metadata(intel), metadata(arm)), "conflicting macOS metadata");
  const [xZip, xDmg] = intel.files;
  const [aZip, aDmg] = arm.files;
  return { ...intel, files: [xZip, aZip, xDmg, aDmg] };
}

async function verify(directory, records) {
  const inventory = [];
  for (const name of readdirSync(directory).sort()) {
    const sha256 = createHash("sha256");
    const sha512 = createHash("sha512");
    let size = 0;
    for await (const chunk of createReadStream(join(directory, name))) {
      size += chunk.length;
      sha256.update(chunk);
      sha512.update(chunk);
    }
    check(size > 0, `empty file ${name}`);
    const record = records.get(name);
    if (record) {
      check(size === record.size, `size mismatch for ${name}`);
      check(sha512.digest("base64") === record.sha512, `SHA-512 mismatch for ${name}`);
    }
    inventory.push(`${name}\t${size}\t${sha256.digest("hex")}`);
  }
  return inventory;
}

async function assemble(ref) {
  check(
    /^\d+\.\d+\.\d+$/.test(version) && (ref === "refs/heads/main" || ref === `refs/tags/v${version}`),
    "ref does not match project version",
  );
  const artifact = (os) => `PiX-${os}-${ref.split("/").at(-1)}`;
  checkNames(
    readdirSync("installers"),
    platforms.map(({ os }) => artifact(os)),
    "installers",
  );
  const stage = mkdtempSync(".release-");
  try {
    const records = new Map();
    const updates = [];
    for (const { os, manifest, packages, extras = [] } of platforms) {
      const dir = join("installers", artifact(os));
      check(lstatSync(dir).isDirectory(), `expected directory ${dir}`);
      const blockmaps = manifest === "latest-linux.yml" ? [] : packages.map((name) => `${name}.blockmap`);
      const names = [manifest, ...packages, ...extras, ...blockmaps];
      checkNames(readdirSync(dir), names, dir);
      for (const name of names) {
        const file = join(dir, name);
        check(lstatSync(file).isFile(), `not a regular file: ${file}`);
        if (name !== mac) copyFileSync(file, join(stage, name), constants.COPYFILE_EXCL);
      }
      const info = readManifest(join(dir, manifest));
      checkManifest(info, packages, dir);
      for (const file of info.files) records.set(file.url, file);
      if (manifest === mac) updates.push(info);
    }
    writeFileSync(join(stage, mac), stringify(mergeMacUpdates(updates)), { flag: "wx" });
    const inventory = await verify(stage, records);
    renameSync(stage, "release");
    console.log("file\tbytes\tSHA-256\n" + inventory.join("\n"));
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) await assemble(process.env.GITHUB_REF);
