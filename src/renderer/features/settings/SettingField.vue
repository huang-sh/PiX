<script setup lang="ts">
import { useId } from "vue";
import { Field, FieldLabel, FieldContent, FieldDescription } from "@/components/ui/field";
const id = useId();
</script>
<template>
  <Field class="setting-row" orientation="horizontal">
    <FieldContent class="min-w-0 wrap-anywhere">
      <FieldLabel :for="id"><slot name="label" /></FieldLabel>
      <FieldDescription v-if="$slots.description" :id="id + '-hint'"><slot name="description" /></FieldDescription>
    </FieldContent>
    <slot :control="{ id, 'aria-describedby': $slots.description ? id + '-hint' : undefined }" />
  </Field>
</template>
