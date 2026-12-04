import { fileURLToPath } from "node:url";
import { prepareLinuxCliHooks } from "./linux-cli-hooks.mjs";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const server = new URL("../server/", import.meta.url);
const manifestFile = new URL("package.json", server);
const original = readFileSync(manifestFile, "utf8");
const manifest = JSON.parse(original);
const root = JSON.parse(readFileSync(new URL("../package.json", server), "utf8"));

// The server chooses its runtime packages. The root owns their version specs,
// including the two built-in extensions packaged separately by Electron.
for (const name of Object.keys(manifest.dependencies)) {
  const spec = root.dependencies[name] ?? root.devDependencies[name];
  if (!spec) throw new Error(`Server dependency ${name} is missing from the root package.json`);
  manifest.dependencies[name] = spec;
}
manifest.allowScripts = Object.fromEntries(
  Object.entries(root.allowScripts).filter(([selector]) => {
    return Object.keys(manifest.dependencies).some((name) => selector === name || selector.startsWith(name + "@"));
  }),
);
manifest.version = root.version;
manifest.engines = root.engines;
const json = JSON.stringify(manifest, null, 2) + "\n";
if (original !== json) writeFileSync(manifestFile, json);

const locked = JSON.parse(readFileSync(new URL("package-lock.json", server), "utf8"));
const lockedRoot = locked.packages[""];
if (
  locked.version !== manifest.version ||
  lockedRoot.version !== manifest.version ||
  !isDeepStrictEqual(lockedRoot.engines, manifest.engines) ||
  !isDeepStrictEqual(lockedRoot.dependencies, manifest.dependencies)
) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Run npm run build:server to update the server lockfile");
  execFileSync(
    process.execPath,
    [npm, "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
    {
      cwd: server,
      stdio: "inherit",
    },
  );
}

for (const name of ["skills", "pixie-skills"]) {
  const destination = new URL(`${name}/`, server);
  rmSync(destination, { recursive: true, force: true });
  cpSync(new URL(`../${name}/`, import.meta.url), destination, { recursive: true });
}
cpSync(new URL("../LICENSE", import.meta.url), new URL("LICENSE", server));

prepareLinuxCliHooks(fileURLToPath(new URL("../build/generated/", import.meta.url)));
