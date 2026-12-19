<script setup lang="ts">
import { Badge } from "@/components/ui/badge";
import { Folder, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { useExtensionsContext, useSettingsInspector } from "./settings-context";

const { t } = useI18n();
const { close, registerCloseButton } = useSettingsInspector();
const { selectedExtension, extensionName } = useExtensionsContext();
</script>

<template>
  <aside
    v-if="selectedExtension"
    id="extension-details-panel"
    class="settings-inspector flex h-full min-h-0 min-w-0 flex-col overflow-hidden extension-inspector"
    aria-labelledby="extension-details-title"
    @keydown.esc.stop="close"
  >
    <header class="settings-inspector-header">
      <div>
        <small>{{ t("settings.extensionDetails") }}</small>
        <h2 id="extension-details-title">{{ extensionName(selectedExtension.path) }}</h2>
        <span>{{ selectedExtension.source }}</span>
      </div>
      <Button
        :ref="registerCloseButton"
        type="button"
        variant="ghost"
        size="icon"
        class="settings-inspector-close"
        :aria-label="t('common.close')"
        @click="close"
        ><X data-icon="inline-start"
      /></Button>
    </header>
    <div
      :key="selectedExtension.resolvedPath"
      class="settings-inspector-body extension-detail-body"
      tabindex="0"
      :aria-label="t('settings.extensionDetails')"
    >
      <Badge variant="outline">{{ t(`settings.extensionFilters.${selectedExtension.scope}`) }}</Badge>
      <p v-if="selectedExtension.bundled" class="extension-no-capabilities">{{ t("settings.extensionBundledNote") }}</p>
      <div class="extension-path">
        <strong><Folder :size="13" />{{ t("settings.extensionLocation") }}</strong
        ><code>{{ selectedExtension.resolvedPath }}</code>
      </div>
      <div v-if="selectedExtension.tools.length || selectedExtension.commands.length" class="extension-capabilities">
        <section v-if="selectedExtension.tools.length">
          <h3>{{ t("settings.extensionTools", { n: selectedExtension.tools.length }) }}</h3>
          <div v-for="tool in selectedExtension.tools" :key="tool.name" class="extension-capability">
            <code>{{ tool.name }}</code>
            <p v-if="tool.description">{{ tool.description }}</p>
          </div>
        </section>
        <section v-if="selectedExtension.commands.length">
          <h3>{{ t("settings.extensionCommands", { n: selectedExtension.commands.length }) }}</h3>
          <div v-for="command in selectedExtension.commands" :key="command.name" class="extension-capability">
            <code>/{{ command.name }}</code>
            <p v-if="command.description">{{ command.description }}</p>
          </div>
        </section>
      </div>
      <p v-else class="extension-no-capabilities">{{ t("settings.extensionNoCapabilities") }}</p>
    </div>
  </aside>
</template>

<style scoped>
.extension-detail-body > .extension-path {
  margin-top: 24px;
}
.extension-inspector .extension-capability p {
  font-size: var(--font-size-ui);
  line-height: 1.7;
}
.extension-path strong {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
  font-size: var(--font-size-caption);
  font-weight: 500;
}
.extension-path code {
  display: block;
  margin-top: 7px;
  padding: 9px;
  border-radius: 6px;
  background: var(--surface-subtle);
  color: var(--muted);
  font-size: var(--font-size-caption);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.extension-capabilities {
  display: grid;
  gap: 18px;
  margin-top: 19px;
}
.extension-capabilities section > h3 {
  margin: 0;
  color: var(--text);
  font-size: var(--font-size-ui);
  font-weight: 600;
}
.extension-capability {
  margin-top: 9px;
}
.extension-capability code {
  color: var(--accent-strong);
  font-size: var(--font-size-small);
  overflow-wrap: anywhere;
}
</style>
