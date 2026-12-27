import type { RuntimeModel } from "../../shared/types";
import releaseDates from "./model-release-dates.json";

type Release = Pick<RuntimeModel, "provider" | "id">;
const dates: Readonly<Record<string, string>> = releaseDates;

export function modelReleaseDate(model: Release) {
  return dates[`${model.provider}/${model.id}`];
}

export function byReleaseDate<T extends Release>(models: readonly T[]): T[] {
  const key = (model: Release) => modelReleaseDate(model) ?? "";
  return [...models].sort((a, b) => (key(b) > key(a) ? 1 : key(b) < key(a) ? -1 : 0));
}
