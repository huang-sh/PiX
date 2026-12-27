<script setup lang="ts">
import ProviderIcon from "./ProviderIcon.vue";
import { providerName } from "./provider-icons";

defineProps<{ provider?: string; modelLabel: string }>();
</script>

<template>
  <span class="inline-flex min-w-0 items-center gap-1">
    <ProviderIcon
      v-if="provider"
      :provider="provider"
      :title="providerName(provider)"
      class="model-provider inline-grid shrink-0 place-content-center"
    />
    <span class="model-label truncate">{{ modelLabel }}</span>
  </span>
</template>

<style scoped>
.model-provider {
  width: 14px;
  height: 14px;
}
</style>
