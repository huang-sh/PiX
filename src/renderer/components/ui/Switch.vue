<script setup lang="ts">
const checked = defineModel<boolean>({ required: true });
</script>

<template>
  <input v-model="checked" class="ui-switch" type="checkbox" role="switch" :aria-checked="checked" />
</template>
