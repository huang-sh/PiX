import { appendFile, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { pixHome } from "./paths.js";

// Rotate at 1 MiB so a failure loop cannot grow the file without bound; the
// previous generation stays in main.log.old until the next rotation.
export const MAX_BYTES = 1_048_576;
const MAX_DETAIL = 1_024;

// The remote host shares its machine with its owner, so the desktop owns the log
// file and the host keeps reporting on stderr instead (docs/log.md §1).
let enabled = true;

/** Turns file logging off for processes that must not leave files behind. */
export function setDebugLogEnabled(value: boolean) {
  enabled = value;
}

export const logFile = () => join(pixHome(), ".pix", "log", "main.log");

const describe = (error: unknown) => {
  if (error === undefined) return "";
  // The stack names the throwing frame as well as the message; either spelling
  // folds onto one line so a failure stays one greppable log entry.
  const text = error instanceof Error && error.stack ? error.stack : String(error);
  return text.replace(/\s+/gu, " ").slice(0, MAX_DETAIL);
};

/**
 * Appends one timestamped line to the main-process debug log and never throws,
 * so best-effort code paths can record why they bailed out without changing
 * their failure semantics. Every call measures the file instead of caching
 * state, so another process or a hand-cleaned folder cannot desync it.
 */
export function debugLog(context: string, error?: unknown) {
  if (!enabled) return;
  try {
    const file = logFile();
    mkdirSync(dirname(file), { recursive: true });
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      /* the append below creates it */
    }
    if (size > MAX_BYTES) {
      // A locked main.log.old skips this rotation instead of failing the write;
      // the next line re-reads the size and tries again.
      try {
        renameSync(file, `${file}.old`);
      } catch {
        /* keep appending */
      }
    }
    const detail = describe(error);
    const line = `${new Date().toISOString()} [${context}]${detail ? ` ${detail}` : ""}\n`;
    appendFile(file, line, () => {});
  } catch {
    // Logging must never break the caller: a read-only or full disk drops the line.
  }
}

const LOOP_WINDOW_MS = 30_000,
  LOOP_STALLED_MS = 50,
  LOOP_RESOLUTION_MS = 20,
  LOOP_QUIET_MS = 30_000;
/** A machine resuming from sleep runs the overdue probe at once; that is not a stall. */
const LOOP_SUSPENDED_MS = 60_000;

/**
 * Samples how late this event loop runs its timers, which is how long
 * synchronous work postpones every reply and event behind it. A probe wakes
 * the loop 50 times a second, so it runs only from a call to `work` until the
 * loop has been quiet again; each window that stalled leaves one line.
 */
export function monitorLoopDelay(
  report: (line: string) => void,
  windowMs = LOOP_WINDOW_MS,
  stalledMs = LOOP_STALLED_MS,
  quietMs = LOOP_QUIET_MS,
) {
  // How much later than its own interval each probe tick ran.
  const samples: number[] = [];
  let previous = 0,
    probe: NodeJS.Timeout | undefined,
    worked = 0,
    ticks = 0;
  const flush = () => {
    samples.sort((a, b) => a - b);
    const at = (share: number) => samples[Math.min(samples.length - 1, Math.floor(samples.length * share))] ?? 0;
    if (at(1) >= stalledMs)
      report(
        `over ${windowMs / 1000}s p50=${at(0.5).toFixed(1)}ms p95=${at(0.95).toFixed(1)}ms p99=${at(0.99).toFixed(1)}ms max=${at(1).toFixed(1)}ms`,
      );
    samples.length = 0;
  };
  const tick = () => {
    const now = performance.now(),
      late = now - previous - LOOP_RESOLUTION_MS;
    if (late >= 0 && late < LOOP_SUSPENDED_MS) samples.push(late);
    previous = now;
  };
  const timer = setInterval(
    () => {
      if (++ticks === Math.round(windowMs / Math.min(1000, windowMs))) {
        ticks = 0;
        flush();
      }
      if (probe && performance.now() - worked > quietMs) {
        clearInterval(probe);
        probe = undefined;
        flush();
      }
    },
    Math.min(1000, windowMs),
  );
  timer.unref();
  return {
    /** Something is about to run on this loop: measure what it postpones, starting with that work itself. */
    work() {
      worked = performance.now();
      if (probe) return;
      previous = worked;
      probe = setInterval(tick, LOOP_RESOLUTION_MS);
      probe.unref();
    },
    stop() {
      clearInterval(timer);
      clearInterval(probe);
      probe = undefined;
    },
  };
}
