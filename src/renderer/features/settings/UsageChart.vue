<script setup lang="ts">
import { ChartContainer } from "@/components/ui/chart";
import { VisStackedBar, VisXYContainer } from "@unovis/vue";
import { computed } from "vue";
interface Day {
  day: string;
  value: number | null;
}
const props = defineProps<{ days: Day[]; active?: string }>();
const ceiling = computed(() => Math.max(0.000001, ...props.days.map((day) => day.value ?? 0)));
const x = (_: Day, index: number) => index;
const y = (day: Day) => day.value ?? 0;
const color = computed(() => {
  const active = props.active;
  return (day: Day) => (day.day === active ? "var(--color-selected)" : "var(--color-day)");
});
</script>
<template>
  <ChartContainer
    class="pointer-events-none absolute inset-0 aspect-auto"
    aria-hidden="true"
    :config="{
      day: { color: 'color-mix(in srgb, var(--accent) 32%, transparent)' },
      selected: { color: 'var(--accent)' },
    }"
  >
    <VisXYContainer
      :data="days"
      :x-domain="[-0.5, days.length - 0.5]"
      :y-domain="[0, ceiling]"
      :duration="0"
      :bleed="{ left: 0, right: 0, top: 0, bottom: 0 }"
    >
      <VisStackedBar
        :x="x"
        :y="y"
        :color="color"
        :bar-max-width="24"
        :rounded-corners="3"
        :bar-padding="0.15"
        :duration="0"
      />
    </VisXYContainer>
  </ChartContainer>
</template>
