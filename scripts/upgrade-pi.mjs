import { execFileSync } from "node:child_process";

const version = process.argv[2];
if (process.argv.length !== 3 || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version))
  throw new Error("Usage: npm run upgrade:pi -- <version>");

const packages = ["pi-ai", "pi-coding-agent", "pi-tui"].map((name) => `@earendil-works/${name}@${version}`);
execFileSync(process.execPath, [process.env.npm_execpath, "install", "--save-exact", ...packages], {
  stdio: "inherit",
});
