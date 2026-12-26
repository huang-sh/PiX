import type { RuntimeModel } from "../../shared/types";
import { providerName } from "./provider-icons";

export function modelSummary(model?: RuntimeModel | null, level?: string) {
  const provider = model?.provider;
  const modelLabel = model?.name || model?.id || "—";
  return {
    provider,
    modelLabel,
    thinkingLevel: level || "—",
    detail: provider ? `${providerName(provider)} / ${modelLabel}` : modelLabel,
  };
}
