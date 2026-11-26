import { computed } from "vue";
import { useSettingsStore } from "../../stores/settings";

/**
 * Runtime switch for the experimental operation-history module. Reads the
 * persisted setting so a save in the settings page applies immediately.
 */
export const historyEnabled = computed(
  () => useSettingsStore().settings?.app.experimentalHistory === true,
);
