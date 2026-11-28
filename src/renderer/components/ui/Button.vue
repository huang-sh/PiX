<script setup lang="ts">
import { Primitive, type PrimitiveProps } from "reka-ui";

interface Props extends PrimitiveProps {
  variant?: "default" | "ghost" | "outline" | "danger";
  size?: "default" | "sm" | "icon";
}
const props = withDefaults(defineProps<Props>(), { as: "button" });
</script>

<template>
  <!-- A host's own class falls through and merges with these. -->
  <Primitive
    :as="props.as"
    :as-child="props.asChild"
    :class="[
      'button',
      props.variant && props.variant !== 'default' && `button-${props.variant}`,
      props.size && props.size !== 'default' && `button-${props.size}`,
    ].filter(Boolean).join(' ')"
  >
    <slot />
  </Primitive>
</template>

<style scoped>
/* Sizes follow the root font size, as the rest of the interface does. The
   component layer keeps every rule below the app's unlayered styles, so a
   host restyles its button with a plain class, context rule or :deep(). */
@layer components {
  .button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    height: 2.25rem;
    padding-inline: 0.75rem;
    border-radius: var(--radius-sm);
    background-color: var(--accent);
    color: var(--accent-foreground);
    font-size: 0.875rem;
    font-weight: 500;
    line-height: calc(1.25 / 0.875);
    outline-style: none;
    transition-property: color, background-color, border-color, outline-color, text-decoration-color, fill, stroke;
    transition-duration: 0.15s;
    transition-timing-function: cubic-bezier(0.4, 0, 0.2, 1);
  }
  .button:focus-visible { box-shadow: 0 0 0 2px var(--ring); }
  .button:disabled { pointer-events: none; opacity: 0.45; }
  .button-ghost { background-color: transparent; color: var(--muted); }
  /* The outline button keeps the text colour of its surroundings. */
  .button-outline { border: 1px solid var(--border); background-color: var(--surface); color: inherit; }
  .button-danger { background-color: var(--danger); color: var(--danger-foreground); }
  @media (hover: hover) {
    .button:hover { background-color: var(--accent-strong); }
    .button-ghost:hover { background-color: var(--muted-surface); color: var(--text); }
    .button-outline:hover { background-color: var(--muted-surface); }
  }
  .button-sm { height: 2rem; padding-inline: 0.625rem; font-size: 0.75rem; line-height: calc(1 / 0.75); }
  .button-icon { width: 2rem; height: 2rem; padding: 0; }
}
</style>
