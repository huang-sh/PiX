import { shallowReactive, type ObjectDirective } from "vue";

// Observe only mounted controls, including dynamically pinned chat columns.
export const spriteObstacles = shallowReactive(new Set<HTMLElement>());
export const vSpriteObstacle: ObjectDirective<HTMLElement> = {
  mounted(el) {
    spriteObstacles.add(el);
  },
  unmounted(el) {
    spriteObstacles.delete(el);
  },
};
