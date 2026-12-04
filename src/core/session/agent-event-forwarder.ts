import { agentResultText } from "../../shared/agent-stream.js";
import { debugLog } from "../debug-log.js";

const snapshotEvents = new Set([
  "agent_start",
  "message_end",
  "agent_settled",
  "queue_update",
  "entry_appended",
  "session_info_changed",
  "compaction_start",
  "compaction_end",
]);

export function refreshesSessionSnapshot(type?: string) {
  return type !== undefined && snapshotEvents.has(type);
}

// Dispatch every event on the next event-loop turn, outside SDK persistence.
// Progress strings are immutable: capture them without cloning the growing body.
export function agentEventForwarder(emit: (event: Record<string, unknown>) => void) {
  let disposed = false;
  return {
    push(event: Record<string, unknown>) {
      if (disposed) return;
      try {
        const { assistantMessageEvent: _partial, ...copy } = event;
        if (event.type === "message_update") {
          const message = event.message as {
            role?: string;
            content?: Array<{ type?: string; text?: string; thinking?: string }>;
          };
          copy.message = {
            role: message?.role,
            content: message?.content?.map(({ type, text, thinking }) => ({ type, text, thinking })),
          };
        } else if (event.type === "tool_execution_update") {
          copy.partialResult = agentResultText(event.partialResult);
        }
        const captured =
          event.type === "message_update" || event.type === "tool_execution_update" ? copy : structuredClone(copy);
        setImmediate(() => {
          if (!disposed) {
            try {
              emit(captured);
            } catch (e) {
              debugLog("agent-event-forwarder: emit", e);
            }
          }
        });
      } catch (e) {
        debugLog("agent-event-forwarder: sanitize", e);
      }
    },
    dispose() {
      disposed = true;
    },
  };
}
