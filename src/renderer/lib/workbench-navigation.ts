import { inject, type InjectionKey } from "vue";

// App owns the unsaved-settings confirmation for navigation back to the
// workbench. A cancelled exit must leave the requested surface unchanged.
export const revealWorkbenchKey: InjectionKey<() => Promise<boolean>> = Symbol.for("pix.reveal-workbench");
export function useRevealWorkbench() {
  return inject(revealWorkbenchKey, async () => true);
}
