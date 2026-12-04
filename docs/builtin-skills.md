# Built-in skills

Skills that ship with PiX live in `skills/<name>/SKILL.md` at the repo root,
one folder per skill with auxiliary files beside `SKILL.md`. They are plain
markdown — no npm install, the same tree ships everywhere.

- **Distribution.** electron-builder copies the tree to `<resources>/skills`
  outside the asar; the SSH/WSL installer uploads it beside the server bundle
  (`~/.pix/server/current/skills`); dev runs read the repo directory directly.
  `src/core/agent/builtin-skills.ts` resolves all three layouts from the module
  location, and `checkPackagedSkills` (afterPack hook) fails a package whose
  tree went missing.
- **Discovery and precedence.** The tree is injected through
  `resourceLoaderOptions.additionalSkillPaths`, which pi ranks below every
  user-discovered skill: a same-named user or project skill always wins. The
  bundled row is then absent from the list, and the winning row carries a
  "shadows built-in" badge (fed by pi's collision diagnostics) so the list
  explains itself.
- **Read-only by design.** Bundled files are never written — install dirs are
  replaced on upgrade and may not be writable at all. The settings page shows
  them under their own "built-in" category with a lock badge and a read-only
  viewer. `getSkill` reads anything the loader lists; every write path stays
  behind the editable-roots assertion in `skill-files.ts`.
- **Manual-only toggle.** The per-skill "manual only" switch records a runtime
  override in `~/.pix/skill-overrides.json` — per machine, so a remote host
  keeps its own — which the `skillsOverride` hook applies at load time. The
  preference survives upgrades without touching the bundled files.
- **Adding one.** Drop a folder with a spec-valid `SKILL.md` into `skills/`.
  `test/builtin-skills.test.ts` validates every entry, and the packaged smoke
  test exercises list/view/toggle against a real build. Note that a host only
  refreshes its bundled skills when `PIX_HOST_VERSION` changes.
