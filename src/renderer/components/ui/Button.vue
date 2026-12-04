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
    :class="
      [
        'button',
        props.variant && props.variant !== 'default' && `button-${props.variant}`,
        props.size && props.size !== 'default' && `button-${props.size}`,
      ]
        .filter(Boolean)
        .join(' ')
    "
  >
    <slot />
  </Primitive>
</template>

<style scoped>
/* Height, type size and radius are the tokens every other control uses, so a
   button lines up with the field beside it by default. Focus comes from the
   shared outline in base.css. The component layer keeps every rule below the
   app's unlayered styles, so a host restyles its button with a plain class,
   context rule or :deep(). */
@layer components {
  .button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: var(--control-height);
    padding-inline: 12px;
    border-radius: var(--radius-md);
    background-color: var(--accent);
    color: var(--accent-foreground);
    font-size: var(--font-size-small);
    font-weight: 500;
    line-height: 1.4;
    transition:
      color 140ms ease,
      background-color 140ms ease,
      border-color 140ms ease;
  }
  .button:disabled {
    pointer-events: none;
    opacity: 0.45;
  }
  .button-ghost {
    background-color: transparent;
    color: var(--muted);
  }
  /* The outline button keeps the text colour of its surroundings. */
  .button-outline {
    border: 1px solid var(--border);
    background-color: var(--surface);
    color: inherit;
  }
  .button-danger {
    background-color: var(--danger);
    color: var(--danger-foreground);
  }
  @media (hover: hover) {
    .button:hover {
      background-color: var(--accent-strong);
    }
    .button-ghost:hover {
      background-color: var(--muted-surface);
      color: var(--text);
    }
    .button-outline:hover {
      background-color: var(--muted-surface);
    }
  }
  .button-sm {
    height: var(--control-height-sm);
    padding-inline: 10px;
    font-size: var(--font-size-caption);
  }
  .button-icon {
    width: var(--control-height-sm);
    height: var(--control-height-sm);
    padding: 0;
  }
}
</style>
