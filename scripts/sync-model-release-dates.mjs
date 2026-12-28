import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

const {
  values: { auto, check, source = "https://models.dev/api.json" },
} = parseArgs({
  options: { auto: { type: "boolean" }, check: { type: "boolean" }, source: { type: "string" } },
});
if (auto && check) throw new Error("--auto and --check are mutually exclusive");
const output = fileURLToPath(new URL("../src/renderer/components/model-release-dates.json", import.meta.url));
const mirrors = { "zai-coding-cn": "zai" };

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

const readJson = async (url) => JSON.parse(await readFile(url, "utf8"));

async function chatCatalog(catalog) {
  const { files } = await readJson(new URL(".manifest.json", catalog));
  const models = {};
  for (const file of Object.keys(files)) {
    const groups = await readJson(new URL(file, catalog));
    for (const group of Object.values(groups)) {
      for (const model of Object.values(group)) {
        if (model.type !== "chat") continue;
        if (`${model.provider}.json` !== file || !model.id) throw new Error(`Invalid chat model in ${file}`);
        (models[model.provider] ??= {})[model.id] = model;
      }
    }
  }
  return models;
}

async function fetchSource(url) {
  if (auto && process.env.npm_config_offline === "true") throw new Error("npm is offline");
  const response = await fetch(url, { signal: AbortSignal.timeout(auto ? 5_000 : 60_000) });
  if (!response.ok) throw new Error(`${url} responded ${response.status}`);
  return response.text();
}

function releaseDates(models, source) {
  const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!record(source)) throw new Error("Unexpected models.dev layout");
  for (const [provider, entry] of Object.entries(source)) {
    if (!record(entry?.models) || (entry.id !== undefined && entry.id !== provider))
      throw new Error(`Invalid models.dev provider: ${provider}`);
    for (const [id, model] of Object.entries(entry.models)) {
      if (!record(model) || (model.id !== undefined && model.id !== id))
        throw new Error(`Invalid models.dev model: ${provider}/${id}`);
      if (model.release_date !== undefined && typeof model.release_date !== "string")
        throw new Error(`Invalid models.dev release_date: ${provider}/${id}`);
    }
  }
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

async function sync() {
  const catalog = new URL("./providers/data/", import.meta.resolve("@earendil-works/pi-ai/models"));
  const lock = await readJson(new URL("../package-lock.json", import.meta.url));
  const { version: piAiVersion } = await readJson(new URL("../../../package.json", catalog));
  if (!piAiVersion || piAiVersion !== lock.packages["node_modules/@earendil-works/pi-ai"].version)
    throw new Error("Install the locked pi-ai version with npm ci before syncing release dates");
  if (auto && (await readJson(output)).piAiVersion === piAiVersion) return;

  const models = await chatCatalog(catalog);
  const text = /^https?:\/\//.test(source) ? await fetchSource(source) : await readFile(source, "utf8");
  const { dates, mirrored } = releaseDates(models, JSON.parse(text));
  const content = JSON.stringify({ piAiVersion, dates }, null, 2) + "\n";
  const target = relative(process.cwd(), output);
  if (check) {
    const current = await readFile(output, "utf8");
    if (current !== content) throw new Error(`${target} is out of date. Run npm run sync:model-release-dates.`);
    console.log(`${target} matches ${source} for pi-ai ${piAiVersion}`);
    return;
  }
  const temporary = `${output}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, output);
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(
    `Wrote ${Object.keys(dates).length} release dates for pi-ai ${piAiVersion}, ${mirrored} through endpoint mirrors, from ${source} to ${target}`,
  );
}

try {
  await sync();
} catch (error) {
  if (!auto) throw error;
  console.warn(`PiX: ${error.message}. Keeping previous release dates; the next install will retry.`);
}
