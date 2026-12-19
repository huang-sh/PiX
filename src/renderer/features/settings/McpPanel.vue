<script setup lang="ts">
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block";
import { Alert } from "@/components/ui/alert";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import Disclosure from "@/components/Disclosure.vue";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { RefreshCw } from "@lucide/vue";
import type { McpConfigBundle, McpConnectionTest, McpScope } from "../../../shared/mcp";
import { desktop } from "../../api";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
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
    <Card class="mcp-config">
      <CardHeader class="mcp-toolbar px-0"
        ><CardTitle class="sr-only">{{ t("settings.mcp.description") }}</CardTitle>
        <RadioGroup
          v-model="scope"
          variant="segmented"
          class="mcp-scopes"
          orientation="horizontal"
          :aria-label="t('settings.mcp.scope')"
        >
          <RadioGroupItem
            variant="segment"
            :value="target"
            v-for="target in ['global', 'project'] as const"
            :key="target"
            :disabled="!!busy || (target === 'project' && !bundle?.project)"
          >
            {{ t(`settings.scopeBadges.${target}`) }}
          </RadioGroupItem>
        </RadioGroup>
        <Button variant="ghost" size="sm" :disabled="!!busy || anyDirty" @click="load">
          <RefreshCw data-icon="inline-start" />{{ t("settings.mcp.refresh") }}
        </Button> </CardHeader
      ><CardContent class="px-0">
        <template v-if="file">
          <Field class="gap-0" :data-disabled="!!busy">
            <FieldLabel for="mcp-config-text" class="mcp-path">{{ file.path }}</FieldLabel>
            <Textarea
              id="mcp-config-text"
              v-model="drafts[scope]"
              class="field-sizing-fixed"
              spellcheck="false"
              :disabled="!!busy"
              :aria-label="t('settings.mcp.config')"
              aria-describedby="mcp-config-hint"
            />
          </Field>
          <div class="mcp-toolbar">
            <FieldDescription id="mcp-config-hint">{{ t("settings.mcp.applyHint") }}</FieldDescription>
            <Button :disabled="!!busy || !dirty" @click="save">
              {{ t(busy === "save" ? "settings.saving" : "settings.mcp.save") }}
            </Button>
          </div>
          <Button v-if="dirty" variant="ghost" size="sm" :disabled="!!busy" @click="drafts[scope] = file.text">
            {{ t("settings.mcp.discard") }}
          </Button>
        </template>
        <p v-else-if="busy" class="settings-hint">{{ t("settings.mcp.loading") }}</p>
        <Disclosure class="mt-3" :label="t('settings.mcp.example')">
          <CodeBlock size="sm"
            ><CodeBlockContent wrap>{{ example }}</CodeBlockContent></CodeBlock
          >
          <p class="settings-hint">{{ t("settings.mcp.exampleHint") }}</p>
        </Disclosure>
      </CardContent></Card
    >
    <Alert v-if="error" class="whitespace-pre-wrap" data-mcp-error variant="destructive">{{ error }}</Alert>
    <p v-if="message" class="mcp-message" role="status">{{ message }}</p>
    <Alert v-for="issue in bundle?.errors" :key="issue" class="whitespace-pre-wrap" variant="destructive">{{
      issue
    }}</Alert>
    <Card class="mcp-servers">
      <CardHeader class="px-0"
        ><CardTitle role="heading" aria-level="2">{{ t("settings.mcp.servers") }}</CardTitle
        ><CardDescription>{{ t("settings.mcp.testHint") }}</CardDescription></CardHeader
      ><CardContent class="px-0">
        <Empty v-if="bundle && !bundle.servers.length" variant="plain" role="status"
          ><EmptyDescription>{{ t("settings.mcp.empty") }}</EmptyDescription></Empty
        >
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
              <Disclosure class="mt-3" v-if="server.result.tools.length" :label="t('settings.mcp.tools')">
                <ul>
                  <li v-for="tool in server.result.tools" :key="tool.name">
                    <code>{{ tool.name }}</code>
                    <p>{{ tool.description }}</p>
                  </li>
                </ul>
              </Disclosure>
            </template>
            <Alert
              v-else-if="server.result?.kind === 'failed' || server.result?.kind === 'needs-auth'"
              class="whitespace-pre-wrap"
              variant="destructive"
            >
              {{ server.result.message }}
            </Alert>
          </template>
        </article>
      </CardContent></Card
    >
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
  font-family: var(--font-mono);
  font-size: var(--font-size-small);
  line-height: 1.6;
  tab-size: 2;
}
.mcp-toolbar > p {
  flex: 1;
  min-width: 200px;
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
.mcp-message {
  color: var(--success);
}
li p {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
