// The terminal side of Pixie: one-shot prompts, a slim conversational TUI and
// the delegation list. All state lives in the host's single Pixie runtime, so
// terminal and desktop share one conversation and one task journal.
import { resolve } from "node:path";
import {
  Container,
  Editor,
  Loader,
  ProcessTerminal,
  Spacer,
  Text,
  TuiMainScreen,
  setKeybindings,
  KeybindingsManager,
  TUI_KEYBINDINGS,
  matchesKey,
} from "@earendil-works/pi-tui";
import type { HostClient } from "../host/client.js";
import type { PixieTaskRow, SessionSnapshot, SessionSummary } from "../shared/types.js";
import { Conversation, getMarkdownTheme, getSelectListTheme, initTheme, UserMessageComponent } from "./tui.js";

export interface PixieOptions {
  json?: boolean;
  liveCanvas?: boolean;
  cwd?: string;
}

interface PixieEvent {
  type?: string;
  payload?: unknown;
}

/** Pixie snapshots and agent turns arrive re-tagged as desktop "pixie" events. */
export function pixieEvents(client: HostClient, handle: (event: PixieEvent) => void) {
  return client.onEvent((wire) => {
    if (wire.type === "pixie") handle(wire.payload as PixieEvent);
  });
}

const canvasMode = (options: PixieOptions) => (options.liveCanvas ? "live" : "headless");

export async function pixieTasks(client: HostClient, json?: boolean) {
  const { tasks } = await client.invoke<{ tasks: PixieTaskRow[] }>("pixie.tasks");
  if (json) {
    process.stdout.write(JSON.stringify(tasks) + "\n");
    return tasks;
  }
  if (!tasks.length) {
    process.stdout.write("No delegations.\n");
    return tasks;
  }
  const rows = tasks.map((task) => ({
    nodeId: task.nodeId ?? "—",
    canvasId: task.canvasId,
    state:
      task.state === "running"
        ? "●"
        : task.state === "settled"
          ? "○"
          : task.state === "cancelled"
            ? "✕"
            : task.state === "uncertain"
              ? "?"
              : "!",
    followUp: task.notification === "pending" ? "follow-up pending" : "",
    purpose: task.purpose.replace(/\s+/g, " "),
  }));
  const idWidth = Math.max(6, ...rows.map((row) => row.nodeId.length));
  process.stdout.write(
    `${"NODE".padEnd(idWidth)}  ST  PURPOSE                                                            FOLLOW-UP\n`,
  );
  for (const row of rows)
    process.stdout.write(
      `${row.nodeId.padEnd(idWidth)}  ${row.state}  ${row.purpose.padEnd(68).slice(0, 68)}${row.followUp ? `  ${row.followUp}` : ""}${row.canvasId ? `  canvasId=${row.canvasId}` : ""}\n`,
    );
  process.stdout.write(
    `(${tasks.length} delegation${tasks.length === 1 ? "" : "s"}; pix tree shows the session tree)\n`,
  );
  return tasks;
}

/** The shortest id prefix that names exactly one conversation in the list —
 * pi's UUIDv7 ids share their leading timestamp digits, so a fixed 8-char
 * prefix is ambiguous for conversations created close together. */
function sessionPrefixes(sessions: SessionSummary[]): string[] {
  return sessions.map((session) => {
    for (let length = 8; length < session.id.length; length++) {
      const prefix = session.id.slice(0, length);
      if (sessions.filter((other) => other.id.startsWith(prefix)).length === 1) return prefix;
    }
    return session.id;
  });
}

/** Lists Pixie's saved conversations, newest first, marking the live one. */
export async function pixieSessions(client: HostClient, json?: boolean) {
  const { sessions } = await client.invoke<{ sessions: SessionSummary[] }>("pixie.sessions");
  if (json) {
    process.stdout.write(JSON.stringify(sessions) + "\n");
    return sessions;
  }
  if (!sessions.length) {
    process.stdout.write("No conversations.\n");
    return sessions;
  }
  const prefixes = sessionPrefixes(sessions);
  sessions.forEach((session, index) =>
    process.stdout.write(
      `${session.active ? "●" : "○"} ${prefixes[index]}  ${session.name ?? session.firstMessage}\n  ${session.path}\n`,
    ),
  );
  process.stdout.write(
    `(${sessions.length} conversation${sessions.length === 1 ? "" : "s"}; pixie switch <id> resumes one)\n`,
  );
  return sessions;
}

/** Resolves a conversation selector: its path, its id, or a unique id prefix. */
async function pixieSessionPath(client: HostClient, selector: string): Promise<string> {
  const { sessions } = await client.invoke<{ sessions: SessionSummary[] }>("pixie.sessions");
  const matches = sessions.filter((session) => session.path === selector || session.id.startsWith(selector));
  if (matches.length !== 1)
    throw new Error(
      matches.length
        ? "Conversation id is ambiguous; use its full id or path"
        : "No such conversation; pixie sessions lists them",
    );
  return matches[0]!.path;
}

/** One-shot switch: repoint the shared Pixie conversation at a saved one. */
export async function pixieSwitch(client: HostClient, selector: string, options: PixieOptions) {
  const snapshot = await client.invoke<SessionSnapshot>("pixie.switchSession", {
    path: await pixieSessionPath(client, selector),
  });
  if (options.json) process.stdout.write(JSON.stringify(snapshot) + "\n");
  else
    process.stdout.write(
      `Switched to ${snapshot.session.name ?? snapshot.session.firstMessage ?? snapshot.session.id}\n  ${snapshot.session.path}\n`,
    );
  if (!options.json && snapshot.toolWarning) process.stderr.write(snapshot.toolWarning + "\n");
  return snapshot;
}

/** One-shot: send a prompt, stream the reply, exit when the turn settles. */
export async function pixieOnce(client: HostClient, text: string, options: PixieOptions) {
  const ready = await client.invoke<SessionSnapshot>("pixie.ensure");
  const input = { text, canvas: canvasMode(options), expectedSessionId: ready.session.id };
  const previousEntries = new Set(ready.entries.map((entry) => entry.id));
  if (!options.json && ready.toolWarning) process.stderr.write(ready.toolWarning + "\n");
  let printed = "";
  let inReply = false;
  const unsubscribe = options.json
    ? () => {}
    : pixieEvents(client, (event) => {
        if (event.type === "agent") {
          const payload = event.payload as {
            type?: string;
            message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
          };
          if (payload.type === "message_update" && payload.message?.role === "assistant") {
            const full = (payload.message.content ?? [])
              .filter((part) => part.type === "text")
              .map((part) => part.text ?? "")
              .join("");
            if (full.startsWith(printed)) process.stdout.write(full.slice(printed.length));
            else if (full) process.stdout.write(`\n${full}`);
            printed = full;
            inReply = true;
          } else if (payload.type === "tool_execution_start") {
            const name = (payload as { toolName?: string }).toolName ?? "tool";
            process.stderr.write(`→ ${name}\n`);
            if (inReply) {
              process.stdout.write("\n");
              printed = "";
              inReply = false;
            }
          }
        } else if (event.type === "notice") {
          const notice = event.payload as { level?: string; message?: string };
          if (notice.level === "error" && notice.message) process.stderr.write(`${notice.message}\n`);
        }
      });
  try {
    const snapshot = await client.invoke<SessionSnapshot>("pixie.send", input);
    const reply = snapshot.entries
      .filter((entry) => entry.type === "message" && !previousEntries.has(entry.id))
      .map((entry) => entry.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined)
      .reverse()
      .find((message) => message?.role === "assistant");
    if (reply && ["error", "aborted"].includes(reply.stopReason ?? ""))
      throw new Error(reply.errorMessage || `Pixie ${reply.stopReason}`);
    if (options.json) process.stdout.write(JSON.stringify(snapshot) + "\n");
    return snapshot;
  } finally {
    unsubscribe();
  }
}

const commands = [
  { name: "new", description: "Start a new Pixie conversation" },
  { name: "sessions", description: "List saved conversations" },
  { name: "switch <id>", description: "Resume a saved conversation" },
  { name: "stop", description: "Stop the running reply" },
  { name: "tasks", description: "List tracked delegations" },
  { name: "exit", description: "Leave Pixie" },
];

/** A slim linear chat: the desktop card's terminal counterpart. */
export async function pixieInteractive(client: HostClient, options: PixieOptions) {
  initTheme("dark");
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
  const terminal = new ProcessTerminal();
  const ui = new TuiMainScreen(terminal, true);
  const cwd = resolve(options.cwd ?? process.cwd());
  let busy = false,
    closed = false;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const header = new Text("", 1, 1);
  const conversation = new Conversation(ui, cwd);
  const status = new Container();
  const notices = new Text("", 1);
  const editorSlot = new Container();
  const editor = new Editor(
    ui,
    { borderColor: (text) => getMarkdownTheme().hr(text), selectList: getSelectListTheme() },
    { paddingX: 1 },
  );
  const footer = new Text("", 1);
  const loader = new Loader(
    ui,
    (text) => getMarkdownTheme().link(text),
    (text) => getMarkdownTheme().quote(text),
    "Pixie is replying… esc stops",
  );
  loader.stop();
  ui.addChild(header);
  ui.addChild(conversation);
  ui.addChild(new Spacer(1));
  ui.addChild(status);
  ui.addChild(notices);
  ui.addChild(editorSlot);
  ui.addChild(footer);
  editorSlot.addChild(editor);

  let visibleSession: SessionSnapshot | undefined;
  const render = () => {
    const md = getMarkdownTheme();
    header.setText(
      `${md.heading(md.bold("Pixie"))}  ${md.quote("Orchestration agent · shared with the desktop")}\n${md.quote(cwd)}${visibleSession?.toolWarning ? "\n" + md.quote(visibleSession.toolWarning) : ""}`,
    );
    footer.setText(
      md.quote(
        `${canvasMode(options)} canvas · ${busy ? "working" : "ready"} · enter send · /tasks delegations · ctrl+d exit`,
      ),
    );
    ui.requestRender();
  };
  const notice = (text: string) => {
    if (!closed && text) {
      notices.setText(getMarkdownTheme().quote(text));
      ui.requestRender();
    }
  };
  const load = (snapshot: SessionSnapshot) => {
    visibleSession = snapshot;
    conversation.load(snapshot.entries);
    render();
  };
  function stop() {
    if (busy) {
      void client.invoke("pixie.stop").catch((error) => notice(String(error)));
      notice("Stopping Pixie…");
    } else notice("Pixie is not replying.");
  }
  function close() {
    if (closed) return;
    closed = true;
    loader.stop();
    finish();
  }

  const unsubscribe = pixieEvents(client, (event) => {
    if (closed) return;
    if (event.type === "agent") {
      conversation.event(event.payload as Record<string, unknown>);
      ui.requestRender();
    } else if (event.type === "snapshot") {
      load(event.payload as SessionSnapshot);
    } else if (event.type === "notice") {
      const payload = event.payload as { level?: string; message?: string };
      if (payload.level === "error" && payload.message) notice(payload.message);
    }
  });
  const disconnected = client.onDisconnect((error) => {
    if (!closed) notice(error.message + " · /exit to detach");
  });
  const shutdown = client.onEvent((event) => {
    if (event.type === "host.shutdown") close();
  });

  const initial = await client.invoke<SessionSnapshot>("pixie.ensure");
  load(initial);
  if (!conversation.children.length)
    conversation.addChild(
      new Text(
        getMarkdownTheme().quote(
          "Talk to Pixie. Delegated work runs in the session tree; completions arrive here automatically.",
        ),
        1,
      ),
    );
  ui.setFocus(editor);
  render();

  async function send(text: string) {
    busy = true;
    notices.setText("");
    conversation.addChild(new UserMessageComponent(text));
    status.addChild(loader);
    loader.start();
    render();
    try {
      const expectedSessionId = visibleSession?.session.id;
      const reply = await client.invoke<SessionSnapshot>("pixie.send", {
        text,
        expectedSessionId,
        canvas: canvasMode(options),
      });
      if (visibleSession?.session.id === expectedSessionId) load(reply);
    } catch (error) {
      notice(error instanceof Error ? error.message : String(error));
    } finally {
      busy = false;
      loader.stop();
      status.clear();
      render();
      if (!closed) ui.setFocus(editor);
    }
  }

  editor.onSubmit = async (raw) => {
    const text = raw.trim();
    if (!text || closed) return;
    if (text === "/exit" || text === "/quit") {
      close();
      return;
    }
    if (busy) {
      editor.setText(raw);
      notice("Pixie is replying. Esc stops it; your draft stays in the editor.");
      return;
    }
    if (text === "/help") {
      notice(commands.map((item) => `/${item.name}  ${item.description}`).join("\n"));
      return;
    }
    if (text === "/new") {
      try {
        load(await client.invoke<SessionSnapshot>("pixie.newSession"));
        notice("New conversation");
      } catch (error) {
        notice(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (text === "/sessions") {
      try {
        const { sessions } = await client.invoke<{ sessions: SessionSummary[] }>("pixie.sessions");
        const prefixes = sessionPrefixes(sessions);
        notice(
          sessions.length
            ? sessions
                .slice(0, 6)
                .map(
                  (session, index) =>
                    `${session.active ? "●" : "○"} ${prefixes[index]} ${(session.name ?? session.firstMessage).replace(/\s+/g, " ").slice(0, 60)}`,
                )
                .join("\n")
            : "No conversations.",
        );
      } catch (error) {
        notice(`Could not list conversations: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (text.startsWith("/switch")) {
      const selector = text.slice("/switch".length).trim();
      if (!selector) {
        notice("Use /switch <id-or-path>; /sessions lists them");
        return;
      }
      try {
        const path = await pixieSessionPath(client, selector);
        load(await client.invoke<SessionSnapshot>("pixie.switchSession", { path }));
        notice("Conversation switched");
      } catch (error) {
        notice(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (text === "/stop") {
      stop();
      return;
    }
    if (text === "/tasks") {
      try {
        const { tasks } = await client.invoke<{ tasks: PixieTaskRow[] }>("pixie.tasks");
        notice(
          tasks.length
            ? tasks
                .slice(0, 6)
                .map(
                  (task) =>
                    `${task.nodeId ?? "—"} ${task.canvasId ?? ""} ${task.state} ${task.purpose.replace(/\s+/g, " ").slice(0, 60)}`,
                )
                .join("\n")
            : "No delegations.",
        );
      } catch (error) {
        notice(`Could not list delegations: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (text.startsWith("/")) {
      notice(`Unknown command: ${commands.map((item) => `/${item.name}`).join(" ")}`);
      return;
    }
    await send(text);
  };
  ui.addInputListener((data) => {
    if (matchesKey(data, "ctrl+d") && !editor.getText()) {
      close();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+c")) {
      if (busy) stop();
      else if (editor.getText()) {
        editor.setText("");
        ui.requestRender();
      } else close();
      return { consume: true };
    }
    if (matchesKey(data, "escape") && busy && !editor.isShowingAutocomplete()) {
      stop();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+o")) {
      conversation.toggleTools();
      ui.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+t")) {
      conversation.toggleThinking();
      ui.requestRender();
      return { consume: true };
    }
    return undefined;
  });
  const signal = () => close();
  process.once("SIGTERM", signal);
  process.once("SIGHUP", signal);
  ui.start();
  try {
    await finished;
  } finally {
    closed = true;
    loader.stop();
    unsubscribe();
    disconnected();
    shutdown();
    process.removeListener("SIGTERM", signal);
    process.removeListener("SIGHUP", signal);
    await terminal.drainInput(200);
    ui.stop();
    process.stdout.write("\nRelaunch with: pixie\n");
  }
}
