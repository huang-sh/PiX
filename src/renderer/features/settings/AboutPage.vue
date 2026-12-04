<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { version } from "../../../../package.json";
import { desktop } from "../../api";
import Button from "../../components/ui/Button.vue";

const { t } = useI18n();
const logoSrc = "icon.png";
const repositoryUrl = "https://github.com/huang-sh/PiX";
const error = ref("");

async function openLink(url: string) {
  error.value = "";
  try {
    await desktop.invoke("app.openExternal", { url });
  } catch {
    error.value = t("settings.about.openFailed");
  }
}
</script>

<template>
  <section class="about-page" aria-labelledby="about-name">
    <img class="about-logo" :src="logoSrc" alt="" width="72" height="72" draggable="false" />
    <h1 id="about-name">PiX</h1>
    <p class="about-subtitle">{{ t("settings.about.builtOn") }}</p>
    <p class="about-version">{{ t("settings.about.version", { version }) }}</p>
    <div class="about-actions">
      <Button variant="ghost" data-about-updates @click="openLink(`${repositoryUrl}/releases`)">
        {{ t("settings.about.checkUpdates") }}
      </Button>
      <Button variant="ghost" data-about-source @click="openLink(repositoryUrl)"> GitHub </Button>
    </div>
    <p v-if="error" class="about-error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.about-page {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: min(100%, 30rem);
  text-align: center;
}
.about-logo {
  inline-size: clamp(64px, 13cqi, 176px);
  block-size: auto;
  object-fit: contain;
  border-radius: 18px;
}
.about-page h1 {
  margin: 8px 0 6px;
  color: var(--text);
  font-size: clamp(30px, 4.4cqi, 60px);
  font-weight: 650;
  line-height: 1.15;
}
.about-subtitle {
  margin: 0;
  color: var(--muted);
  font-size: clamp(22px, 2.5cqi, 34px);
  line-height: 1.5;
}
.about-version {
  margin: 12px 0 16px;
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: clamp(20px, 2.2cqi, 30px);
}
.about-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: clamp(4px, 0.7cqi, 10px);
}
.about-actions > button {
  min-height: clamp(var(--control-height), 3.2cqi, 44px);
  font-size: clamp(19px, 2.05cqi, 28px);
}
.about-actions > button:hover {
  background-color: transparent;
  text-decoration: underline;
  text-underline-offset: 3px;
}
.about-error {
  margin: 12px 0 0;
  color: var(--danger);
  font-size: var(--font-size-small);
}
</style>
