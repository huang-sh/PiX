import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrichLoginPath, mergePath, parseLoginPath } from "../src/server/login-env.js";

test("mergePath puts login entries first and drops duplicates", () => {
  assert.equal(
    mergePath("/usr/local/bin:/usr/bin:/bin", "/home/dev/.nvm/versions/node/v22/bin:/usr/local/bin:/opt/custom/bin"),
    "/home/dev/.nvm/versions/node/v22/bin:/usr/local/bin:/opt/custom/bin:/usr/bin:/bin",
  );
  assert.equal(mergePath("", "/usr/bin"), "/usr/bin");
  assert.equal(mergePath("/usr/bin", ""), "/usr/bin");
});

test("parseLoginPath reads the delimited PATH and ignores shell noise", () => {
  const output = [
    "Welcome to fish 4.0",
    "bash: cannot set terminal process group",
    "\0/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n\0",
    "/a/path-like/shell/exit/message",
  ].join("\n");
  assert.equal(parseLoginPath(output), "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
  assert.equal(parseLoginPath("no paths here\nat all"), "");
  assert.equal(parseLoginPath(""), "");
  assert.equal(parseLoginPath("/usr/bin:/bin"), "");
  assert.equal(parseLoginPath("\0/usr/bin:/bin\n"), "");
  assert.equal(parseLoginPath("\0"), "");
});

test("login PATH parsing and merging preserve Unicode, whitespace and relative entries", () => {
  const login = "/home/开发者/My Tools/bin:/opt/C++ & Tools/bin:./local bin:/trailing space ";
  assert.equal(parseLoginPath(`hello\n\0${login}\n\0bye\n`), login);
  assert.equal(mergePath("/usr/bin:/bin", login), `${login}:/usr/bin:/bin`);
});

test(
  "enrichLoginPath merges a real shell's PATH despite surrounding output",
  { skip: process.platform === "win32" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "pix-login-path-"));
    const shell = join(root, "login-shell");
    const login = "/home/开发者/My Tools/bin:/usr/bin:/bin:/trailing space ";
    writeFileSync(
      shell,
      `#!/bin/sh\nprintf 'welcome\\n'\nPATH='${login}' /bin/sh -c "$2"\nprintf '/exit/message\\n'\n`,
      { mode: 0o755 },
    );
    const previous = { PATH: process.env.PATH, SHELL: process.env.SHELL };
    try {
      process.env.PATH = "/current/bin:/usr/bin";
      process.env.SHELL = shell;
      await enrichLoginPath();
      assert.equal(process.env.PATH, `${login}:/current/bin`);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);
