import type { RuntimeModel } from "../../shared/types";

export function providerName(id: string) {
  return providerBrands.get(id)?.name ?? id.charAt(0).toUpperCase() + id.slice(1);
}

type ProviderBrand = { name: string; icon: `${string}.svg`; monochrome?: boolean };

export const providerBrands: ReadonlyMap<RuntimeModel["provider"], ProviderBrand> = new Map([
  ["openai", { name: "OpenAI", icon: "openai.svg", monochrome: true }],
  ["openai-codex", { name: "OpenAI Codex", icon: "openai.svg", monochrome: true }],
  ["anthropic", { name: "Anthropic", icon: "claude.svg" }],
  ["google", { name: "Google", icon: "gemini-color.svg" }],
  ["google-ai-ultra", { name: "Google AI Ultra", icon: "gemini-color.svg" }],
  ["google-vertex", { name: "Google Vertex AI", icon: "vertexai-color.svg" }],
  ["xai", { name: "xAI", icon: "grok.svg", monochrome: true }],
  ["github-copilot", { name: "GitHub Copilot", icon: "copilot.svg", monochrome: true }],
  ["deepseek", { name: "DeepSeek", icon: "deepseek-color.svg" }],
  ["zai", { name: "Z.AI", icon: "zai.svg", monochrome: true }],
  ["zai-coding-cn", { name: "Z.AI Coding CN", icon: "zai.svg", monochrome: true }],
  ["openrouter", { name: "OpenRouter", icon: "openrouter.svg", monochrome: true }],
  ["minimax", { name: "MiniMax", icon: "minimax.svg" }],
  ["minimax-cn", { name: "MiniMax CN", icon: "minimax.svg" }],
  ["opencode", { name: "OpenCode", icon: "opencode.svg", monochrome: true }],
  ["opencode-go", { name: "OpenCode Go", icon: "opencode.svg", monochrome: true }],
  ["azure", { name: "Azure", icon: "azure-color.svg" }],
  ["amazon-bedrock", { name: "Amazon Bedrock", icon: "bedrock-color.svg" }],
  ["groq", { name: "Groq", icon: "groq.svg", monochrome: true }],
  ["mistral", { name: "Mistral", icon: "mistral-color.svg" }],
  ["moonshotai", { name: "Moonshot AI", icon: "moonshot.svg", monochrome: true }],
  ["moonshotai-cn", { name: "Moonshot AI CN", icon: "moonshot.svg", monochrome: true }],
  ["kimi-coding", { name: "Kimi Coding", icon: "kimi.svg", monochrome: true }],
  ["qwen-token-plan", { name: "Qwen Token Plan", icon: "qwen-color.svg" }],
  ["qwen-token-plan-cn", { name: "Qwen Token Plan CN", icon: "qwen-color.svg" }],
  ["qwen-token-plan-individual", { name: "Qwen Token Plan Individual", icon: "qwen-color.svg" }],
  ["qwen-token-plan-individual-cn", { name: "Qwen Token Plan Individual CN", icon: "qwen-color.svg" }],
]);
