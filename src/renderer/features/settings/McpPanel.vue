<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { RefreshCw } from "@lucide/vue";
import type { McpConfigBundle, McpConnectionTest, McpScope } from "../../../shared/mcp";
import { desktop } from "../../api";
import Button from "../../components/ui/Button.vue";
import { useWorkspaceStore } from "../../stores/workspace";

const { t } = useI18n();
const workspace = useWorkspaceStore();
const bundle = ref<McpConfigBundle>();
const scope = ref<McpScope>("global");
const drafts = ref({ global: "", project: "" });
const error = ref("");
const message = ref("");
const busy = ref("");
const tests = ref(new Map<string, McpConnectionTest>());
const file = computed(() => bundle.value?.[scope.value]);
const anyDirty = computed(
  () =>
    !!bundle.value &&
    (drafts.value.global !== bundle.value.global.text ||
      (bundle.value.project && drafts.value.project !== bundle.value.project.text)),
);
const rows = computed(
  () => bundle.value?.servers.map((server) => ({ ...server, result: tests.value.get(server.name) })) ?? [],
);
let generation = 0;
onBeforeUnmount(() => {
  generation++;
});
const dirty = computed(() => !!file.value && drafts.value[scope.value] !== file.value.text);
const example = JSON.stringify(
  {
    mcpServers: {
      filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
      docs: { url: "https://example.com/mcp" },
    },
  },
  null,
  2,
);

function adopt(value: McpConfigBundle) {
  bundle.value = value;
  drafts.value = { global: value.global.text, project: value.project?.text ?? "" };
  tests.value = new Map();
}

async function load() {
  const request = ++generation;
  busy.value = "load";
  error.value = "";
  message.value = "";
  try {
    const value = await desktop.invoke("mcp.get");
    if (request !== generation) return;
    adopt(value);
    if (scope.value === "project" && !bundle.value?.project) scope.value = "global";
  } catch (failure) {
    if (request === generation) error.value = failure instanceof Error ? failure.message : String(failure);
  } finally {
    if (request === generation) busy.value = "";
  }
}

async function save() {
  const current = file.value;
  if (!current) return;
  const request = generation;
  busy.value = "save";
  error.value = "";
  message.value = "";
  try {
    const otherScope = scope.value === "global" ? "project" : "global";
    const otherDraft = drafts.value[otherScope];
    const otherDirty = otherDraft !== bundle.value?.[otherScope]?.text;
    const saved = await desktop.invoke("mcp.save", {
      scope: scope.value,
      text: drafts.value[scope.value],
      revision: current.revision,
    });
    if (request !== generation) return;
    adopt(saved);
    if (otherDirty) drafts.value[otherScope] = otherDraft;
    message.value = t("settings.mcp.saved");
  } catch (failure) {
    if (request === generation) error.value = failure instanceof Error ? failure.message : String(failure);
  } finally {
    if (request === generation) busy.value = "";
  }
}

async function run(name: string, action: "test" | "login" | "logout") {
  const request = generation;
  busy.value = `${action}:${name}`;
  error.value = "";
  message.value = "";
  try {
    if (action === "test") {
      const result = await desktop.invoke("mcp.test", { name });
      if (request !== generation) return;
      tests.value.set(name, result);
    } else {
      if (action === "login") await desktop.invoke("mcp.login", { name });
      else await desktop.invoke("mcp.logout", { name });
      if (request !== generation) return;
      tests.value.delete(name);
      message.value = t(action === "login" ? "settings.mcp.signedIn" : "settings.mcp.signedOut");
    }
  } catch (failure) {
    if (request === generation) error.value = failure instanceof Error ? failure.message : String(failure);
  } finally {
    if (request === generation) busy.value = "";
  }
}

watch(
  () => workspace.project,
  () => {
    bundle.value = undefined;
    tests.value = new Map();
    void load();
  },
  { immediate: true },
);
</script>

<template>
  <div class="settings-stack mcp-panel">
    <p class="settings-hint">{{ t("settings.mcp.description") }}</p>
    <section class="settings-card mcp-config">
      <header class="mcp-toolbar">
        <div class="mcp-scopes" :aria-label="t('settings.mcp.scope')">
          <Button
            v-for="target in ['global', 'project'] as const"
            :key="target"
            :variant="scope === target ? 'default' : 'outline'"
            size="sm"
            :disabled="!!busy || (target === 'project' && !bundle?.project)"
            :aria-pressed="scope === target"
            @click="scope = target"
          >
            {{ t(`settings.scopeBadges.${target}`) }}
          </Button>
        </div>
        <Button variant="ghost" size="sm" :disabled="!!busy || anyDirty" @click="load">
          <RefreshCw :size="14" />{{ t("settings.mcp.refresh") }}
        </Button>
      </header>
      <template v-if="file">
        <label for="mcp-config-text" class="mcp-path">{{ file.path }}</label>
        <textarea
          id="mcp-config-text"
          v-model="drafts[scope]"
          spellcheck="false"
          :disabled="!!busy"
          :aria-label="t('settings.mcp.config')"
        />
        <div class="mcp-toolbar">
          <p class="settings-hint">{{ t("settings.mcp.applyHint") }}</p>
          <Button :disabled="!!busy || !dirty" @click="save">
            {{ t(busy === "save" ? "settings.saving" : "settings.mcp.save") }}
          </Button>
        </div>
        <Button v-if="dirty" variant="ghost" size="sm" :disabled="!!busy" @click="drafts[scope] = file.text">
          {{ t("settings.mcp.discard") }}
        </Button>
      </template>
      <p v-else-if="busy" class="settings-hint">{{ t("settings.mcp.loading") }}</p>
      <details>
        <summary>{{ t("settings.mcp.example") }}</summary>
        <pre>{{ example }}</pre>
        <p class="settings-hint">{{ t("settings.mcp.exampleHint") }}</p>
      </details>
    </section>
    <p v-if="error" class="mcp-error" role="alert">{{ error }}</p>
    <p v-if="message" class="mcp-message" role="status">{{ message }}</p>
    <p v-for="issue in bundle?.errors" :key="issue" class="mcp-error">{{ issue }}</p>
    <section class="settings-card mcp-servers">
      <h2>{{ t("settings.mcp.servers") }}</h2>
      <p class="settings-hint">{{ t("settings.mcp.testHint") }}</p>
      <p v-if="bundle && !bundle.servers.length" class="settings-hint">{{ t("settings.mcp.empty") }}</p>
      <article v-for="server in rows" :key="server.name" class="mcp-server">
        <div class="mcp-toolbar">
          <div>
            <h3>{{ server.name }}</h3>
            <p class="settings-hint">
              {{ server.transport }} · {{ server.exposure }} · {{ t(`settings.scopeBadges.${server.scope}`) }}
            </p>
            <p v-if="!server.enabled" class="settings-hint">{{ t("settings.mcp.disabled") }}</p>
          </div>
          <div class="mcp-actions">
            <Button
              variant="outline"
              size="sm"
              :disabled="!!busy || !server.enabled || dirty"
              @click="run(server.name, 'test')"
            >
              {{ t(busy === `test:${server.name}` ? "settings.mcp.testing" : "settings.mcp.test") }}
            </Button>
            <template v-if="server.oauth">
              <Button
                variant="outline"
                size="sm"
                :disabled="!!busy || !server.enabled || dirty"
                @click="run(server.name, 'login')"
              >
                {{ t("settings.mcp.signIn") }}
              </Button>
              <Button variant="ghost" size="sm" :disabled="!!busy || dirty" @click="run(server.name, 'logout')">
                {{ t("settings.mcp.signOut") }}
              </Button>
            </template>
          </div>
        </div>
        <template v-if="server.result">
          <p role="status">{{ t(`settings.mcp.results.${server.result.kind}`) }}</p>
          <template v-if="server.result?.kind === 'connected'">
            <p class="settings-hint">{{ t("settings.mcp.toolCount", { n: server.result.tools.length }) }}</p>
            <details v-if="server.result.tools.length">
              <summary>{{ t("settings.mcp.tools") }}</summary>
              <ul>
                <li v-for="tool in server.result.tools" :key="tool.name">
                  <code>{{ tool.name }}</code>
                  <p>{{ tool.description }}</p>
                </li>
              </ul>
            </details>
          </template>
          <p v-else-if="server.result?.kind === 'failed' || server.result?.kind === 'needs-auth'" class="mcp-error">
            {{ server.result.message }}
          </p>
        </template>
      </article>
    </section>
  </div>
</template>

<style scoped>
.mcp-config,
.mcp-servers {
  padding: 18px;
}
.mcp-toolbar,
.mcp-actions,
.mcp-scopes {
  display: flex;
  align-items: center;
  gap: 8px;
}
.mcp-toolbar {
  justify-content: space-between;
  flex-wrap: wrap;
}
.mcp-path {
  display: block;
  overflow-wrap: anywhere;
  margin: 16px 0 8px;
  font-family: var(--font-mono);
  font-size: var(--font-size-small);
}
textarea {
  display: block;
  width: 100%;
  min-height: 280px;
  resize: vertical;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
  font-family: var(--font-mono);
  font-size: var(--font-size-small);
  line-height: 1.6;
  tab-size: 2;
}
.mcp-toolbar > p {
  flex: 1;
  min-width: 200px;
}
details {
  margin-top: 12px;
}
summary {
  cursor: pointer;
  font-size: var(--font-size-small);
}
pre {
  overflow: auto;
  padding: 12px;
  background: var(--muted-surface);
  border-radius: var(--radius-md);
}
.mcp-server {
  padding-top: 16px;
  margin-top: 16px;
  border-top: 1px solid var(--border);
}
h2,
h3 {
  margin: 0;
  font-size: var(--font-size-body);
}
.mcp-error {
  color: var(--danger);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.mcp-message {
  color: var(--success);
}
li p {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
