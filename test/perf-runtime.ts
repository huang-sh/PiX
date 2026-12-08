/**
 * A real `PiRuntime` over a session manager that reads an in-memory entry list.
 *
 * The measured code is the production one: `snapshot()` decides that the append
 * invalidated its projection, then projects, windows and serializes. Only the
 * SDK-side manager is a stub — the same seam `test/pi-runtime.test.ts` uses, and
 * not what any baseline here measures.
 */
import { PiRuntime } from "../src/core/agent/pi-runtime.js";
import type { RawSessionEntry, SessionSnapshot } from "../src/shared/types.js";

export interface StubSessionRuntime {
  runtime: PiRuntime;
  entries: RawSessionEntry[];
  leaf: string | null;
  /** Appends one entry and makes it the leaf, exactly like a turn ending. */
  append(entry: RawSessionEntry): void;
  /** The snapshot the desktop receives after that append. */
  snapshot(): SessionSnapshot;
}

export function stubSessionRuntime(
  initial: RawSessionEntry[],
  header: Record<string, unknown>,
  cwd: string | null,
): StubSessionRuntime {
  const runtime = new PiRuntime(
    cwd,
    null,
    () => {},
    async () => {},
  );
  const entries = [...initial];
  let leaf: string | null = entries.at(-1)?.id ?? null;
  const manager = {
    getEntries: () => entries,
    getLeafId: () => leaf,
    getHeader: () => header,
    getSessionName: () => undefined,
    getCwd: () => cwd ?? "",
  };
  runtime.runtime = { session: { sessionId: String(header.id ?? "perf"), sessionManager: manager } };
  return {
    runtime,
    entries,
    get leaf() {
      return leaf;
    },
    append(entry) {
      entries.push(entry);
      leaf = entry.id;
    },
    snapshot: () => runtime.snapshot(),
  };
}
