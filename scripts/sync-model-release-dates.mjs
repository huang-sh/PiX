import { readFile, readdir, writeFile } from "node:fs/promises";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";

const usage = "Usage: node scripts/sync-model-release-dates.mjs [--check] [--source <models.dev api.json URL or file>]";
const defaultSource = "https://models.dev/api.json";
const output = fileURLToPath(new URL("../src/renderer/components/model-release-dates.json", import.meta.url));
const catalog = new URL("./providers/data/", import.meta.resolve("@earendil-works/pi-ai/models"));
const mirrors = { "zai-coding-cn": "zai" };
const formatting = await prettier.resolveConfig(fileURLToPath(import.meta.url));

const calendarDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value ? value : undefined;
};

const endpointOnly = (mirror, vendor) =>
  [...new Set([...Object.keys(mirror), ...Object.keys(vendor)])].every(
    (field) =>
      field === "provider" || field === "baseUrl" || JSON.stringify(mirror[field]) === JSON.stringify(vendor[field]),
  );

async function chatCatalog() {
  const models = {};
  for (const file of (await readdir(catalog)).filter((name) => name.endsWith(".json")).sort()) {
    const groups = Object.values(JSON.parse(await readFile(new URL(file, catalog), "utf8")));
    for (const model of groups.flatMap((group) => Object.values(group)))
      if (model.type === "chat") (models[file.slice(0, -".json".length)] ??= {})[model.id] = model;
  }
  return models;
}

async function fetchSource(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} responded ${response.status}`);
  return response.text();
}

function releaseDates(models, source) {
  const providers = Object.values(source);
  if (!providers.length || providers.some((provider) => typeof provider?.models !== "object"))
    throw new Error("Unexpected models.dev layout");
  const dates = {};
  let mirrored = 0;
  for (const [provider, entries] of Object.entries(models)) {
    const vendor = mirrors[provider];
    for (const [id, model] of Object.entries(entries)) {
      const own = calendarDate(source[provider]?.models?.[id]?.release_date);
      const twin = vendor && models[vendor]?.[id];
      const date =
        own ??
        (twin && endpointOnly(model, twin) ? calendarDate(source[vendor]?.models?.[id]?.release_date) : undefined);
      if (!date) continue;
      dates[`${provider}/${id}`] = date;
      if (!own) mirrored++;
    }
  }
  const entries = Object.entries(dates).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (!entries.length) throw new Error("No catalog model has a calendar release date in the source");
  return { dates: Object.fromEntries(entries), mirrored };
}

const args = process.argv.slice(2);
const takeFlag = (flag) => {
  const index = args.indexOf(flag);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
};
const takeValue = (flag) => {
  const index = args.indexOf(flag);
  const value = args[index + 1];
  if (index === -1) return undefined;
  if (!value || value.startsWith("--")) throw new Error(usage);
  args.splice(index, 2);
  return value;
};
const check = takeFlag("--check");
const location = takeValue("--source") ?? defaultSource;
if (args.length) throw new Error(usage);

const text = /^https?:\/\//.test(location) ? await fetchSource(location) : await readFile(location, "utf8");
const { dates, mirrored } = releaseDates(await chatCatalog(), JSON.parse(text));
const content = await prettier.format(`${JSON.stringify(dates, null, 2)}\n`, { ...formatting, filepath: output });
const target = relative(process.cwd(), output);
if (check) {
  const current = await readFile(output, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (current !== content) throw new Error(`${target} is out of date. Run npm run sync:model-release-dates.`);
  console.log(`${target} matches ${location}`);
} else {
  await writeFile(output, content);
  console.log(
    `Wrote ${Object.keys(dates).length} release dates, ${mirrored} through endpoint mirrors, from ${location} to ${target}`,
  );
}
