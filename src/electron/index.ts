import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  powerSaveBlocker,
  session,
  shell,
  Tray,
} from "electron";
import { dirname, join, resolve } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { registerDesktopCommand } from "../core/cli-command.js";
import { desktopClientId, DesktopHostController } from "./desktop.js";
import { imageThumbnail } from "./image-thumbnail.js";
import type { PromptImage } from "../shared/types.js";
import { debugLog, logFile } from "../core/debug-log.js";
import { UpdateChecker } from "../core/update-check.js";
import { applyLinuxImeWorkaround } from "./linux-ime.js";
import { createKeepAwake } from "./power-save.js";
import { isMacInstallSource, offerMacInstall } from "./mac-install.js";
import { handleDesktopClose, quitWithHost } from "./host-quit.js";
import { localHostInstallInProgress } from "../host/client.js";
import { readAppSettings, readPiGlobalSettings } from "../core/settings.js";
import { GraphLayoutStore } from "../core/graph/graph-layout-store.js";
import type { HostConnectionState } from "../shared/host-protocol.js";
import { installHttpProxy } from "../core/http-proxy.js";
import type { DesktopRoute } from "../shared/types.js";
import { normalizeTheme, resolveTheme, themeColors, themeSchemes, type ThemePreference } from "../shared/theme.js";
import { validateRouteInput } from "../shared/contracts.js";

applyLinuxImeWorkaround({
  platform: process.platform,
  env: process.env,
  hasSwitch: (name) => app.commandLine.hasSwitch(name),
  getSwitchValue: (name) => app.commandLine.getSwitchValue(name),
  appendSwitch: (name, value) => app.commandLine.appendSwitch(name, value),
});

const dir = dirname(fileURLToPath(import.meta.url));
let win: any, controller: DesktopHostController;
let closeHttpProxy: (() => Promise<void>) | undefined;
let tray: Tray | undefined;
let isQuitting = false;
let quitPromptAbort: AbortController | undefined;
// Set by a termination signal: the exit it starts must not wait on a dialog.
let terminating = false;
const setKeepAwake = createKeepAwake(powerSaveBlocker, () => isQuitting);
// Set once the startup chain reaches its end; anything earlier leaves no usable window.
let started = false;
// Holds Pixie's delayed prewarm so a quit in flight can cancel it.
let prewarmTimer: ReturnType<typeof setTimeout> | undefined;
let currentTheme: ThemePreference = "light";
const zhUi = () => {
  const lang = readAppSettings().language;
  return lang === "zh-CN" || (lang === "system" && app.getLocale().startsWith("zh"));
};
/**
 * A failure that leaves the app without a usable window: record the cause for
 * support, then show it, because the user would otherwise see nothing at all.
 */
function reportFailure(kind: "startup" | "window", context: string, error: unknown) {
  debugLog(context, error);
  // The window a termination signal just tore down did not fail to open, and a
  // dialog shown while the app exits would never close.
  if (terminating) return;
  // A startup failure can predate the settings service, so the wording must not
  // depend on reading it; the OS locale answers instead.
  let zh: boolean;
  try {
    zh = zhUi();
  } catch {
    zh = app.getLocale().startsWith("zh");
  }
  const head =
    kind === "startup"
      ? zh
        ? "PiX 启动失败"
        : "PiX failed to start"
      : zh
        ? "PiX 无法打开窗口"
        : "PiX could not open its window";
  const detail = error instanceof Error ? error.message : String(error);
  dialog.showErrorBox("PiX", `${head}: ${detail}\n\n${zh ? "日志" : "Log"}: ${logFile()}`);
}
// The tray icon only exists while it can be needed: it appears on the first
// close-to-tray hide and lives until quit (restore-from-tray keeps it, the
// way tray-native apps behave).
function ensureTray() {
  if (tray) return;
  const zh = zhUi();
  const icon = nativeImage
    .createFromPath(join(app.getAppPath(), "resources/icon.png"))
    .resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip("PiX");
  const restore = () => {
    // macOS keeps the app alive after its last window closes, so the tray has
    // to bring a window back rather than re-show one that no longer exists.
    if (!win) void create().catch((e) => reportFailure("window", "index: create from tray", e));
    else {
      win.show();
      win.focus();
    }
  };
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: zh ? "显示 PiX" : "Show PiX", click: restore },
      { type: "separator" },
      { label: zh ? "退出 PiX" : "Quit PiX", click: () => void app.quit() },
    ]),
  );
  tray.on("click", restore);
  if (process.platform === "win32")
    tray.displayBalloon({
      title: "PiX",
      content: zh ? "PiX 已最小化到系统托盘，仍在后台运行。" : "PiX keeps running in the system tray.",
    });
}
async function openExternal(url: string) {
  const target = new URL(url);
  if (!["https:", "http:", "mailto:"].includes(target.protocol))
    throw new Error(`External protocol is not allowed: ${target.protocol}`);
  await shell.openExternal(target.href);
}
function windowColors(themeOverride?: ThemePreference) {
  currentTheme = normalizeTheme(themeOverride ?? readAppSettings().theme);
  // Keep Chromium's nativeTheme aligned with the app theme's color scheme so
  // Windows titleBarOverlay minimize/maximize buttons paint a contrasting hover
  // highlight even when the app theme opposes the OS dark/light mode.
  const source = currentTheme === "system" ? "system" : themeSchemes[currentTheme];
  if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
  return themeColors[resolveTheme(currentTheme, nativeTheme.shouldUseDarkColors)];
}
function syncWindowTheme(themeOverride?: ThemePreference) {
  // The renderer's optimistic sync passes the applied theme: the overlay then
  // flips with the page's CSS instead of waiting for the settings write to
  // land on disk and come back.
  const colors = windowColors(themeOverride);
  if (!win || win.isDestroyed()) return;
  // Flip the overlay first: it is the slowest layer to settle against the
  // page's own theme paint. Restyling an unchanged window background
  // recomposites the window and can flash; only pay that on a real change.
  if (process.platform !== "darwin") win.setTitleBarOverlay({ color: colors.background, symbolColor: colors.text });
  if (
    typeof win.getBackgroundColor() !== "string" ||
    win.getBackgroundColor().toLowerCase() !== colors.surface.toLowerCase()
  )
    win.setBackgroundColor(colors.surface);
}
async function create() {
  const darwin = process.platform === "darwin";
  const colors = windowColors();
  Menu.setApplicationMenu(
    // macOS dispatches editing shortcuts (Cmd+C/V/X/A) through the
    // application menu, so a null menu would disable them entirely.
    darwin
      ? Menu.buildFromTemplate([
          { label: app.name, submenu: [{ role: "about" }, { role: "quit" }] },
          { role: "editMenu" },
        ])
      : null,
  );
  // This window owns every listener below and the module-level `win` only
  // names the current one, so a late event from it cannot clear a replacement.
  const created = new BrowserWindow({
    icon: join(app.getAppPath(), "resources/icon.png"),
    width: 1600,
    height: 940,
    minWidth: 1080,
    minHeight: 700,
    title: "PiX",
    backgroundColor: colors.surface,
    show: false,
    frame: darwin,
    titleBarStyle: "hidden",
    // Expose native control bounds through env(titlebar-area-*) on every
    // platform, including when macOS hides its traffic lights in fullscreen.
    titleBarOverlay: {
      // Theme background, but 1px shorter than the 40px titlebar: the bottom
      // strip is web territory, so the divider stays visible under the caption
      // buttons. (A transparent overlay is not honored by the WCO compositor.)
      color: colors.background,
      symbolColor: colors.text,
      height: 39,
    },
    ...(darwin ? { trafficLightPosition: { x: 4, y: 14 } } : {}),
    webPreferences: {
      preload: join(dir, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      // Occluded/hidden windows must keep rendering: boot-time layout restore
      // (splitters, graph centering) depends on rAF and ResizeObserver, which
      // background throttling otherwise freezes with no recovery path.
      backgroundThrottling: false,
    },
  });
  win = created;
  // ready-to-show is the no-flash moment, but an Electron upgrade once
  // stopped it from firing on Windows and the app stayed invisible; showing
  // after load finishes is the floor below which the window must not sink.
  let shown = false;
  const showOnce = () => {
    if (shown || win !== created) return;
    shown = true;
    created.show();
  };
  created.once("ready-to-show", showOnce);
  created.webContents.once("did-finish-load", () => setTimeout(showOnce, 200));
  created.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    void openExternal(url).catch(() => {});
    return { action: "deny" };
  });
  // Belt-and-braces alongside the window-open denial: no link, drop, or
  // script may ever navigate the app window itself. The renderer intercepts
  // known link kinds; anything that still reaches a navigation attempt goes
  // through the same protocol-allowlisted external open (and is dropped for
  // non-web protocols such as file:).
  created.webContents.on("will-navigate", (event, url) => {
    // A navigation to the page's own URL is the app reloading itself (vite
    // HMR full-reload in dev); it must proceed in-place, not be handed to
    // the OS browser as if it were an external link.
    if (url === created.webContents.getURL()) return;
    event.preventDefault();
    void openExternal(url).catch(() => {});
  });
  created.webContents.on("render-process-gone", (_event, details) => {
    debugLog(
      `renderer: process gone (reason=${details.reason}, exitCode=${details.exitCode})`,
      new Error(details.reason),
    );
  });
  created.webContents.on("will-attach-webview", (_e, p) => {
    delete p.preload;
    p.nodeIntegration = false;
    p.contextIsolation = true;
    p.sandbox = true;
  });
  // Windows/Linux close either hides to tray or enters the full Quit flow.
  // Preserve the window if task confirmation is cancelled. macOS keeps its
  // native close-window behavior until the user explicitly quits the app.
  created.on("close", (e: { preventDefault(): void }) => {
    handleDesktopClose(e, {
      platform: process.platform,
      quitting: isQuitting,
      installing: localHostInstallInProgress(),
      closeToTray: readAppSettings().closeToTray !== false,
      hide() {
        created.hide();
        ensureTray();
      },
      quit() {
        app.quit();
      },
    });
  });
  // Release the reference the moment the window is destroyed: every later
  // broadcast and theme sync then no-ops instead of throwing into the agent
  // event stream (macOS keeps the app alive after its last window closes).
  created.on("closed", () => {
    if (win === created) win = undefined;
  });
  if (process.env.ELECTRON_RENDERER_URL) await created.loadURL(process.env.ELECTRON_RENDERER_URL);
  else await created.loadFile(join(dir, "../renderer/index.html"));
}
app
  .whenReady()
  .then(async () => {
    // Electron turns SIGTERM into a Quit request that can wait on the host's
    // confirmation, and installs its handler after the main script has run. Take
    // the signal over here so it ends only this desktop and spares the host;
    // registered any earlier, this listener would be overridden.
    if (process.platform !== "win32")
      process.on("SIGTERM", () => {
        if (localHostInstallInProgress()) app.quit();
        else {
          terminating = true;
          app.exit(143);
        }
      });
    if (isMacInstallSource(process.platform, app.isPackaged, app.getPath("exe"))) {
      const language = readAppSettings().language;
      await offerMacInstall({
        zh: language === "zh-CN" || (language === "system" && app.getLocale().startsWith("zh")),
        show: (options) => dialog.showMessageBox(options),
        // A running destination must never focus the old version and quit this installer.
        move: () => app.moveToApplicationsFolder({ conflictHandler: (conflict) => conflict === "exists" }),
      });
      app.quit();
      return;
    }
    if (app.isPackaged) {
      try {
        registerDesktopCommand(join(process.resourcesPath, "cli", process.platform === "win32" ? "pix.cmd" : "pix"));
      } catch (error) {
        debugLog("index: terminal command registration", error);
      }
    }
    // No implicit project: without an explicit PIX_PROJECT override the app
    // starts project-less and the welcome screen asks for one.
    const initial = process.env.PIX_PROJECT ? resolve(process.env.PIX_PROJECT) : null;
    const clientId = desktopClientId(app.getPath("userData"), app.getAppPath(), app.isPackaged);
    const legacyClientId = app.isPackaged
      ? undefined
      : desktopClientId(app.getPath("userData"), app.getAppPath(), true);
    controller = DesktopHostController.create(
      initial,
      {
        async pickProject() {
          const r = await dialog.showOpenDialog(win, {
            properties: ["openDirectory"],
          });
          return r.canceled ? undefined : r.filePaths[0];
        },
        async pickSession() {
          const r = await dialog.showOpenDialog(win, {
            properties: ["openFile"],
            filters: [{ name: "Pi session", extensions: ["jsonl"] }],
          });
          return r.canceled ? undefined : r.filePaths[0];
        },
        async confirm(message, detail) {
          const result = await dialog.showMessageBox(win, {
            type: "warning",
            message,
            detail,
            buttons: ["Cancel", "Continue"],
            defaultId: 0,
            cancelId: 0,
          });
          return result.response === 1;
        },
        async resolveProxy(url) {
          return session.defaultSession.resolveProxy(url);
        },
        setKeepAwake,
        async openExternal(url) {
          await openExternal(url);
        },
        async openPath(path) {
          if (!existsSync(path)) throw new Error(`Path was not found or is inaccessible: ${path}`);
          // openPath resolves to the OS handler for the file type — associated
          // app for files, Explorer/Finder for folders — and reports failures as
          // a string rather than rejecting.
          const failure = await shell.openPath(path);
          if (failure) throw new Error(failure);
        },
        async openWith(path) {
          if (!existsSync(path)) throw new Error("Path was not found or is inaccessible");
          if (process.platform === "win32") {
            // OpenAs_RunDLL opens the system "Open with" dialog, which lists every
            // application registered for this file type, offers browsing for one
            // and can reset the default handler. Detached: the dialog outlives any
            // single window and never blocks the app.
            const rundll32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe");
            const child = spawn(rundll32, ["shell32.dll,OpenAs_RunDLL", path], { detached: true, stdio: "ignore" });
            child.unref();
            await new Promise<void>((done, fail) => {
              child.once("error", fail);
              child.once("spawn", () => done());
            });
            return;
          }
          if (process.platform !== "darwin")
            throw new Error("The open-with chooser is only available on Windows and macOS");
          // "choose application" opens the native, searchable application list;
          // cancelling the dialog is a user no-op, not a failure.
          const script = 'set picked to choose application with prompt "Open With" as alias\nPOSIX path of picked';
          await new Promise<void>((done, fail) => {
            execFile("osascript", ["-e", script], (error, stdout) => {
              if (!error) {
                const appPath = String(stdout).trim();
                if (appPath) spawn("open", ["-a", appPath, path], { detached: true, stdio: "ignore" }).unref();
                done();
              } else if (/User canceled/i.test(error.message)) done();
              else fail(error);
            });
          });
        },
        async openWithApps(path) {
          if (process.platform !== "linux") return [];
          const mime = await new Promise<string | undefined>((done) => {
            execFile("file", ["--brief", "--mime-type", path], (error, stdout) =>
              done(error || !stdout ? undefined : stdout.trim()),
            );
          });
          if (!mime) return [];
          const apps = new Map<string, { id: string; name: string }>();
          // User applications take precedence over system ones with the same id.
          for (const dir of [join(homedir(), ".local/share/applications"), "/usr/share/applications"]) {
            let names: string[];
            try {
              names = readdirSync(dir);
            } catch {
              continue;
            }
            for (const name of names) {
              if (!name.endsWith(".desktop")) continue;
              const id = name.slice(0, -".desktop".length);
              if (apps.has(id)) continue;
              let entry: string;
              try {
                entry = readFileSync(join(dir, name), "utf8");
              } catch {
                continue;
              }
              // Only keys of the [Desktop Entry] group count; later groups use
              // their own headers.
              const section = entry.slice(0, entry.indexOf("\n[", entry.indexOf("[") + 1) + 1 || undefined);
              if (!/^Name\s*=.*$/m.test(section) || /^(NoDisplay|Hidden)\s*=\s*true\b/m.test(section)) continue;
              const mimes = section.match(/^MimeType\s*=\s*(.+)$/m)?.[1]?.split(";") ?? [];
              if (!mimes.includes(mime)) continue;
              apps.set(id, { id, name: section.match(/^Name\s*=\s*(.+)$/m)![1]!.trim() });
            }
          }
          return [...apps.values()].sort((a, b) => a.name.localeCompare(b.name));
        },
        async openWithApp(path, appId) {
          if (process.platform !== "linux") throw new Error("Choosing an application applies to Linux desktop entries");
          if (!/^[\w.-]+$/.test(appId)) throw new Error("Invalid application id");
          const child = spawn("gtk-launch", [appId, path], { detached: true, stdio: "ignore" });
          child.unref();
          await new Promise<void>((done, fail) => {
            child.once("error", fail);
            child.once("spawn", () => done());
          });
        },
        showItemInFolder(path) {
          if (!existsSync(path)) throw new Error("Path was not found or is inaccessible");
          shell.showItemInFolder(path);
        },
        quit() {
          app.quit();
        },
      },
      clientId,
      legacyClientId,
    );
    controller.onEvent((e) => {
      if (e.type === "host.shutdown") {
        quitPromptAbort?.abort();
        return;
      }
      // The host's deltas cross IPC untouched; the renderer applies them.
      win?.webContents.send("pix:event", e);
    });
    closeHttpProxy = installHttpProxy(
      () => readPiGlobalSettings().httpProxy,
      (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
    );
    // Release awareness runs only in the desktop main process — a remote host
    // serves sessions but must not announce desktop updates itself.
    new UpdateChecker({
      version: () => app.getVersion(),
      skipped: () => readAppSettings().updateSkippedVersion,
      emit: (event) => controller.emit(event),
    }).start();
    nativeTheme.on("updated", () => {
      if (currentTheme === "system") syncWindowTheme("system");
    });
    // Preload needs the current preference before the first paint, including on reload.
    // This one synchronous handshake reads memory only; all persistence stays async over IPC.
    ipcMain.on("pix:initial-theme", (event) => {
      event.returnValue = currentTheme;
    });
    const graphLayouts = new GraphLayoutStore();
    ipcMain.on("pix:flush-graph-layout", (_e: unknown, input: unknown) => {
      try {
        const valid = validateRouteInput("graphLayout.save", input);
        graphLayouts.save(valid.projectId, valid.sessionPath, valid.layout);
      } catch (error) {
        debugLog("index: flush graph layout", error);
      }
    });
    ipcMain.handle("pix:invoke", async (_e: unknown, route: DesktopRoute, input: unknown) => {
      let result: unknown;
      try {
        if (route === "theme.syncOverlay") {
          // Renderer-driven: the overlay must flip right after the page paints
          // the new theme (see theme.ts), not a settings round trip earlier.
          syncWindowTheme(validateRouteInput("theme.syncOverlay", input).theme);
          return { ok: true as const, result: null };
        }
        // Keep all desktop graph-layout reads/writes in the Electron main process
        // alongside pix:flush-graph-layout so unload flushes can never race with
        // an older WebSocket save in the background host.
        if (route === "graphLayout.get") {
          const valid = validateRouteInput("graphLayout.get", input);
          return { ok: true as const, result: graphLayouts.get(valid.projectId, valid.sessionPath) };
        }
        if (route === "graphLayout.save") {
          const valid = validateRouteInput("graphLayout.save", input);
          graphLayouts.save(valid.projectId, valid.sessionPath, valid.layout);
          return { ok: true as const, result: { ok: true } };
        }
        if (route === "graphLayout.delete") {
          const valid = validateRouteInput("graphLayout.delete", input);
          graphLayouts.delete(valid.projectId, valid.sessionPath);
          return { ok: true as const, result: { ok: true } };
        }
        result = await controller.invoke(route, input);
        if (route === "session.image" && (input as { thumbnail?: unknown })?.thumbnail === true)
          result = imageThumbnail(result as PromptImage);
      } catch (error) {
        // Answering with the failure keeps Electron from re-wrapping the
        // message as "Error invoking remote method 'pix:invoke': ...". The
        // renderer turns this back into an Error; log it here for parity with
        // the rejection Electron used to report.
        console.error(`[pix:invoke] ${route}:`, error instanceof Error ? error.message : error);
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : String(error),
        };
      }
      // Theme sync is renderer-driven through theme.syncOverlay: flipping the
      // overlay on settings writes raced the page's own theme paint.
      return { ok: true as const, result };
    });
    ipcMain.handle("pix:copy", (_e: unknown, text: string) => clipboard.writeText(text));
    await create();
    started = true;
    // Pixie's cold start (SDK import, subprocess spawn, session restore) runs
    // here, off the first-paint path, so the user's first message never pays
    // for it.
    prewarmTimer = setTimeout(() => controller.prewarmPixie(), 3_000);
  })
  .catch((e) => {
    // A half-built window would leave the user staring at a blank page, so a
    // startup that never completed exits once the error box is dismissed. The
    // finally keeps that promise even when the box itself cannot be shown.
    try {
      reportFailure("startup", "index: startup", e);
    } finally {
      if (!started) app.quit();
    }
  });
let clientDetached = false;
let detachingClient = false;
app.on("before-quit", (event) => {
  // Cancel delayed startup before disconnecting from the execution host.
  clearTimeout(prewarmTimer);
  if (controller && localHostInstallInProgress()) controller.prepareForInstallQuit();
  if (!clientDetached && controller) {
    event.preventDefault();
    if (!detachingClient) {
      detachingClient = true;
      void (async () => {
        if (started && !controller.hostShutdownRequested) {
          quitPromptAbort = new AbortController();
          const accepted = await quitWithHost({
            zh: zhUi(),
            status: () => controller.invoke("app.hostStatus") as Promise<HostConnectionState>,
            disconnect: async () => {
              isQuitting = true;
              await controller.disconnectForQuit();
            },
            resume: async () => {
              isQuitting = false;
              await controller.resumeAfterCancelledQuit();
            },
            show: (options) => dialog.showMessageBox({ ...options, signal: quitPromptAbort?.signal }),
            alreadyStopping: () => controller.hostShutdownRequested,
          });
          quitPromptAbort = undefined;
          if (!accepted && !controller.hostShutdownRequested) {
            isQuitting = false;
            detachingClient = false;
            return;
          }
        }
        isQuitting = true;
        await controller.detach().catch((error) => debugLog("index: detach on quit", error));
        try {
          await closeHttpProxy?.();
        } catch (error) {
          debugLog("index: close proxy on quit", error);
        }
        clientDetached = true;
        app.quit();
      })().catch((error) => {
        isQuitting = false;
        detachingClient = false;
        debugLog("index: quit", error);
        dialog.showErrorBox("PiX", String(error));
      });
    }
    return;
  }
  isQuitting = true;
  tray?.destroy();
  tray = undefined;
  controller?.dispose();
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
  // Skip until the startup chain finished: it creates the window itself, and a
  // dock-click activate racing it would run before the controller exists. A
  // failed startup quits the app, so there is nothing else to wait for.
  if (!started) return;
  if (BrowserWindow.getAllWindows().length === 0)
    void create().catch((e) => reportFailure("window", "index: create from activate", e));
});
