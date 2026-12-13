// Run directly to enable Cua in a local checkout. Packaging runs this for its target architecture.
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

const VERSION = "0.73.7";
const TAG = `cua-driver-rs-v${VERSION}`;
const ARCHIVES = {
  "darwin-universal-binary.tar.gz": "5a20e20d1decb87a411edbc9bacc5da3496761abd09033a50fba56fe5876c9b9",
  "linux-arm64-binary.tar.gz": "78fb9aa5808d9957a5d2fa1f6d65bd490ca1a724806760a71d38c51afd26d680",
  "linux-x86_64-binary.tar.gz": "dd1fe766084961b7b13117b87321d7fc501ace870eb2d50330ef94921ba1081e",
  "windows-arm64-binary.zip": "61699be20963de8b535d60717da7c5205e416656da2d4e112dd13ccf46590190",
  "windows-x86_64-binary.zip": "6c631eabe1504c613d16567a2df245c441a7f37f11ca7818416e5085f9b2d8c3",
};
// A thin slice retains its original Developer ID signature. Pin it for offline reuse.
const MAC_SLICES = {
  arm64: "405848fcd20ef52ad1ff156678bf6870c3a2b0f49b9cb542b8174677889f982e",
  x64: "a37a99913146a6dbf87599a547f7172e024d354d987bcaf613a8f3843f53bf01",
};
const NOTICES = {
  "LICENSE.md": "c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9",
  "libs/cua-driver/rust/THIRD_PARTY_NOTICES.md": "5860ee54b73d3d84f8af8a3c3fc996739755297d91e259314416378548ee8f6d",
};

export function cuaDriverRelease(platform, arch) {
  const cpu = arch === "x64" ? "x86_64" : arch;
  const windows = platform === "win32";
  const target = platform === "darwin" ? "darwin-universal" : `${windows ? "windows" : platform}-${cpu}`;
  const asset = `${target}-binary.${windows ? "zip" : "tar.gz"}`;
  if (!["x64", "arm64"].includes(arch) || !ARCHIVES[asset]) {
    throw new Error(`Unsupported Cua Driver target: ${platform}-${arch}`);
  }
  return {
    archive: `cua-driver-rs-${VERSION}-${asset}`,
    sha256: ARCHIVES[asset],
    binary: windows ? "cua-driver.exe" : "cua-driver",
    notices: NOTICES,
  };
}

function verified(path, digest) {
  return existsSync(path) && hash("sha256", readFileSync(path)) === digest;
}

async function download(url, digest, directory) {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, basename(url));
  if (verified(path, digest)) return path;
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error(`Cua Driver download failed (${response.status}): ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash("sha256", bytes) !== digest) throw new Error(`Cua Driver SHA-256 mismatch: ${url}`);
  writeFileSync(path, bytes);
  return path;
}

export async function prepareCuaDriver({
  platform = process.platform,
  arch = process.arch,
  resources,
  root = join(import.meta.dirname, "..", "build", "cua-driver"),
  release = cuaDriverRelease(platform, arch),
} = {}) {
  const { archive, sha256, binary, notices } = release;
  const directory = join(root, `${platform}-${arch}`);
  const executable = join(directory, binary);
  const mac = platform === "darwin";
  if (!mac || !verified(executable, MAC_SLICES[arch])) {
    const url = `https://github.com/trycua/cua/releases/download/${TAG}/${archive}`;
    const source = await download(url, sha256, join(root, "cache"));
    mkdirSync(directory, { recursive: true });
    const stage = mkdtempSync(join(directory, ".extract-"));
    try {
      // Windows ships bsdtar, which can also extract the release ZIP.
      if (platform === "win32" && process.platform === "linux") execFileSync("unzip", [source, binary, "-d", stage]);
      else execFileSync("tar", ["-xf", source, "-C", stage, binary]);
      let cli = join(stage, binary);
      if (mac) {
        const slice = join(stage, "thin");
        execFileSync("lipo", [cli, "-thin", arch === "x64" ? "x86_64" : "arm64", "-output", slice]);
        if (!verified(slice, MAC_SLICES[arch])) throw new Error(`Unexpected Cua Driver ${arch} slice`);
        cli = slice;
      }
      renameSync(cli, executable);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  chmodSync(executable, 0o755);
  const files = [executable];
  for (const [path, digest] of Object.entries(notices)) {
    const url = `https://raw.githubusercontent.com/trycua/cua/${TAG}/${path}`;
    files.push(await download(url, digest, join(root, "notices")));
  }
  if (resources) {
    const destination = join(resources, "cua-driver");
    mkdirSync(destination, { recursive: true });
    for (const file of files) copyFileSync(file, join(destination, basename(file)));
  }
  return executable;
}

if (import.meta.main) console.log(await prepareCuaDriver());
