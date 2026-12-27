import type { ProjectRoute } from "../../shared/remote-protocol.js";

// Work and its cancellation are monitored by the transport heartbeat; timing
// them out would leave an ambiguous operation running on the host.
const UNBOUNDED_ROUTES: ReadonlySet<string> = new Set(["shell.run", "session.stop", "mcp.login", "host.delegate"]);
const UNBOUNDED_ACTIONS = new Set([
  "prompt",
  "promptAt",
  "abort",
  "branchAbort",
  "compact",
  "archiveConversation",
  "bash",
  "navigateTree",
  "reload",
  "newSession",
]);

/**
 * The default deadline of a forwarded request in milliseconds; 0 leaves the
 * request to the transport heartbeat instead of a timer.
 */
export function remoteRequestTimeout(route: ProjectRoute, input?: unknown): number {
  const action = (input as { action?: string } | undefined)?.action;
  return UNBOUNDED_ROUTES.has(route) || (route === "agent.control" && UNBOUNDED_ACTIONS.has(action ?? "")) ? 0 : 30_000;
}
