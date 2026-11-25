/** The SDK's settings surface the settings service writes through. */
interface PiSettingsSdk {
  FileSettingsStorage: new (cwd: string, agentDir: string) => {
    withLock: (
      scope: "global" | "project",
      fn: (current: string | undefined) => string | undefined,
    ) => void;
  };
  SettingsManager: {
    create: (cwd: string, agentDir: string) => {
      drainErrors: () => Array<{
        scope: "global" | "project";
        path?: string;
        error: Error;
      }>;
    };
  };
}
/**
 * Load settings storage only for writes. FileSettingsStorage is not
 * re-exported by the SDK's package entry.
 */
export async function piSettingsSdk(): Promise<PiSettingsSdk> {
  const moduleUrl = new URL("./core/settings-manager.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  return import(moduleUrl.href);
}
