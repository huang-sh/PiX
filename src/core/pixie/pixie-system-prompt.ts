import { PIXIE_DOCS, composePixieSystemPrompt } from "../../shared/pixie-prompt.js";
import type { PixiePromptCustomization } from "../../shared/types.js";
import { piPackagePaths } from "../agent/sdk-internals.js";

/** Build Pixie's default docs with paths resolved by the SDK on this execution host. */
export async function composeRuntimePixieSystemPrompt(
  customization?: PixiePromptCustomization,
  skillsEnabled = false,
): Promise<string> {
  if (customization?.full?.trim() || customization?.docs?.trim())
    return composePixieSystemPrompt(customization, PIXIE_DOCS, skillsEnabled);
  const { getReadmePath, getDocsPath, getExamplesPath } = await piPackagePaths();
  const docs = `${PIXIE_DOCS}

Pi SDK documentation on this execution host:
- Main documentation: ${getReadmePath()}
- Additional docs: ${getDocsPath()}
- Examples: ${getExamplesPath()}`;
  return composePixieSystemPrompt(customization, docs, skillsEnabled);
}
