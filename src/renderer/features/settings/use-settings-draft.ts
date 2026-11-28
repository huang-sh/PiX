import { computed, onBeforeUnmount, ref, shallowReactive, toRaw, watch, type Ref } from "vue";
import { useI18n } from "vue-i18n";
import { OPTIONAL_NODE_CARD_FIELDS } from "../../../shared/node-card";
import { SHORTCUTS } from "../../../shared/shortcuts";
import { normalizeTheme, THEME_IDS } from "../../../shared/theme";
import type { SettingsBundle } from "../../../shared/types";
import { historyEnabled } from "../../experimental/history";
import { applyDiff, settingsDiff } from "../../lib/settings-diff";
import { applyAppearance } from "../../theme";
import { useLayoutStore } from "../../stores/layout";
import { useNoticeStore } from "../../stores/notice";
import { useSettingsStore } from "../../stores/settings";
import { useSessionStore } from "../../stores/session";

export type Scope = "app" | "global" | "project";

function sectionKeyOf(scope: Scope): "app" | "piGlobal" | "piProject" {
  return scope === "app" ? "app" : scope === "global" ? "piGlobal" : "piProject";
}

export interface Row {
  path: string;
  label: string;
  scope: Scope;
  type?: "text" | "number" | "check" | "select" | "tags" | "tools";
  /** A presentation other than what `type` implies: a few fixed choices as
   *  segments, a bounded number as a slider, the theme choices as swatches. */
  control?: "segmented" | "slider" | "theme";
  options?: string[];
  fallback?: unknown;
  description?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  unit?: string;
  step?: number;
  group?: "interface" | "canvas" | "prompts" | "queue" | "connection" | "retry";
}

export interface SearchableSetting {
  category: string;
  path: string;
  label: string;
  description?: string;
}

// Mirrors withDefaultPowershellTool in the main process: Windows agents get
// the powershell tool appended to Pi's built-in default set, other platforms
// keep the four. The sandboxed renderer reads the platform from the browser
// API, same as isMac() in keyboard-shortcuts.ts.
export const defaultToolsFallback = /^Win/i.test(navigator.platform)
  ? ["read", "bash", "edit", "write", "powershell"]
  : ["read", "bash", "edit", "write"];

const SEARCHABLE_CATEGORIES = [
  "general",
  "appearance",
  "models",
  "sessions",
  "agent",
  "tools",
  "shell",
  "experimental",
] as const;

export function useSettingsDraft(outputStyleSkills?: Ref<string[]>) {
  const layout = useLayoutStore();
  const notice = useNoticeStore();
  const settings = useSettingsStore();
  const session = useSessionStore();
  const { locale, t, te } = useI18n();
  const draft = ref<SettingsBundle>();
  const saveStatus = ref<"idle" | "saving" | "saved">("idle");
  const highlightedSetting = ref<{ category: string; path: string }>();
  const highlightedPath = computed(() =>
    highlightedSetting.value?.category === layout.settingsCategory ? highlightedSetting.value?.path : undefined,
  );
  const pendingEdits = shallowReactive(new Map<string, () => void>());

  function flushPendingEdits() {
    for (const commit of pendingEdits.values()) commit();
  }
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;

  onBeforeUnmount(() => {
    if (savedTimer) clearTimeout(savedTimer);
    if (highlightTimer) clearTimeout(highlightTimer);
  });

  function markSaved() {
    saveStatus.value = "saved";
    if (savedTimer) clearTimeout(savedTimer);
    savedTimer = setTimeout(() => {
      if (saveStatus.value === "saved") saveStatus.value = "idle";
    }, 2000);
  }

  function highlightSetting(category: string, path: string) {
    layout.settingsCategory = category;
    highlightedSetting.value = { category, path };
    if (highlightTimer) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightedSetting.value = undefined;
    }, 1800);
  }
  // The pristine twin of the draft: saves diff the two, so a write carries
  // only the keys this page changed and never clobbers keys other writers
  // saved meanwhile (theme picker, update banner, the pi runtime's own
  // settings).
  let base: SettingsBundle | undefined;

  // Committed edits save themselves: setValue mutates the draft and queues
  // the scope; the flush loop writes each queued scope's diff. An edit made
  // while a write is in flight just re-queues — nothing is dropped the way a
  // disabled save button could skip one.
  const queued = new Set<Scope>();
  let flushing = false;
  // The scope section as it stood when the in-flight write's diff was
  // computed: edits made since are exactly diff(draft, this snapshot).
  let writing: { scope: Scope; section: Record<string, unknown> } | undefined;

  watch(
    () => settings.settings,
    (incoming) => {
      if (!incoming || !flushing || !draft.value || !base) {
        draft.value = incoming ? structuredClone(toRaw(incoming)) : undefined;
        base = incoming ? structuredClone(toRaw(incoming)) : undefined;
        return;
      }
      // A flush's own applySettings — or an external writer racing it — must
      // not discard edits still queued. Adopt the bundle, then overlay each
      // queued scope's edits since the in-flight write began (or since the
      // baseline, when no write is out for it): never the raw draft values a
      // normalizing write side may have dropped. Sync so the loop's next
      // diff already sees the advanced baseline.
      // toRaw keeps the overlaid values plain: the draft is read back as a
      // proxy, and a proxy array folded in here would fail the section clone
      // the next write takes.
      const snapshot = structuredClone(toRaw(incoming));
      for (const scope of queued) {
        const origin = writing?.scope === scope ? writing.section : sectionFor(scope, base)!;
        applyDiff(sectionFor(scope, snapshot)!, settingsDiff(sectionFor(scope, toRaw(draft.value))!, origin));
      }
      draft.value = snapshot;
      base = structuredClone(toRaw(incoming));
    },
    { immediate: true, flush: "sync" },
  );

  function rowsForCategory(category: string): Row[] {
    switch (category) {
      case "general":
        return [
          {
            path: "language",
            label: "settings.rows.language",
            scope: "app",
            type: "select",
            options: ["system", "zh-CN", "en"],
          },
          {
            path: "enterToSend",
            label: "settings.rows.enterToSend",
            scope: "app",
            type: "check",
            fallback: true,
            description: "settings.rows.enterToSendDesc",
          },
          {
            path: "openLinksInApp",
            label: "settings.rows.openLinksInApp",
            scope: "app",
            type: "check",
            fallback: true,
            description: "settings.rows.openLinksInAppDesc",
          },
          {
            path: "defaultProjectTrust",
            label: "settings.rows.defaultProjectTrust",
            scope: "global",
            type: "select",
            control: "segmented",
            options: ["ask", "always", "never"],
            fallback: "ask",
            description: "settings.rows.defaultProjectTrustDesc",
          },
          {
            path: "enableInstallTelemetry",
            label: "settings.rows.installTelemetry",
            scope: "global",
            type: "check",
            fallback: true,
            description: "settings.rows.installTelemetryDesc",
          },
          {
            path: "warnings.anthropicExtraUsage",
            label: "settings.rows.anthropicWarnings",
            scope: "global",
            type: "check",
            fallback: true,
          },
          {
            path: "confirmDestructiveActions",
            label: "settings.rows.confirmDestructive",
            scope: "app",
            type: "check",
            description: "settings.rows.confirmDestructiveDesc",
          },
          {
            path: "openLastSessionOnStartup",
            label: "settings.rows.openLastSession",
            scope: "app",
            type: "check",
            fallback: false,
            description: "settings.rows.openLastSessionDesc",
          },
          {
            path: "closeToTray",
            label: "settings.rows.closeToTray",
            scope: "app",
            type: "check",
            fallback: true,
            description: "settings.rows.closeToTrayDesc",
          },
          {
            path: "preventSleepDuringTasks",
            label: "settings.rows.preventSleepDuringTasks",
            scope: "app",
            type: "check",
            fallback: true,
            description: "settings.rows.preventSleepDuringTasksDesc",
          },
          {
            path: "keepScreenOnDuringTasks",
            label: "settings.rows.keepScreenOnDuringTasks",
            scope: "app",
            type: "check",
            fallback: false,
            description: "settings.rows.keepScreenOnDuringTasksDesc",
          },
        ];
      case "appearance":
        return [
          {
            path: "theme",
            label: "settings.rows.theme",
            scope: "app",
            group: "interface",
            type: "select",
            control: "theme",
            options: ["system", ...THEME_IDS],
          },
          {
            path: "density",
            label: "settings.rows.density",
            scope: "app",
            group: "interface",
            type: "select",
            control: "segmented",
            options: ["comfortable", "compact"],
          },
          {
            path: "canvasDotGrid",
            label: "settings.rows.canvasDotGrid",
            scope: "app",
            group: "canvas",
            type: "check",
            fallback: true,
            description: "settings.rows.canvasDotGridDesc",
          },
          {
            path: "canvasDotGridSpacing",
            label: "settings.rows.canvasDotGridSpacing",
            scope: "app",
            group: "canvas",
            type: "number",
            control: "slider",
            fallback: 24,
            min: 8,
            max: 96,
            unit: "px",
            description: "settings.rows.canvasDotGridSpacingDesc",
          },
          {
            path: "canvasDotGridDotSize",
            label: "settings.rows.canvasDotGridDotSize",
            scope: "app",
            group: "canvas",
            type: "number",
            control: "slider",
            fallback: 4,
            min: 1,
            max: 6,
            unit: "px",
            description: "settings.rows.canvasDotGridDotSizeDesc",
          },
        ];
      case "models":
        return [
          {
            path: "defaultThinkingLevel",
            label: "settings.rows.defaultThinkingLevel",
            scope: "global",
            type: "select",
            options: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
            fallback: "medium",
            description: "settings.rows.defaultThinkingLevelDesc",
          },
          {
            path: "enabledModels",
            label: "settings.rows.enabledModels",
            scope: "global",
            type: "tags",
            fallback: [],
            placeholder: "openai/*",
            description: "settings.rows.enabledModelsDesc",
          },
        ];
      case "sessions":
        return [
          {
            path: "conversationArchive.enabled",
            label: "settings.rows.conversationArchive",
            scope: "global",
            type: "check",
            fallback: true,
            description: "settings.rows.conversationArchiveDesc",
          },
          {
            path: "conversationArchive.model",
            label: "settings.rows.conversationArchiveModel",
            scope: "global",
            type: "select",
            options: [
              "session",
              ...session.models
                .filter((model) => !model.type || model.type === "chat")
                .map((model) => `${model.provider}/${model.id}`),
            ],
            fallback: "session",
            description: "settings.rows.conversationArchiveModelDesc",
          },
          {
            path: "sessionDir",
            label: "settings.rows.sessionDir",
            scope: "project",
            placeholder: "~/.pix/agent/sessions/…",
            description: "settings.rows.sessionDirDesc",
          },
          {
            path: "compaction.enabled",
            label: "settings.rows.autoCompaction",
            scope: "global",
            type: "check",
            fallback: true,
          },
          {
            path: "compaction.reserveTokens",
            label: "settings.rows.reserveTokens",
            scope: "global",
            type: "number",
            fallback: 16384,
            unit: "tokens",
            step: 1024,
          },
          {
            path: "compaction.keepRecentTokens",
            label: "settings.rows.keepRecentTokens",
            scope: "global",
            type: "number",
            fallback: 20000,
            unit: "tokens",
            step: 1024,
          },
          {
            path: "branchSummary.reserveTokens",
            label: "settings.rows.branchSummaryReserve",
            scope: "global",
            type: "number",
            fallback: 16384,
            unit: "tokens",
            step: 1024,
          },
          {
            path: "branchSummary.skipPrompt",
            label: "settings.rows.skipBranchSummary",
            scope: "global",
            type: "check",
            fallback: false,
          },
        ];
      case "experimental":
        return [
          {
            path: "experimentalHistory",
            label: "settings.rows.experimentalHistory",
            scope: "app",
            type: "check",
            fallback: false,
            description: "settings.rows.experimentalHistoryDesc",
          },
        ];
      case "agent":
        return [
          // Match the runtime's project-over-global resolution, including a
          // blank project value that explicitly selects the model's own style.
          {
            path: "outputStyle",
            label: "settings.rows.outputStyle",
            scope: draft.value?.piProject.outputStyle != null ? "project" : "global",
            group: "prompts",
            type: "select",
            options: ["", ...(outputStyleSkills?.value ?? [])],
            fallback: "",
            description: "settings.rows.outputStyleDesc",
          },
          {
            path: "steeringMode",
            label: "settings.rows.steeringDelivery",
            scope: "global",
            group: "queue",
            type: "select",
            control: "segmented",
            options: ["one-at-a-time", "all"],
            fallback: "one-at-a-time",
            description: "settings.rows.steeringDeliveryDesc",
          },
          {
            path: "followUpMode",
            label: "settings.rows.followUpDelivery",
            scope: "global",
            group: "queue",
            type: "select",
            control: "segmented",
            options: ["one-at-a-time", "all"],
            fallback: "one-at-a-time",
            description: "settings.rows.followUpDeliveryDesc",
          },
          {
            path: "transport",
            label: "settings.rows.transport",
            scope: "global",
            group: "connection",
            type: "select",
            options: ["auto", "sse", "websocket", "websocket-cached"],
            fallback: "auto",
          },
          {
            path: "httpIdleTimeoutMs",
            label: "settings.rows.httpIdleTimeout",
            scope: "global",
            group: "connection",
            type: "select",
            options: ["30000", "60000", "120000", "300000", "0"],
            fallback: 300000,
          },
          {
            path: "retry.enabled",
            label: "settings.rows.autoRetry",
            scope: "global",
            group: "retry",
            type: "check",
            fallback: true,
          },
          {
            path: "retry.maxRetries",
            label: "settings.rows.maxRetries",
            scope: "global",
            group: "retry",
            type: "number",
            fallback: 3,
          },
          {
            path: "retry.baseDelayMs",
            label: "settings.rows.retryBaseDelay",
            scope: "global",
            group: "retry",
            type: "number",
            fallback: 1000,
            unit: "ms",
            step: 100,
          },
          {
            path: "retry.maxDelayMs",
            label: "settings.rows.retryMaxDelay",
            scope: "global",
            group: "retry",
            type: "number",
            fallback: 60000,
            unit: "ms",
            step: 1000,
          },
          {
            path: "retry.providerRetryTimeoutMs",
            label: "settings.rows.providerRetryTimeout",
            scope: "global",
            group: "retry",
            type: "number",
            fallback: 120000,
            unit: "ms",
            step: 1000,
          },
          {
            path: "retry.providerMaxRetries",
            label: "settings.rows.providerMaxRetries",
            scope: "global",
            group: "retry",
            type: "number",
            fallback: 5,
          },
        ];
      case "tools":
        return [
          {
            path: "defaultTools",
            label: "settings.rows.defaultTools",
            scope: "project",
            type: "tools",
            fallback: defaultToolsFallback,
            description: "settings.rows.defaultToolsDesc",
          },
          {
            path: "codemode.mode",
            label: "settings.rows.codemodeMode",
            scope: "project",
            type: "select",
            control: "segmented",
            options: ["on", "only"],
            fallback: "on",
            description: "settings.rows.codemodeModeDesc",
          },
          {
            path: "images.autoResize",
            label: "settings.rows.resizeImages",
            scope: "global",
            type: "check",
            fallback: true,
          },
          {
            path: "images.blockImages",
            label: "settings.rows.blockImages",
            scope: "global",
            type: "check",
            fallback: false,
          },
          {
            path: "enableSkillCommands",
            label: "settings.rows.skillCommands",
            scope: "global",
            type: "check",
            fallback: true,
            description: "settings.rows.skillCommandsDesc",
          },
        ];
      case "shell":
        return [
          { path: "shellPath", label: "settings.rows.shellPath", scope: "global" },
          { path: "shellCommandPrefix", label: "settings.rows.commandPrefix", scope: "global" },
          {
            path: "externalEditor",
            label: "settings.rows.externalEditor",
            scope: "global",
            placeholder: "code --wait",
          },
          {
            path: "npmCommand",
            label: "settings.rows.packageCommand",
            scope: "global",
            type: "tags",
            fallback: [],
            placeholder: "pnpm",
            description: "settings.rows.packageCommandDesc",
          },
          { path: "httpProxy", label: "settings.rows.httpProxy", scope: "global" },
          {
            path: "websocketConnectTimeoutMs",
            label: "settings.rows.websocketTimeout",
            scope: "global",
            type: "number",
            fallback: 10000,
            unit: "ms",
            step: 1000,
          },
        ];
      default:
        return [];
    }
  }

  const rows = computed<Row[]>(() => rowsForCategory(layout.settingsCategory));

  const searchableRows = computed<SearchableSetting[]>(() => [
    ...SEARCHABLE_CATEGORIES.flatMap((category) =>
      rowsForCategory(category).map((row) => ({
        category,
        path: row.path,
        label: row.label,
        description: row.description,
      })),
    ),
    ...SHORTCUTS.filter(({ id }) => id !== "history" || historyEnabled.value).map(({ id }) => ({
      category: "shortcuts",
      path: `keyboardShortcuts.${id}`,
      label: `shortcuts.actions.${id}`,
      description: `shortcuts.descriptions.${id}`,
    })),
    { category: "usage", path: "usage.balanceQueries", label: "settings.usage.tabs.balances" },
    {
      category: "appearance",
      path: "nodeCardFields",
      label: "settings.appearanceGroups.nodeCard",
      description: "settings.nodeCard.description",
    },
    ...OPTIONAL_NODE_CARD_FIELDS.map((field) => ({
      category: "appearance",
      path: `nodeCardFields.${field}`,
      label: `graph.nodeInfo.${field}`,
    })),
    { category: "appearance", path: "nodeCardShowCommit", label: "settings.nodeCard.showCommit" },
    { category: "agent", path: "personas", label: "settings.personasTitle", description: "settings.personasHint" },
    {
      category: "agent",
      path: "systemPromptCustomization",
      label: "settings.promptTitle",
      description: "settings.promptHint",
    },
    {
      category: "pixie",
      path: "pixie.sprite",
      label: "settings.rows.pixieSprite",
      description: "settings.rows.pixieSpriteDesc",
    },
    {
      category: "pixie",
      path: "pixie.restoreLastConversation",
      label: "settings.rows.pixieRestore",
      description: "settings.rows.pixieRestoreDesc",
    },
    {
      category: "pixie",
      path: "pixie.defaultModel",
      label: "settings.rows.pixieDefaultModel",
      description: "settings.rows.pixieDefaultModelDesc",
    },
    {
      category: "pixie",
      path: "pixie.prompt",
      label: "settings.rows.pixieSystemPrompt",
      description: "settings.rows.pixieSystemPromptDesc",
    },
    {
      category: "remote",
      path: "deployModelCredentialsToRemote",
      label: "settings.remote.deploy",
      description: "settings.remote.deployDesc",
    },
  ]);

  function optionLabel(option: string) {
    if (option === "") return t("options.modelDefault");
    const key = `options.${option}`;
    return te(key) ? t(key) : option;
  }

  // A row without a description shows none: which file a value is kept in is
  // not something a person needs in order to set it.
  function rowHint(row: Row) {
    const hint = row.description ? t(row.description) : "";
    if (
      row.path === "preventSleepDuringTasks" &&
      /^Win/i.test(navigator.platform) &&
      !draft.value?.app.keepScreenOnDuringTasks
    )
      return `${hint} ${t("settings.rows.preventSleepDuringTasksWindowsLimit")}`.trim();
    return row.path === "outputStyle"
      ? `${t(`settings.rows.outputStyle${row.scope === "project" ? "Project" : "Global"}Scope`)} ${hint}`.trim()
      : hint;
  }

  function sectionFor(scope: Scope, bundle: SettingsBundle | undefined): Record<string, unknown> | undefined {
    if (!bundle) return undefined;
    return (scope === "app"
      ? bundle.app
      : scope === "global"
        ? bundle.piGlobal
        : bundle.piProject) as unknown as Record<string, unknown>;
  }

  function rootFor(row: Row): Record<string, unknown> | undefined {
    return sectionFor(row.scope, draft.value);
  }

  function value(row: Row): unknown {
    if (row.scope === "app" && row.path === "theme") return settings.settings?.app.theme;
    let current: unknown = rootFor(row);
    for (const key of row.path.split("."))
      current = current && typeof current === "object" ? (current as Record<string, unknown>)[key] : undefined;
    current ??= row.fallback ?? "";
    if (row.path === "outputStyle") return typeof current === "string" ? current.trim() : "";
    return current;
  }

  function commitValue(row: Row, next: unknown) {
    if (row.scope === "app" && row.path === "theme") {
      void settings.setTheme(normalizeTheme(next)).catch((error) => {
        notice.showNotice(error instanceof Error ? error.message : String(error), "error");
      });
      return;
    }
    if (row.type === "select" && typeof row.fallback === "number") next = Number(next);
    if (row.path === "outputStyle" && next === "" && row.scope === "global") next = undefined;
    // An empty tool list resets to the profile's built-in defaults.
    if (row.type === "tools" && Array.isArray(next) && !next.length) next = undefined;
    const parts = row.path.split(".");
    let current = rootFor(row);
    if (!current) return;
    parts.forEach((key, index) => {
      if (index === parts.length - 1) current![key] = next;
      else {
        if (!current![key] || typeof current![key] !== "object") current![key] = {};
        current = current![key] as Record<string, unknown>;
      }
    });
    if (
      row.scope === "app" &&
      ["density", "canvasDotGrid", "canvasDotGridSpacing", "canvasDotGridDotSize"].includes(row.path) &&
      draft.value
    )
      applyAppearance(draft.value.app);
    save(row.scope);
  }

  function save(scope: Scope) {
    if (!draft.value) return;
    queued.add(scope);
    if (flushing) return;
    flushing = true;
    saveStatus.value = "saving";
    void flush();
  }

  async function flush() {
    let anyError = false;
    let wroteAny = false;
    try {
      while (queued.size && draft.value && base) {
        let reload = false;
        for (const scope of [...queued]) {
          queued.delete(scope);
          // toRaw hands the diff plain values, so the patch crosses IPC
          // without proxy cloning.
          const patch = settingsDiff(sectionFor(scope, toRaw(draft.value))!, sectionFor(scope, base)!);
          if (!Object.keys(patch).length) continue;
          writing = { scope, section: structuredClone(toRaw(sectionFor(scope, draft.value)!)) };
          wroteAny = true;
          try {
            const saved = await settings.update(scope, patch);
            // The update mirrors the merged bundle app-wide; the watcher
            // above folds it into draft and base, keeping queued edits alive.
            locale.value =
              saved.app.language === "system" ? (navigator.language === "zh-CN" ? "zh-CN" : "en") : saved.app.language;
            reload ||= scope !== "app" && Object.keys(patch).some((key) => key !== "conversationArchive");
          } catch (error) {
            anyError = true;
            // The write failed: restore the scope to what is on disk, then
            // overlay the edits made since the write began — the scope is
            // still queued, so the next round writes them. toRaw as above:
            // the restored section is read back as a proxy.
            const key = sectionKeyOf(scope);
            const restored = structuredClone(sectionFor(scope, base)!) as Record<string, unknown>;
            applyDiff(restored, settingsDiff(sectionFor(scope, toRaw(draft.value))!, writing.section));
            (draft.value as unknown as Record<string, unknown>)[key] = restored;
            if (scope === "app") applyAppearance(draft.value.app);
            notice.showNotice(error instanceof Error ? error.message : String(error), "error");
          } finally {
            writing = undefined;
          }
        }
        if (reload) session.scheduleSettingsReload();
      }
    } finally {
      flushing = false;
      if (wroteAny && !anyError) markSaved();
      else if (saveStatus.value === "saving") saveStatus.value = "idle";
    }
  }

  return {
    draft,
    rows,
    searchableRows,
    saveStatus,
    highlightedPath,
    highlightedSetting,
    pendingEdits,
    flushPendingEdits,
    highlightSetting,
    optionLabel,
    rowHint,
    value,
    commitValue,
    save,
  };
}
