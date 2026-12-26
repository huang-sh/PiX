<script setup lang="ts">
import { computed } from "vue";
import { providerBrands } from "./provider-icons";

const props = defineProps<{ provider: string }>();
const brand = computed(() => providerBrands.get(props.provider));
</script>

<template>
  <span v-if="!brand" aria-hidden="true">{{ provider.slice(0, 1).toUpperCase() }}</span>
  <span
    v-else-if="brand.monochrome"
    aria-hidden="true"
    class="size-5 bg-current mask-contain mask-center mask-no-repeat"
    :style="{ maskImage: `url('provider-icons/${brand.icon}')` }"
  />
  <img
    v-else
    :src="`provider-icons/${brand.icon}`"
    alt=""
    aria-hidden="true"
    draggable="false"
    class="size-5 object-contain"
  />
</template>
