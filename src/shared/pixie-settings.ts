import type { PixieSettings, ResolvedPixieSkillPolicy } from "./types.js";

export function resolvePixieSkillPolicy(settings?: PixieSettings): ResolvedPixieSkillPolicy {
  const outputStyle = settings?.skills?.outputStyle?.trim();
  return {
    enabled: settings?.skills?.enabled !== false,
    ...(outputStyle ? { outputStyle } : {}),
  };
}
