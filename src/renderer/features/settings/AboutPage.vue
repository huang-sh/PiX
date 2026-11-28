<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
import { Check, Copy, ExternalLink, FolderOpen } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { version } from "../../../../package.json";
import { desktop } from "../../api";
import Button from "../../components/ui/Button.vue";

const { t } = useI18n();
const logoSrc = "icon.png";
const repositoryUrl = "https://github.com/huang-sh/PiX";
const error = ref("");
const copied = ref<"version" | "environment">();
let copyTimer: ReturnType<typeof setTimeout> | undefined;

onBeforeUnmount(() => clearTimeout(copyTimer));

async function copyDetails(kind: "version" | "environment") {
  error.value = "";
  try {
    await navigator.clipboard.writeText(kind === "version" ? version : `PiX ${version}\n${navigator.userAgent}`);
    copied.value = kind;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.value = undefined;
    }, 1800);
  } catch {
    error.value = t("settings.about.copyFailed");
  }
}

async function openLink(url: string) {
  error.value = "";
  try {
    await desktop.invoke("app.openExternal", { url });
  } catch {
    error.value = t("settings.about.openFailed");
  }
}

async function openDirectory(route: "app.revealLogs" | "app.openConfigDirectory") {
  error.value = "";
  try {
    if (route === "app.revealLogs") await desktop.invoke(route);
    else await desktop.invoke("app.openConfigDirectory");
  } catch {
    error.value = t(route === "app.revealLogs" ? "settings.about.logsFailed" : "settings.about.configFailed");
  }
}
</script>

<template>
  <section class="about-page" aria-labelledby="about-name">
    <div class="about-hero">
      <img class="about-logo" :src="logoSrc" alt="" width="64" height="64" draggable="false" />
      <h2 id="about-name">PiX</h2>
      <p class="about-subtitle">{{ t("settings.about.builtOn") }}</p>
      <div class="about-version-row">
        <p class="about-version">{{ t("settings.about.version", { version }) }}</p>
        <button
          type="button"
          class="about-copy-version"
          :title="t('settings.about.copyVersion')"
          :aria-label="t('settings.about.copyVersion')"
          @click="copyDetails('version')"
        >
          <Check v-if="copied === 'version'" :size="12" />
          <Copy v-else :size="12" />
          <span>{{ t(copied === "version" ? "settings.about.copiedVersion" : "settings.about.copyVersion") }}</span>
        </button>
      </div>
    </div>
    <div class="about-actions">
      <Button variant="outline" data-about-updates @click="openLink(`${repositoryUrl}/releases`)">
        <ExternalLink :size="14" aria-hidden="true" />
        {{ t("settings.about.checkUpdates") }}
      </Button>
      <Button variant="outline" data-about-source @click="openLink(repositoryUrl)">
        <ExternalLink :size="14" aria-hidden="true" />
        {{ t("settings.about.sourceFeedback") }}
      </Button>
      <Button variant="outline" data-about-logs @click="openDirectory('app.revealLogs')">
        <FolderOpen :size="14" aria-hidden="true" />
        {{ t("settings.about.openLogs") }}
      </Button>
      <Button variant="outline" data-about-config @click="openDirectory('app.openConfigDirectory')">
        <FolderOpen :size="14" aria-hidden="true" />
        {{ t("settings.about.openConfig") }}
      </Button>
      <Button variant="outline" data-about-environment @click="copyDetails('environment')">
        <Check v-if="copied === 'environment'" :size="14" aria-hidden="true" />
        <Copy v-else :size="14" aria-hidden="true" />
        {{ t(copied === "environment" ? "settings.about.copiedVersion" : "settings.about.copyEnvironment") }}
      </Button>
    </div>
    <p class="about-hint">{{ t("settings.about.updatesHint") }}</p>
    <p v-if="error" class="about-error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.about-page {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 36px 24px 32px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface);
  text-align: center;
}
.about-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
}
.about-logo {
  object-fit: contain;
  border-radius: 16px;
}
.about-page h2 {
  margin: 16px 0 4px;
  color: var(--text);
  font-size: 20px;
  font-weight: 650;
  line-height: 1.3;
}
.about-subtitle {
  margin: 0;
  color: var(--muted);
  font-size: var(--font-size-small);
  line-height: 1.5;
}
.about-version-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 16px 0 24px;
}
.about-version {
  margin: 0;
  padding: 3px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-subtle);
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: var(--font-size-caption);
}
.about-copy-version {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  color: var(--muted);
  font-size: 11px;
  transition:
    background-color 120ms ease,
    color 120ms ease;
}
.about-copy-version:hover {
  background: var(--muted-surface);
  color: var(--text);
}
.about-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
}
.about-hint {
  margin: 18px 0 0;
  color: var(--faint);
  font-size: var(--font-size-caption);
  line-height: 1.5;
}
.about-error {
  margin: 12px 0 0;
  color: var(--danger);
  font-size: var(--font-size-small);
}
</style>
